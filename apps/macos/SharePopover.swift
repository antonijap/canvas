// The Share button's popover (TopBar, right before Comments): who can open a link to this file, its password,
// guest comments and expiry, the boards it shows, and Copy link, Update link and Stop sharing. It works on a file in
// a Cloudflare Cloud only. Every change goes through the Node server (src/share-links.ts, /api/share/*), which asks
// this app for approval (Bridge.swift share.confirm): pressing a button here records the intent that approval is
// matched against, so the person is not asked twice for what they just pressed. A password is written to the
// Keychain here and never sent in a request body (the server reads it from there).

import AppKit
import SwiftUI

/// What the person just asked for, for Bridge.swift's share.confirm to match (ShareIntentStore).
@MainActor
enum ShareIntents {
    private static var store = ShareIntentStore()
    static func record(action: String, params: [String: Any]) { store.record(action: action, params: params) }
    static func consume(action: String, params: [String: Any]) -> Bool { store.consume(action: action, params: params) }
}

@MainActor
final class ShareController: ObservableObject {
    static let shared = ShareController()

    @Published var open = false
    @Published private(set) var state = ShareState()
    @Published var draft = ShareDraft()
    @Published private(set) var busy = false
    @Published private(set) var loaded = false
    @Published private(set) var problem: String?
    private var loadedFile: String?

    /// Opens or closes the popover; opening reads the file's share again.
    func toggle(_ model: CanvasModel) {
        open.toggle()
        if open { Task { await load(model) } }
    }

    func close() { open = false }

    func load(_ model: CanvasModel) async {
        guard let t = ShareLogic.target(file: model.currentFile, clouds: model.prefs.clouds) else { return }
        if loadedFile != model.currentFile { loaded = false }
        problem = nil
        let j = await CloudAccount.get(model, "api/share", query: [URLQueryItem(name: "file", value: t.id)])
        guard open || !loaded else { return }
        if let code = j["code"] as? String ?? (j["error"] != nil ? "down" : nil) {
            problem = ShareLogic.problem(code: code, message: j["message"] as? String ?? j["error"] as? String)
        } else {
            state = ShareState(j)
            draft = ShareDraft(from: state)
        }
        loadedFile = model.currentFile
        loaded = true
    }

    private func includedBoards(_ model: CanvasModel) -> [String] { model.boards.map(\.id).filter { !draft.excluded.contains($0) } }

    private func expiryValue(_ d: ShareDraft) -> Any { d.expiry.days ?? NSNull() }

    // MARK: Actions

    func create(_ model: CanvasModel) {
        guard let t = ShareLogic.target(file: model.currentFile, clouds: model.prefs.clouds), draft.access != .private else { return }
        let boards = includedBoards(model)
        let params: [String: Any] = ["file": t.id, "mode": draft.access.rawValue, "boards": boards, "expiresDays": expiryValue(draft), "comments": draft.comments]
        let body = ShareLogic.publishBody(fileId: t.id, mode: draft.access.rawValue, comments: draft.comments, expiresDays: expiryValue(draft), boards: boards)
        guard stagePassword(fileId: t.id) else { return }
        send(model, path: "api/share/publish", body: body, action: "publish", params: params, done: "Link ready") { [self] in
            // The password waited under the file; it belongs to the share now.
            if state.shared, let to = ShareKeychain.account(shareId: state.id), let from = ShareKeychain.pendingAccount(fileId: t.id) {
                _ = await Task.detached { KeychainStore.move(service: ShareKeychain.service, from: from, to: to) }.value
            }
            copy(model)
        }
    }

    func update(_ model: CanvasModel) {
        guard let t = ShareLogic.target(file: model.currentFile, clouds: model.prefs.clouds) else { return }
        let boards = includedBoards(model)
        let params: [String: Any] = ["file": t.id, "mode": state.mode.rawValue, "boards": boards, "expiresDays": expiryValue(ShareDraft(from: state)), "comments": state.comments]
        let body = ShareLogic.publishBody(fileId: t.id, mode: state.mode.rawValue, comments: state.comments, expiresDays: expiryValue(ShareDraft(from: state)), boards: boards)
        send(model, path: "api/share/update", body: body, action: "update-link", params: params, done: "Link updated") {}
    }

