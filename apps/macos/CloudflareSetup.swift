// Cloud > Cloudflare: a Cloud in the person's own Cloudflare account. Connect Cloudflare asks the Node server to sign
// in (src/cloudflare-auth.ts runs wrangler's OAuth login): Cloudflare's own consent page opens in the browser, the
// person clicks Allow, and Node keeps the sign-in in the Keychain as cf-api:pending:<nonce>. The sheet then shows the
// account and its plan and installs the Worker through the Node server (src/cloudflare-install.ts,
// /api/cloud/cloudflare/*). "Use an API token instead" keeps the older way: a pasted token, written to the same item
// here in the format Node reads (Keychain.swift NodeKeychainValue). No credential is ever in a request body. Once
// installed the shell moves the item to cf-api:<install id>. The Cloud's page (people, Worker version, update, remove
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
    /// Connect Cloudflare: how the sign-in is going, and Cloudflare's page to open again.
    @Published private(set) var signIn: CloudflareSignIn.State = .idle
    @Published private(set) var signInURL: URL?
    /// The credential came from Connect Cloudflare, not a pasted token.
    @Published private(set) var signedIn = false
    @Published var showToken = false
    private var nonce = CloudflareToken.nonce()
    private var installing: Task<Void, Never>?
    private var watching: Task<Void, Never>?
    private weak var model: CanvasModel?
    private static let pendingKey = "canvas.cloudflarePendingTokens"

    var account: CloudflareAccount? { accounts.first { $0.id == selectedId } ?? accounts.first }
    var canInstall: Bool {
        CloudflareSetupLogic.canInstall(hasToken: hasToken, account: account, acknowledged: acknowledged, subdomainTyped: subdomain, working: working)
    }

    func openTokenPage() {
        if let url = URL(string: CloudflareToken.url()) { NSWorkspace.shared.open(url) }
    }

    var canConnect: Bool { CloudflareSetupLogic.canConnect(signIn: signIn, working: working || checking) && !hasToken }

    /// Connect Cloudflare: the server starts the sign-in and opens Cloudflare's page; the sheet waits for Allow.
    func connect(_ model: CanvasModel) {
        guard canConnect else { return }
        self.model = model
        problem = nil
        signIn = .waiting
        signInURL = nil
        let nonce = nonce
        Self.remember(nonce)
        watching?.cancel()
        watching = Task {
            let (status, j) = await CloudAccount.post(model, APP_CF.connect, ["nonce": nonce])
            guard status == 200 else {
                signIn = .failed
                problem = j["message"] as? String ?? j["error"] as? String ?? "Canvas could not start the Cloudflare sign-in."
                return
            }
            var unknown = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 700_000_000)
                guard !Task.isCancelled else { return }
                let s = await CloudAccount.get(model, APP_CF.status, query: [URLQueryItem(name: "nonce", value: nonce)])
                guard let now = (s["signIn"] as? [String: Any]).flatMap(CloudflareSignIn.init) else {
                    // The server lost the sign-in (it restarted): say so rather than wait forever.
                    unknown += 1
                    if unknown >= 15 { signIn = .failed; problem = "Canvas lost track of the Cloudflare sign-in. Click Connect Cloudflare to try again."; return }
                    continue
                }
                unknown = 0
                if let url = now.url { signInURL = url }
                switch now.state {
                case .idle, .waiting: continue
                case .signedIn:
                    signIn = .signedIn
                    signedIn = true
                    await loadAccounts(model)
                case .failed:
                    signIn = .failed
                    problem = now.problem
                case .cancelled:
                    signIn = .idle
                }
                return
            }
        }
    }

    func openSignInPage() {
        if let url = signInURL { NSWorkspace.shared.open(url) }
    }

    /// Stops a sign-in that waits for the browser.
    func cancelConnect() {
        guard signIn == .waiting else { return }
        watching?.cancel()
        signIn = .idle
        signInURL = nil
        if let model { let nonce = nonce; Task { _ = await CloudAccount.post(model, APP_CF.connectCancel, ["nonce": nonce]) } }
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
            signedIn = false
            await loadAccounts(model)
        }
    }

    /// The server lists the accounts the credential in cf-api:pending:<nonce> reaches, with each one's plan.
    private func loadAccounts(_ model: CanvasModel) async {
        checking = true
        hasToken = true
        let (status, j) = await CloudAccount.post(model, APP_CF.verify, ["nonce": nonce], timeout: 60)
        checking = false
        guard status == 200 else {
            problem = j["message"] as? String ?? j["error"] as? String ?? (signedIn ? "Cloudflare did not accept the sign-in" : "Cloudflare did not accept that token")
            await forgetToken()
            return
        }
        accounts = (j["accounts"] as? [[String: Any]] ?? []).compactMap(CloudflareAccount.init)
        if let why = CloudflareSetupLogic.accountsProblem(accounts, signedIn: signedIn) { problem = why; await forgetToken(); return }
        selectedId = accounts.first(where: \.canDeploy)?.id ?? accounts[0].id
        acknowledged = false
    }

    /// A token that did not work is deleted now, not kept for later.
    private func forgetToken() async {
        hasToken = false
        signedIn = false
        signIn = .idle
        signInURL = nil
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
        cancelConnect()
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
        signedIn = false
        signIn = .idle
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
    static let connect = "api/cloud/cloudflare/connect"
    static let connectCancel = "api/cloud/cloudflare/connect/cancel"
    static let verify = "api/cloud/cloudflare/verify"
    static let install = "api/cloud/cloudflare/install"
    static let update = "api/cloud/cloudflare/update"
    static let uninstall = "api/cloud/cloudflare/uninstall"
    static let repairOwner = "api/cloud/cloudflare/repair-owner"
    static let status = "api/cloud/cloudflare/status"
    static let domain = "api/cloud/cloudflare/domain"
    static let usage = "api/cloud/cloudflare/usage"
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
            connectSection
            if !setup.hasToken && setup.signIn != .waiting { tokenFallback }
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

    /// Connect Cloudflare, the wait for the browser, and the signed-in line.
    @ViewBuilder private var connectSection: some View {
        if setup.signedIn && setup.hasToken {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                StatusDot(color: Palette.ok, size: 6, textSize: Typography.microFont.pointSize)
                Text(CloudflareSetupLogic.signedInLine).font(Typography.micro).foregroundStyle(Palette.fg).qaText(CloudflareSetupLogic.signedInLine)
            }
            .qaID("cf-signed-in", label: CloudflareSetupLogic.signedInLine)
        } else if setup.signIn == .waiting {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(CloudflareSetupLogic.waitingLine).font(Typography.label).fontWeight(.regular).foregroundStyle(Palette.mutedFg)
                        .fixedSize(horizontal: false, vertical: true).qaText(CloudflareSetupLogic.waitingLine)
                }
                HStack(spacing: 8) {
                    if setup.signInURL != nil {
                        FieldButton(title: "Open the page again", symbol: "arrow.up.right") { setup.openSignInPage() }
                            .fixedSize().qaID("cf-open-again", label: "Open the page again")
                    }
                    FieldButton(title: "Cancel", symbol: nil) { setup.cancelConnect() }
                        .fixedSize().qaID("cf-connect-cancel", label: "Cancel sign-in")
                }
            }
            .qaID("cf-waiting", label: CloudflareSetupLogic.connectTitle(.waiting))
        } else if !setup.hasToken {
            FieldButton(title: CloudflareSetupLogic.connectTitle(setup.signIn), symbol: "arrow.up.right", style: setup.canConnect ? .prominent : .plain) { setup.connect(model) }
                .disabled(!setup.canConnect).fixedSize().qaID("cf-connect", label: "Connect Cloudflare")
        }
    }

    /// The older way, folded away: a token made on Cloudflare from a prefilled page and pasted here.
    private var tokenFallback: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { setup.showToken.toggle() } label: {
                HStack(spacing: 4) {
                    Image(systemName: setup.showToken ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
                    Text(CloudflareSetupLogic.tokenFallbackTitle).font(Typography.micro)
                }
                .foregroundStyle(Palette.mutedFg).contentShape(Rectangle())
            }
            .buttonStyle(.plain).qaID("cf-token-toggle", label: CloudflareSetupLogic.tokenFallbackTitle)
            if setup.showToken {
                FieldButton(title: "Create a token on Cloudflare", symbol: "arrow.up.right") { setup.openTokenPage() }
                    .qaID("cf-create-token", label: "Create a token on Cloudflare")
                tokenField
            }
        }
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
    /// The custom domain share links use, if any (src/cloudflare-install.ts setDomain).
    var domain: String?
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
        domain = j["domain"] as? String
    }
}

