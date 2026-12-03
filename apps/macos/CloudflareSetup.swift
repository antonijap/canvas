// Cloud > Cloudflare: a Cloud in the person's own Cloudflare account. The sheet takes an API token (made on Cloudflare
// from a prefilled page), shows the account and its plan, and installs the Worker through the Node server
// (src/cloudflare-install.ts, /api/cloud/cloudflare/*). The token is written to the Keychain here, as
// cf-api:pending:<nonce>, in the format Node reads (Keychain.swift NodeKeychainValue); it is never in a request body.
// Once installed the shell moves it to cf-api:<install id>. The Cloud's page (people, Worker version, update, remove
// from Cloudflare) uses the same routes. Rules: CloudflareSetupLogic.swift.

import AppKit
import SwiftUI

/// The state of the setup sheet, from pasting a token to a finished install.
@MainActor
final class CloudflareSetupModel: ObservableObject {
    @Published var pasted = ""
    @Published private(set) var hasToken = false
    @Published private(set) var accounts: [CloudflareAccount] = []
    @Published var selectedId = ""
    @Published var acknowledged = false
    @Published var subdomain = ""
    @Published private(set) var working = false
    @Published private(set) var checking = false
    @Published private(set) var problem: String?
    @Published private(set) var progress: (label: String, fraction: Double)?
    private var nonce = CloudflareToken.nonce()
    private var installing: Task<Void, Never>?
    private static let pendingKey = "canvas.cloudflarePendingTokens"

    var account: CloudflareAccount? { accounts.first { $0.id == selectedId } ?? accounts.first }
    var canInstall: Bool {
        CloudflareSetupLogic.canInstall(hasToken: hasToken, account: account, acknowledged: acknowledged, subdomainTyped: subdomain, working: working)
    }

    func openTokenPage() {
        if let url = URL(string: CloudflareToken.url()) { NSWorkspace.shared.open(url) }
    }

    /// The pasted token goes to the Keychain at once and out of memory; the server then lists the accounts it reaches.
    func checkToken(_ model: CanvasModel) {
        guard !checking, let token = CloudflareToken.clean(pasted), let account = CloudflareToken.pendingAccount(nonce: nonce) else { return }
        checking = true
        problem = nil
        pasted = ""
        let nonce = nonce
        Task {
            let saved = await Task.detached { KeychainStore.setJSON(service: CloudAccount.service, account: account, object: ["token": token]) }.value
            guard saved else { checking = false; problem = "Canvas could not save the token in the Keychain"; return }
            Self.remember(nonce)
            hasToken = true
            let (status, j) = await CloudAccount.post(model, APP_CF.verify, ["nonce": nonce], timeout: 60)
            checking = false
            guard status == 200 else {
                problem = j["message"] as? String ?? j["error"] as? String ?? "Cloudflare did not accept that token"
                await forgetToken()
                return
            }
            accounts = (j["accounts"] as? [[String: Any]] ?? []).compactMap(CloudflareAccount.init)
            if let why = CloudflareSetupLogic.tokenProblem(accounts) { problem = why; await forgetToken(); return }
            selectedId = accounts.first(where: \.canDeploy)?.id ?? accounts[0].id
            acknowledged = false
        }
    }

    /// A token that did not work is deleted now, not kept for later.
    private func forgetToken() async {
        hasToken = false
        accounts = []
        if let account = CloudflareToken.pendingAccount(nonce: nonce) {
            await Task.detached { _ = KeychainStore.delete(service: CloudAccount.service, account: account) }.value
        }
        Self.forget(nonce)
        nonce = CloudflareToken.nonce()
    }

    /// Leaving the sheet before an install: the pending token is deleted.
    func discard() {
        installing?.cancel()
        guard !working else { return }
        let n = nonce, had = hasToken
        hasToken = false
        guard had, let account = CloudflareToken.pendingAccount(nonce: n) else { return }
        Task.detached { _ = KeychainStore.delete(service: CloudAccount.service, account: account) }
        Self.forget(n)
    }