    func save(_ model: CanvasModel) {
        guard let t = ShareLogic.target(file: model.currentFile, clouds: model.prefs.clouds), state.shared else { return }
        let action = ShareLogic.accessAction(state, draft)
        let params: [String: Any] = ["file": t.id, "mode": draft.access.rawValue, "expiresDays": expiryValue(draft), "comments": draft.comments]
        let body = params
        if ShareLogic.hasPassword(draft), draft.access == .password {
            guard let account = ShareKeychain.account(shareId: state.id),
                  KeychainStore.setJSON(service: ShareKeychain.service, account: account, object: ["password": draft.password.trimmingCharacters(in: .whitespaces)]) else {
                problem = "Canvas could not save the password in the Keychain"; return
            }
        }
        send(model, path: "api/share/access", body: body, action: action, params: params, done: "Link changed") {}
    }

    func stop(_ model: CanvasModel) {
        guard let t = ShareLogic.target(file: model.currentFile, clouds: model.prefs.clouds) else { return }
        let id = state.id
        send(model, path: "api/share/stop", body: ["file": t.id], action: nil, params: [:], done: "Stopped sharing") {
            if let account = ShareKeychain.account(shareId: id) { await Task.detached { _ = KeychainStore.delete(service: ShareKeychain.service, account: account) }.value }
        }
    }

    func copy(_ model: CanvasModel) {
        guard state.shared, !state.url.isEmpty else { return }
        canvasPasteboard.clearContents()
        canvasPasteboard.setString(state.url, forType: .string)
        model.flash("Link copied", level: "success")
    }

    /// A password typed before the link exists waits in the Keychain under the file.
    private func stagePassword(fileId: String) -> Bool {
        guard draft.access == .password else { return true }
        guard let account = ShareKeychain.pendingAccount(fileId: fileId),
              KeychainStore.setJSON(service: ShareKeychain.service, account: account, object: ["password": draft.password.trimmingCharacters(in: .whitespaces)]) else {
            problem = "Canvas could not save the password in the Keychain"
            return false
        }
        return true
    }

    private func send(_ model: CanvasModel, path: String, body: [String: Any], action: String?, params: [String: Any], done: String,
                      after: @escaping () async -> Void) {
        guard !busy else { return }
        busy = true
        problem = nil
        if let action { ShareIntents.record(action: action, params: params) }
        Task {
            // Approval can wait on a dialog: no short timeout.
            let (status, j) = await CloudAccount.post(model, path, body, timeout: 300)
            if status == 200 {
                await load(model)
                await after()
                draft.password = ""
                model.flash(done, level: "success")
            } else {
                problem = ShareLogic.problem(code: j["code"] as? String, message: j["message"] as? String ?? j["error"] as? String)
            }
            busy = false
        }
    }
}

struct SharePopover: View {
    @ObservedObject var model: CanvasModel
    @ObservedObject var share: ShareController

    var body: some View {
        let s = share.state, d = share.draft
        let buttons = ShareLogic.buttons(s, d, boards: model.boards.count, busy: share.busy || !share.loaded)
        VStack(alignment: .leading, spacing: 12) {
            Text("Share a link").font(Typography.title).foregroundStyle(Palette.fg).qaText("Share a link")
            VStack(spacing: 2) {
                ForEach(ShareAccess.allCases, id: \.self) { access in
                    AccessRow(access: access, selected: d.access == access) { share.draft.access = access }
                        .disabled(share.busy)
                }
            }
            if d.access == .password {
                FieldBox {
                    SecureField(s.shared && s.mode == .password ? "New password" : "Password", text: Binding(get: { share.draft.password }, set: { share.draft.password = String($0.prefix(200)) }))
                        .textFieldStyle(.plain).font(Typography.body)
                        .accessibilityLabel("Link password")
                }
                .qaID("share-password", label: "Link password")
            }
            if d.access != .private {
                options(d)
                boardList
            }
            if let line = share.problem {
                Text(line).font(Typography.micro).foregroundStyle(Palette.danger).fixedSize(horizontal: false, vertical: true).qaText(line)
            }
            if s.shared {
                VStack(alignment: .leading, spacing: 2) {
                    if let u = ShareLogic.updatedLine(s) { Text(u).font(Typography.micro).foregroundStyle(Palette.mutedFg).qaText(u) }
                    if let a = ShareLogic.autoLine(s) {
                        Text(a.text).font(Typography.micro).foregroundStyle(a.failed ? Palette.danger : Palette.mutedFg)
                            .fixedSize(horizontal: false, vertical: true).qaText(a.text)
                    }
                    if let g = ShareLogic.guestLine(s) { Text(g).font(Typography.micro).foregroundStyle(Palette.mutedFg).qaText(g) }
                }
            }
            actions(buttons, d)
        }
        .padding(14)
        .frame(width: 300, alignment: .leading)
        .tint(Palette.sel)
        .onExitCommand { share.close() }
    }