/// A Cloudflare Cloud's usage against its plan (GET /api/cloud/cloudflare/usage, src/cloudflare-usage.ts).
struct CloudflareUsage: Equatable {
    struct Item: Equatable, Identifiable {
        var key: String, label: String, unit: String, used: Double, cloud: Double, limit: Double, pct: Int
        var id: String { key }
    }
    var kind = "month", limitsOf = "paid"
    var items: [Item] = []
    var problem: String?

    init(problem: String) { self.problem = problem }
    init(_ j: [String: Any]) {
        let period = j["period"] as? [String: Any]
        kind = period?["kind"] as? String ?? "month"
        limitsOf = j["limitsOf"] as? String ?? "free"
        items = (j["items"] as? [[String: Any]] ?? []).compactMap { i in
            guard let key = i["key"] as? String, let label = i["label"] as? String else { return nil }
            let n = { (k: String) in (i[k] as? NSNumber)?.doubleValue ?? 0 }
            return Item(key: key, label: label, unit: i["unit"] as? String ?? "count", used: n("used"), cloud: n("cloud"), limit: n("limit"), pct: Int(n("pct")))
        }
    }
}

@MainActor
final class CloudflareHosts: ObservableObject {
    static let shared = CloudflareHosts()
    @Published private(set) var info: [String: CloudflareInfo] = [:]
    @Published private(set) var usage: [String: CloudflareUsage] = [:]
    private var usageWatch: Task<Void, Never>?