    /// Installs; nil when it worked, else why not.
    func install(_ model: CanvasModel) async -> CloudEntry? {
        guard canInstall, let account else { return nil }
        working = true
        problem = nil
        progress = ("Starting", 0.02)
        // Pressing Install is the approval of exactly this install (Bridge.swift share.confirm).
        ShareIntents.record(action: "install", params: CloudIntent.install(accountId: account.id, account: account.name, plan: account.plan.rawValue))
        let poll = Task { await watch(model) }
        let (status, j) = await CloudAccount.post(model, APP_CF.install,
                                                   CloudflareSetupLogic.installBody(account: account, acknowledged: acknowledged, subdomainTyped: subdomain).merging(["nonce": nonce]) { $1 },
                                                   timeout: 900)
        poll.cancel()
        working = false
        progress = nil
        guard status == 200, let url = j["url"] as? String, let hostId = j["hostId"] as? String else {
            problem = ShareLogic.problem(code: j["code"] as? String, message: j["message"] as? String ?? j["error"] as? String)
            return nil
        }
        // The token now belongs to the Cloud.
        if let from = CloudflareToken.pendingAccount(nonce: nonce), let to = CloudflareToken.account(installId: hostId) {
            _ = await Task.detached { KeychainStore.move(service: CloudAccount.service, from: from, to: to) }.value
        }
        Self.forget(nonce)
        hasToken = false
        guard let (list, entry) = CloudList.add(model.prefs.clouds, url: url, name: account.name, kind: .cloudflare) else {
            problem = "Canvas keeps \(SettingsLimits.clouds) Clouds at most. Remove one first."
            return nil
        }
        model.prefs.clouds = list
        return entry
    }

    /// While the install runs, the journal the server keeps says how far it is.
    private func watch(_ model: CanvasModel) async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            let j = await CloudAccount.get(model, APP_CF.status, query: [URLQueryItem(name: "nonce", value: nonce)])
            if let steps = (j["journal"] as? [[String: Any]])?.compactMap({ $0["step"] as? String }), !steps.isEmpty {
                let next = CloudflareSetupLogic.progress(journal: steps)
                if next.fraction >= (progress?.fraction ?? 0) { progress = next }
            }
        }
    }

    // MARK: Pending tokens

    private static func remember(_ nonce: String) {
        var list = UserDefaults.standard.stringArray(forKey: pendingKey) ?? []
        if !list.contains(nonce) { list.append(nonce) }
        UserDefaults.standard.set(list, forKey: pendingKey)
    }

    private static func forget(_ nonce: String) {
        let list = (UserDefaults.standard.stringArray(forKey: pendingKey) ?? []).filter { $0 != nonce }
        UserDefaults.standard.set(list, forKey: pendingKey)
    }

    /// At launch: a pending token whose sheet was never finished (a quit, a crash) is deleted.
    static func cleanStalePending() {
        let list = UserDefaults.standard.stringArray(forKey: pendingKey) ?? []
        UserDefaults.standard.removeObject(forKey: pendingKey)
        for n in list {
            guard let account = CloudflareToken.pendingAccount(nonce: n) else { continue }
            Task.detached { _ = KeychainStore.delete(service: CloudAccount.service, account: account) }
        }
    }
}

/// The routes of the Node server's Cloudflare installer (cloud/protocol-share.ts APP_CLOUDFLARE_ROUTES).
enum APP_CF {
    static let verify = "api/cloud/cloudflare/verify"
    static let install = "api/cloud/cloudflare/install"
    static let update = "api/cloud/cloudflare/update"
    static let uninstall = "api/cloud/cloudflare/uninstall"
    static let repairOwner = "api/cloud/cloudflare/repair-owner"
    static let status = "api/cloud/cloudflare/status"
    static let people = "api/cloud/cloudflare/people"
    static let invite = "api/cloud/cloudflare/invite"
    static let remove = "api/cloud/cloudflare/remove"
}

// MARK: The sheet's step