    private func options(_ d: ShareDraft) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            CheckField(title: "Allow comments", isOn: d.comments, minHeight: 20) { share.draft.comments = $0 }
                .qaID("share-comments", label: "Allow comments")
            HStack(spacing: 8) {
                Text("Expires").font(Typography.label).foregroundStyle(Palette.mutedFg)
                Spacer(minLength: 0)
                HStack(spacing: 2) {
                    ForEach(ShareExpiry.allCases, id: \.self) { e in
                        ExpiryChip(title: e.title, selected: d.expiry == e) { share.draft.expiry = e }
                    }
                }
            }
        }
        .disabled(share.busy)
    }

    @ViewBuilder private var boardList: some View {
        if !model.boards.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                Text("Boards on this page").font(Typography.micro).foregroundStyle(Palette.mutedFg)
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(model.boards) { board in
                            CheckField(title: board.name, isOn: !share.draft.excluded.contains(board.id), minHeight: 22) { on in
                                if on { share.draft.excluded.remove(board.id) } else { share.draft.excluded.insert(board.id) }
                            }
                        }
                    }
                }
                .frame(maxHeight: 110)
            }
            .qaID("share-boards")
        }
    }

    /// The main action on its own full-width row, the others under it at half width each, so no title is ever cut
    /// short in the popover's 300 pt.
    @ViewBuilder private func actions(_ b: ShareLogic.Buttons, _ d: ShareDraft) -> some View {
        VStack(spacing: 8) {
            if !share.state.shared {
                FieldButton(title: share.busy ? "Creating\u{2026}" : "Create link", symbol: nil, style: b.create ? .prominent : .plain, wide: true) { share.create(model) }
                    .disabled(!b.create).qaID("share-create", label: "Create link")
            }
            if b.save { FieldButton(title: "Save changes", symbol: nil, style: .prominent, wide: true) { share.save(model) }.qaID("share-save", label: "Save changes") }
            if b.copy { FieldButton(title: "Copy link", symbol: "doc.on.doc", style: .prominent, wide: true) { share.copy(model) }.qaID("share-copy", label: "Copy link") }
            if share.state.shared {
                HStack(spacing: 8) {
                    if b.update { FieldButton(title: "Update link", symbol: nil, wide: true) { share.update(model) }.qaID("share-update", label: "Update link") }
                    FieldButton(title: "Stop sharing", symbol: nil, style: .destructive, wide: true) { share.stop(model) }
                        .disabled(!b.stop).qaID("share-stop", label: "Stop sharing")
                }
            }
        }
    }
}

private struct AccessRow: View {
    let access: ShareAccess
    let selected: Bool
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: access.symbol).glyph(GlyphSize.field).foregroundStyle(Palette.mutedFg).frame(width: 16)
                Text(access.title).font(Typography.body).foregroundStyle(Palette.fg).lineLimit(1)
                Spacer(minLength: 0)
                if selected { Image(systemName: "checkmark").glyph(GlyphSize.field).foregroundStyle(Palette.fg) }
            }
            .padding(.horizontal, 8).frame(height: 30)
            .background(RoundedRectangle(cornerRadius: Metric.radiusRow, style: .continuous).fill(selected ? Palette.active : (hovering ? Palette.hover : .clear)))
            .contentShape(RoundedRectangle(cornerRadius: Metric.radiusRow, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(access.title)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .qaID("share-access", label: access.title)
        .onHover { h in withAnimation(Motion.fast) { hovering = h } }
    }
}

private struct ExpiryChip: View {
    let title: String
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title).font(Typography.label).foregroundStyle(selected ? Palette.fg : Palette.mutedFg).lineLimit(1)
                .padding(.horizontal, 8).frame(height: 24)
                .background(RoundedRectangle(cornerRadius: Metric.radiusField, style: .continuous).fill(selected ? Palette.active : .clear))
                .contentShape(RoundedRectangle(cornerRadius: Metric.radiusField, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Expires \(title)")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .qaID("share-expiry", label: title)
    }
}