    /**
     * Reads each Cloudflare Cloud's usage every 15 minutes. The server asks Cloudflare at most once an hour per Cloud
     * and hands out each 80% and 95% notice once per period; they show as toasts.
     */
    func watchUsage(_ model: CanvasModel) {
        guard usageWatch == nil else { return }
        usageWatch = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                for e in model.prefs.clouds where e.kind == .cloudflare && e.hostId != nil { await self?.readUsage(model, e) }
                try? await Task.sleep(nanoseconds: 15 * 60 * 1_000_000_000)
            }
        }
    }

    func readUsage(_ model: CanvasModel, _ e: CloudEntry) async {
        guard let id = e.hostId else { return }
        let (status, j) = await CloudAccount.getStatus(model, APP_CF.usage, query: [URLQueryItem(name: "hostId", value: id)])
        if status == 404 { return }
        let next = status == 200 ? CloudflareUsage(j) : CloudflareUsage(problem: j["message"] as? String ?? j["error"] as? String ?? "Could not read usage")
        if usage[id] != next { usage[id] = next }
        for n in j["notices"] as? [[String: Any]] ?? [] {
            guard let text = n["text"] as? String else { continue }
            model.flash("Cloudflare: \(text)", durationMs: 8000, level: (n["level"] as? Int ?? 0) >= 95 ? "error" : nil)
        }
    }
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

    /// Custom domain for share links: a hostname on a zone in the same Cloudflare account, or nil to remove it.
    func setDomain(_ model: CanvasModel, _ e: CloudEntry, _ raw: String?) {
        let want = raw.map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.flatMap { $0.isEmpty ? nil : $0 }
        guard let id = e.hostId, working.insert(id).inserted else { return }
        ShareIntents.record(action: "set-domain", params: CloudIntent.of(installId: id, host: e.url, ["domain": want as Any? ?? NSNull()]))
        Task {
            let (status, j) = await CloudAccount.post(model, APP_CF.domain, ["hostId": id, "domain": want as Any? ?? NSNull()], timeout: 120)
            working.remove(id)
            model.flash(status == 200 ? (want.map { "Share links now use \($0)" } ?? "Share links use workers.dev again")
                        : ShareLogic.problem(code: j["code"] as? String, message: j["message"] as? String ?? j["error"] as? String),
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
                SettingsDivider()
                CloudflareDomainRow(model: model, entry: e, current: info.domain, working: working)
                CloudflareUsageRows(model: model, entry: e)
            }
        }
    }
}