struct CloudflareStep: View {
    @ObservedObject var model: CanvasModel
    @StateObject private var setup = CloudflareSetupModel()
    @ObservedObject private var account = CloudAccount.shared
    let back: () -> Void
    let close: () -> Void
    let developer: () -> Void

    init(model: CanvasModel, back: @escaping () -> Void, close: @escaping () -> Void, developer: @escaping () -> Void) {
        self.model = model; self.back = back; self.close = close; self.developer = developer
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                MiniButton(symbol: "chevron.left", help: "Back") { setup.discard(); back() }.qaID("add-cloud-back", label: "Back").disabled(setup.working)
                Text("Cloudflare").font(Typography.title).foregroundStyle(Palette.fg).lineLimit(1).qaText("Cloudflare")
            }
            .padding(.leading, -4)
            Text("Canvas sets up a Cloud in your own Cloudflare account, so your files stay with you.")
                .font(Typography.label).fontWeight(.regular).foregroundStyle(Palette.mutedFg).fixedSize(horizontal: false, vertical: true)
            FieldButton(title: "Create a token on Cloudflare", symbol: "arrow.up.right") { setup.openTokenPage() }
                .qaID("cf-create-token", label: "Create a token on Cloudflare")
            tokenField
            if let a = setup.account, setup.hasToken { accountSection(a) }
            if let p = setup.problem {
                Text(p).font(Typography.micro).foregroundStyle(Palette.danger).fixedSize(horizontal: false, vertical: true).qaText(p)
            }
            if let progress = setup.progress {
                VStack(alignment: .leading, spacing: 6) {
                    // Until the journal says a step, the bar is the plain moving kind.
                    if progress.fraction > 0.05 { ProgressView(value: progress.fraction).progressViewStyle(.linear) } else { ProgressView().progressViewStyle(.linear) }
                    Text(progress.label + "\u{2026}").font(Typography.micro).foregroundStyle(Palette.mutedFg).qaText(progress.label)
                }
                .qaID("cf-progress", label: progress.label)
            }
            HStack(spacing: 8) {
                FieldButton(title: "Use a development server", symbol: nil) { setup.discard(); developer() }
                    .disabled(setup.working).qaID("cf-developer", label: "Use a development server")
                Spacer()
                FieldButton(title: "Cancel", symbol: nil) { setup.discard(); close() }.disabled(setup.working).qaID("add-cloud-cancel", label: "Cancel")
                let ok = setup.canInstall
                FieldButton(title: setup.working ? "Installing\u{2026}" : "Install", symbol: nil, style: ok ? .prominent : .plain) {
                    Task {
                        if let entry = await setup.install(model) {
                            close()
                            await CloudAccount.shared.finishCloudflare(model, entry)
                        }
                    }
                }
                .disabled(!ok).qaID("cf-install", label: "Install")
            }
        }
        .onDisappear { setup.discard() }
    }

    private var tokenField: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("API token").font(Typography.label).foregroundStyle(Palette.mutedFg)
            HStack(spacing: 8) {
                FieldBox(disabled: setup.working) {
                    SecureField(setup.hasToken ? "Token saved in Keychain" : "Paste the token", text: $setup.pasted)
                        .textFieldStyle(.plain).font(Typography.body)
                        .onSubmit { setup.checkToken(model) }
                        .accessibilityLabel("Cloudflare API token")
                }
                .qaID("cf-token", label: "Cloudflare API token")
                FieldButton(title: setup.checking ? "Checking\u{2026}" : "Check", symbol: nil) { setup.checkToken(model) }
                    .disabled(CloudflareToken.clean(setup.pasted) == nil || setup.checking || setup.working)
                    .fixedSize().qaID("cf-check-token", label: "Check")
            }
        }
    }

    @ViewBuilder private func accountSection(_ a: CloudflareAccount) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if setup.accounts.count > 1 {
                Picker("Account", selection: Binding(get: { a.id }, set: { setup.selectedId = $0; setup.acknowledged = false })) {
                    ForEach(setup.accounts) { Text($0.name).tag($0.id) }
                }
                .pickerStyle(.menu).disabled(setup.working).qaID("cf-account", label: "Account")
            } else {
                Text(a.name).font(Typography.body).fontWeight(.semibold).foregroundStyle(Palette.fg).qaText(a.name)
            }
            let line = CloudflareSetupLogic.planLine(a.plan)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                StatusDot(color: a.plan == .free ? Palette.ok : Palette.warn, size: 6, textSize: Typography.microFont.pointSize)
                Text(line).font(Typography.micro).foregroundStyle(a.plan == .free ? Palette.fg : Palette.mutedFg)
                    .fixedSize(horizontal: false, vertical: true).qaText(line)
            }
            .qaID("cf-plan", label: a.plan.rawValue)
            if CloudflareSetupLogic.needsAcknowledgement(a.plan) {
                CheckField(title: CloudflareSetupLogic.acknowledgement, isOn: setup.acknowledged, enabled: !setup.working) { setup.acknowledged = $0 }
                    .qaID("cf-understand", label: CloudflareSetupLogic.acknowledgement)
            }
            if a.subdomain == nil {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Your workers.dev name").font(Typography.label).foregroundStyle(Palette.mutedFg)
                    FieldBox(disabled: setup.working) {
                        TextField("studio", text: $setup.subdomain).textFieldStyle(.plain).font(Typography.body)
                            .accessibilityLabel("workers.dev name")
                        Text(".workers.dev").font(Typography.body).foregroundStyle(Palette.mutedFg)
                    }
                    .qaID("cf-subdomain", label: "workers.dev name")
                    Text("Cloudflare gives each account one. It is part of every link, and you choose it once.")
                        .font(Typography.micro).foregroundStyle(Palette.mutedFg).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

// MARK: After an install, and the Cloud's page

/// What the Node server says about one Cloudflare Cloud (GET /api/cloud/cloudflare/status).
struct CloudflareInfo: Equatable {
    var installed = false
    var plan: CloudflareAccount.Plan = .unknown
    var workerVersion: String?
    var updateAvailable = false
    var host: String?
    var people: [HostState.Person] = []
    var known = false

    init() {}
    init(status j: [String: Any]) {
        known = true
        installed = j["installed"] as? Bool ?? false
        plan = CloudflareAccount.Plan(rawValue: j["plan"] as? String ?? "") ?? .unknown
        workerVersion = j["workerVersion"] as? String
        updateAvailable = j["updateAvailable"] as? Bool ?? false
        host = j["host"] as? String
    }
}

@MainActor
final class CloudflareHosts: ObservableObject {
    static let shared = CloudflareHosts()
    @Published private(set) var info: [String: CloudflareInfo] = [:]
    @Published private(set) var working: Set<String> = []

    func info(_ e: CloudEntry) -> CloudflareInfo { e.hostId.flatMap { info[$0] } ?? CloudflareInfo() }

    func refresh(_ model: CanvasModel, _ e: CloudEntry) async {
        guard let id = e.hostId else { return }
        let q = [URLQueryItem(name: "hostId", value: id)]
        async let status = CloudAccount.get(model, APP_CF.status, query: q)
        async let people = CloudAccount.get(model, APP_CF.people, query: q)
        let (s, p) = await (status, people)
        guard !s.isEmpty else { return }
        var next = CloudflareInfo(status: s)
        next.people = HostState(["people": p["people"] as? [[String: Any]] ?? []]).people
        if info[id] != next { info[id] = next }
    }

    /// Update the Worker; the person approves it in the dialog or by pressing the button (an intent for it).
    func update(_ model: CanvasModel, _ e: CloudEntry) {
        guard let id = e.hostId, working.insert(id).inserted else { return }
        ShareIntents.record(action: "update", params: CloudIntent.of(installId: id, host: e.url, ["plan": info(e).plan.rawValue]))
        Task {
            let (status, j) = await CloudAccount.post(model, APP_CF.update, ["hostId": id], timeout: 600)
            working.remove(id)
            model.flash(status == 200 ? "Worker updated" : ShareLogic.problem(code: j["code"] as? String, message: j["message"] as? String ?? j["error"] as? String),
                        level: status == 200 ? "success" : "error")
            await refresh(model, e)
        }
    }

    func invite(_ model: CanvasModel, _ e: CloudEntry, label: String) {
        let who = label.trimmingCharacters(in: .whitespaces)
        guard !who.isEmpty, let id = e.hostId else { return }
        ShareIntents.record(action: "invite", params: CloudIntent.of(installId: id, host: e.url, ["label": who]))
        Task {
            let (status, j) = await CloudAccount.post(model, APP_CF.invite, ["hostId": id, "label": who])
            if status == 200, let link = j["link"] as? String {
                canvasPasteboard.clearContents()
                canvasPasteboard.setString(link, forType: .string)
                model.flash("Invite for \(who) copied. It works once.", level: "success")
            } else {
                model.flash(ShareLogic.problem(code: j["code"] as? String, message: j["message"] as? String ?? j["error"] as? String), level: "error")
            }
            await refresh(model, e)
        }
    }

    func remove(_ model: CanvasModel, _ e: CloudEntry, _ person: HostState.Person) {
        guard let id = e.hostId else { return }
        let parent = SettingsWindow.shared.nsWindow
        Task {
            guard await SettingsWindow.shared.cloudPrompt.ask(on: parent, title: "Remove \(person.label)",
                    message: "Their Macs lose access to \(HomeLogic.cloudName(e)) now. Comments they already have stay on their Macs.",
                    button: "Remove", role: .destructive) != nil else { return }
            ShareIntents.record(action: "remove-member", params: CloudIntent.of(installId: id, host: e.url, ["personId": person.id]))
            let (status, j) = await CloudAccount.post(model, APP_CF.remove, ["hostId": id, "personId": person.id])
            if status != 200 { model.flash(ShareLogic.problem(code: j["code"] as? String, message: j["message"] as? String ?? j["error"] as? String), level: "error") }
            await refresh(model, e)
        }
    }

    /// Remove from Cloudflare: the Worker and what is in it are deleted from the person's account, then the Cloud leaves the list.
    func uninstall(_ model: CanvasModel, _ e: CloudEntry) {
        guard let id = e.hostId, !working.contains(id) else { return }
        let name = HomeLogic.cloudName(e)
        let parent = SettingsWindow.shared.nsWindow
        Task {
            guard await SettingsWindow.shared.cloudPrompt.ask(on: parent, title: "Remove \(name) from Cloudflare",
                    message: CloudflareSetupLogic.removeText(name: name), button: "Remove", role: .destructive) != nil,
                  working.insert(id).inserted else { return }
            ShareIntents.record(action: "uninstall", params: CloudIntent.of(installId: id, host: e.url))
            let (status, j) = await CloudAccount.post(model, APP_CF.uninstall, ["hostId": id], timeout: 300)
            working.remove(id)
            guard status == 200 else {
                // Cloudflare's own reason, and the Cloud stays so it can be tried again.
                model.flash(ShareLogic.problem(code: j["code"] as? String, message: j["message"] as? String ?? j["error"] as? String), level: "error")
                return
            }
            if let account = CloudflareToken.account(installId: id) { await Task.detached { _ = KeychainStore.delete(service: CloudAccount.service, account: account) }.value }
            _ = await CloudAccount.post(model, "api/cloud/remove", ["url": e.url])
            model.prefs.clouds = CloudList.remove(model.prefs.clouds, id: e.id)
            info.removeValue(forKey: id)
            if CloudAccount.shared.selected == e.id { CloudAccount.shared.selected = nil }
            if HomeStore.shared.section == .cloud(e.id) { HomeStore.shared.section = .recents }
            model.flash("\(name) removed from Cloudflare", level: "success")
        }
    }
}

extension CloudAccount {
    /// A Cloud just installed: listed, connected, and shown.
    func finishCloudflare(_ model: CanvasModel, _ e: CloudEntry) async {
        _ = await waitListed(model, e.url)
        await refresh(model, fresh: true)
        HomeStore.shared.section = .cloud(e.id)
        model.showHome()
        model.flash("\(HomeLogic.cloudName(e)) is live. Invite people from its settings.", level: "success")
    }
}

/// The rows of a Cloudflare Cloud's page: where it runs, its plan, the Worker's version, the people.
struct CloudflareRows: View {
    @ObservedObject var model: CanvasModel
    let entry: CloudEntry
    let state: CloudState
    @ObservedObject private var hosts = CloudflareHosts.shared

    var body: some View {
        let e = entry, info = hosts.info(e), working = hosts.working.contains(e.hostId ?? "")
        SettingsDivider()
        SettingsRow("Where", detail: CloudStatusText.account(email: state.email, role: state.role)) {
            Text(info.host ?? "Cloudflare").font(Typography.body).foregroundStyle(Palette.mutedFg).lineLimit(1).truncationMode(.middle)
                .qaID("cloud-address", label: info.host ?? "Cloudflare")
        }
        if info.known {
            SettingsDivider()
            SettingsRow("Plan") {
                Text(info.plan == .free ? "Free" : info.plan == .paid ? "Paid" : "Not known").font(Typography.body).foregroundStyle(Palette.mutedFg)
                    .qaID("cloud-cf-plan", label: info.plan.rawValue)
            }
            if info.installed {
                SettingsDivider()
                SettingsRow("Worker", detail: CloudflareSetupLogic.versionLine(version: info.workerVersion, updateAvailable: info.updateAvailable)) {
                    if info.updateAvailable {
                        FieldButton(title: working ? "Updating\u{2026}" : "Update", symbol: nil) { hosts.update(model, e) }
                            .disabled(working).qaID("cloud-cf-update", label: "Update")
                    }
                }
            }
        }
    }
}

/// The people in a Cloudflare Cloud, each with Remove, and the invite field.
struct CloudflarePeople: View {
    @ObservedObject var model: CanvasModel
    let entry: CloudEntry
    @ObservedObject private var hosts = CloudflareHosts.shared
    @State private var invitee = ""

    var body: some View {
        let people = hosts.info(entry).people
        SettingsCard {
            ForEach(Array(people.enumerated()), id: \.element.id) { i, p in
                if i > 0 { SettingsDivider() }
                HStack(spacing: 8) {
                    Text(p.label).font(Typography.body).fontWeight(.medium).foregroundStyle(Palette.fg).lineLimit(1).qaText(p.label)
                    Text(detail(p)).font(Typography.label).fontWeight(.regular).foregroundStyle(Palette.mutedFg).lineLimit(1).qaText(detail(p))
                    Spacer(minLength: 8)
                    if p.role != "owner" {
                        FieldButton(title: "Remove", symbol: nil) { hosts.remove(model, entry, p) }.qaID("cloud-remove", label: "Remove \(p.label)")
                    }
                }
                .padding(.horizontal, 14).frame(minHeight: 48)
            }
            if !people.isEmpty { SettingsDivider() }
            HStack(spacing: 8) {
                TextInputField(placeholder: "Name or email",
                               text: Binding(get: { invitee }, set: { invitee = String($0.prefix(120)) }),
                               fieldID: "cloud-invitee", onSubmit: send)
                FieldButton(title: "Copy Invite", symbol: "doc.on.doc", action: send)
                    .disabled(invitee.trimmingCharacters(in: .whitespaces).isEmpty)
                    .qaID("cloud-invite", label: "Copy Invite")
                    .fixedSize()
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
        }
    }

    private func send() {
        hosts.invite(model, entry, label: invitee)
        invitee = ""
    }

    private func detail(_ p: HostState.Person) -> String {
        if p.role == "owner" { return "You" }
        if !p.devices.isEmpty { return "Joined from " + p.devices.joined(separator: ", ") }
        return p.invited ? "Invite waiting" : (p.role.isEmpty ? "No Mac joined" : p.role.capitalized)
    }
}
