import SwiftUI

/// A single-line text field. Saved settings use a local draft; forms can bind directly to their live text.
struct TextInputField: View {
    var placeholder = ""
    var value = ""
    var enabled = true
    var monospaced = false
    var limit: Int?
    var flushWhenHidden = false
    var accessibilityTitle: String?
    var fieldID: String?
    var onEdit: ((String) -> Void)?
    var onCommit: (String) -> Void = { _ in }

    private var liveText: Binding<String>?
    private var symbol: String?
    private var focus: FocusState<Bool>.Binding?
    private var submit: (() -> Void)?
    private var exit: (() -> Void)?

    @Environment(\.editTarget) private var target
    @Environment(\.appearsActive) private var appearsActive
    @State private var entered: String?
    @State private var draft = FieldDraft()
    @FocusState private var focused: Bool

    init(placeholder: String = "", value: String, enabled: Bool = true, monospaced: Bool = false,
         limit: Int? = nil, flushWhenHidden: Bool = false, accessibilityTitle: String? = nil, fieldID: String? = nil,
         onEdit: ((String) -> Void)? = nil, onCommit: @escaping (String) -> Void) {
        self.placeholder = placeholder
        self.value = value
        self.enabled = enabled
        self.monospaced = monospaced
        self.limit = limit
        self.flushWhenHidden = flushWhenHidden
        self.accessibilityTitle = accessibilityTitle
        self.fieldID = fieldID
        self.onEdit = onEdit
        self.onCommit = onCommit
    }

    private var text: String { entered ?? value }

    var body: some View {
        FieldBox(disabled: !enabled) {
            if let symbol {
                Image(systemName: symbol).glyph(GlyphSize.field).foregroundStyle(Palette.mutedFg)
                    .accessibilityHidden(true)
            }
            editor
        }
        .onAppear(perform: sync)
        .onChange(of: value) { _, _ in if draft.pending(entered, target: target) == nil { sync() } }
        .onChange(of: target) { _, _ in sync() }
        .onChange(of: focused) { _, f in if !f { commit() } }
        .onChange(of: appearsActive) { _, active in if !active && flushWhenHidden { commit() } }
        .onDisappear { if flushWhenHidden { commit() } }
        // Cmd+Q with the field focused sends no blur and no disappear: save the draft before the app goes.
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in commit() }
    }

    @ViewBuilder private var editor: some View {
        let field = TextField(placeholder, text: liveText ?? Binding(get: { text }, set: edit),
                              prompt: Text(placeholder).foregroundStyle(Palette.placeholder))
            .textFieldStyle(.plain)
            .font(monospaced ? Typography.mono : Typography.body)
            .foregroundStyle(Palette.fg)
            .accessibilityLabel(accessibilityTitle ?? placeholder)
            .focused(focus ?? $focused).disabled(!enabled)
            .onSubmit { if let submit { submit() } else { commit() } }
            .onExitCommand(perform: exit)
        if let fieldID { field.qaID(fieldID) } else { field }
    }

    private func edit(_ text: String) {
        let next = limit.map { String(text.prefix($0)) } ?? text
        entered = next
        onEdit?(next)
    }

    private func sync() {
        entered = nil
        draft.show(value, for: target)
    }

    private func commit() {
        guard liveText == nil, enabled, let pending = draft.pending(entered, target: target), pending != value else { sync(); return }
        draft.show(pending, for: target)
        onCommit(pending)
    }
}

extension TextInputField {
    init(placeholder: String, text: Binding<String>, symbol: String? = nil, focus: FocusState<Bool>.Binding? = nil,
         accessibilityTitle: String? = nil, fieldID: String? = nil, onSubmit: (() -> Void)? = nil, onEscape: (() -> Void)? = nil) {
        self.init(placeholder: placeholder, value: "", accessibilityTitle: accessibilityTitle, fieldID: fieldID) { _ in }
        liveText = text
        self.symbol = symbol
        self.focus = focus
        submit = onSubmit
        exit = onEscape
    }
}