/// This month's (Paid) or today's (Free) usage of the whole Cloudflare account against the plan, with this Cloud's share.
struct CloudflareUsageRows: View {
    @ObservedObject var model: CanvasModel
    let entry: CloudEntry
    @ObservedObject private var hosts = CloudflareHosts.shared

    var body: some View {
        let u = entry.hostId.flatMap { hosts.usage[$0] }
        Group {
            SettingsDivider()
            if let u, let problem = u.problem {
                SettingsRow("Usage", detail: problem) { EmptyView() }
            } else if let u {
                SettingsRow("Usage", detail: CloudUsageText.period(kind: u.kind, limitsOf: u.limitsOf)) { EmptyView() }
                ForEach(u.items) { i in
                    SettingsRow(i.label, detail: i.cloud > 0 && i.cloud < i.used ? "This Cloud: \(CloudUsageText.amount(i.cloud, unit: i.unit))" : nil, compact: true) {
                        let level = CloudUsageText.level(i.pct), line = CloudUsageText.line(used: i.used, limit: i.limit, unit: i.unit, pct: i.pct)
                        Text(line).font(Typography.body).monospacedDigit()
                            .foregroundStyle(level >= 95 ? Palette.danger : level >= 80 ? Palette.warn : Palette.mutedFg)
                            .qaID("cloud-cf-usage-\(i.key)", label: line)
                    }
                }
            } else {
                SettingsRow("Usage", detail: "Reading from Cloudflare\u{2026}") { ProgressView().controlSize(.small) }
            }
        }
        .task(id: entry.hostId) { if u == nil { await hosts.readUsage(model, entry) } }
    }
}

/// Custom domain: share links on the person's own domain (share.example.com) instead of workers.dev. Optional.
struct CloudflareDomainRow: View {
    @ObservedObject var model: CanvasModel
    let entry: CloudEntry
    let current: String?
    let working: Bool
    @State private var draft = ""

    var body: some View {
        SettingsRow("Custom domain", detail: current.map { "Share links use \($0)" } ?? "Optional. A domain on this Cloudflare account, like share.example.com") {
            HStack(spacing: 8) {
                if let current {
                    Text(current).font(Typography.body).foregroundStyle(Palette.mutedFg).lineLimit(1).qaText(current)
                    FieldButton(title: "Remove", symbol: nil) { CloudflareHosts.shared.setDomain(model, entry, nil) }
                        .disabled(working).qaID("cloud-cf-domain-remove", label: "Remove custom domain")
                } else {
                    TextInputField(placeholder: "share.example.com", text: Binding(get: { draft }, set: { draft = String($0.prefix(253)) }),
                                   fieldID: "cloud-cf-domain", onSubmit: save)
                        .frame(width: 200)
                    FieldButton(title: working ? "Saving\u{2026}" : "Use", symbol: nil, action: save)
                        .disabled(working || draft.trimmingCharacters(in: .whitespaces).isEmpty)
                        .qaID("cloud-cf-domain-save", label: "Use custom domain")
                        .fixedSize()
                }
            }
        }
    }

    private func save() { CloudflareHosts.shared.setDomain(model, entry, draft) }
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
