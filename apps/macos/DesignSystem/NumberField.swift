import SwiftUI

/// A numeric field with keyboard stepping, a value menu and optional scrubbing.
struct NumberField: View {
    let prefix: String
    var symbol: String?
    var value: Double?
    /// Used when a mixed or layout-driven field has no value.
    var placeholder = ""
    var suffix = ""
    var enabled = true
    var minimum: Double?
    var maximum: Double?
    /// Mixed values step each layer from its own value.
    var onStep: ((Double) -> Void)?
    var onRelative: ((String) -> Void)?
    var normalize: ((Double) -> Double)?
    var defaultValue: Double?
    var style: NumberFieldStyle = .expression
    var highlighted = false
    var valueTint: Color?
    var showsSuffix = true
    var fieldID = "number-field"
    var glyphID = "field-glyph"
    var accessibilityTitle: String?
    var trailing: AnyView?
    var writesUnchanged = false
    var recordsRelative = true
    /// An alternative to a single number, such as a list of padding values.
    var onText: ((String) -> Bool)?
    let onCommit: (Double) -> Void

    @Environment(\.editTarget) private var target
    @Environment(\.bindButtonShown) private var bindShown
    @Environment(\.isEnabled) private var fieldEnabled
    @State private var entered: String?
    @State private var draft = FieldDraft()
    @State private var scrub: ScrubSession?
    @FocusState private var focused: Bool

    private var fallback: Double? {
        if case .tracking = style { return 0 }
        return nil
    }
    private var text: String { entered ?? displayed(value ?? fallback) }
    private var blank: Bool { value == nil && fallback == nil && placeholder.isEmpty }
    private var live: Bool { enabled && fieldEnabled && !blank }
    private var scrubs: Bool { live && style.scrubs && (value ?? fallback) != nil }
    private var bare: Bool { symbol == nil && prefix.isEmpty }
    private var integer: Bool {
        if case .integer = style { return true }
        return false
    }

    var body: some View {
        Group {
            if integer {
                HStack(spacing: 4) {
                    MiniButton(symbol: "minus", help: "Less", enabled: live && (value ?? 0) > (minimum ?? -.infinity), inRow: true) { step(by: -1) }
                    field.frame(width: suffix.isEmpty ? 56 : 84)
                    MiniButton(symbol: "plus", help: "More", enabled: live && (value ?? 0) < (maximum ?? .infinity), inRow: true) { step(by: 1) }
                }
            } else {
                field
            }
        }
        .onAppear(perform: sync)
        // Untouched fields follow Undo, even while focused.
        .onChange(of: value) { _, _ in if draft.pending(entered, target: target) == nil && scrub == nil { sync() } }
        .onChange(of: target) { _, _ in if scrub == nil { sync() } }
        .onChange(of: focused) { _, f in
            if !f {
                if style.commitsOnBlur { commit() } else { sync() }
            }
        }
    }

    private var field: some View {
        FieldBox(disabled: !enabled || blank) {
            if !bare {
                ScrubHandle(enabled: scrubs, begin: beginScrub, move: { moveScrub($0, step: $1) }, end: endScrub) {
                    if let symbol {
                        Image(systemName: symbol).glyph(11).imageScale(glyphID == "tracking-glyph" ? .small : .medium)
                            .foregroundStyle(highlighted ? Palette.sel : Palette.mutedFg).qaID(glyphID, label: symbol)
                    } else {
                        Text(prefix).font(Typography.micro).foregroundStyle(Palette.mutedFg)
                    }
                }
                .padding(.leading, -4).padding(.trailing, -2)
            }
            TextField(placeholder, text: Binding(get: { text }, set: { entered = $0 }),
                      prompt: Text(placeholder).foregroundStyle(Palette.placeholder))
                .textFieldStyle(.plain).font(Typography.body).monospacedDigit()
                .multilineTextAlignment(integer ? .trailing : .leading)
                .foregroundStyle(focused ? Palette.fg : valueTint ?? Palette.fg)
                .accessibilityLabel(accessibilityTitle ?? placeholder)
                .focused($focused).disabled(!live)
                .onSubmit(commit)
                .onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { press in
                    guard live, style.arrowSteps else { return .ignored }
                    step(by: NumericInput.step(press.modifiers) * (press.key == .upArrow ? 1 : -1))
                    return .handled
                }
                .onKeyPress(.escape) { sync(); focused = false; return .handled }
                .layoutPriority(1)
            if let trailing {
                trailing
            } else if showsSuffix && !suffix.isEmpty {
                if bare && !integer {
                    ScrubHandle(enabled: scrubs, width: 10, begin: beginScrub,
                                move: { moveScrub($0, step: $1) }, end: endScrub) { suffixLabel }
                } else {
                    suffixLabel.opacity(bindShown ? 0 : 1)
                }
            }
        }
        .qaID(fieldID)
        .overlay {
            if highlighted {
                RoundedRectangle(cornerRadius: Metric.radiusField, style: .continuous).stroke(Palette.sel, lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
        .modifier(FieldValueMenu.number(value, enabled: live, defaultValue: defaultValue, suffix: suffix, style: style) { apply($0) })
        .overlay {
            OptionScrub(enabled: scrubs, begin: beginScrub, move: { moveScrub($0, step: $1, speed: $2) }, end: endScrub)
        }
    }

    private var suffixLabel: some View {
        Text(suffix).font(integer ? Typography.body : Typography.micro).foregroundStyle(Palette.mutedFg).fixedSize()
    }

    private func beginScrub() {
        guard scrubs else { return }
        let start = style.parse(text, current: value) ?? value ?? fallback ?? 0
        scrub = ScrubSession(start: start, min: minimum, max: maximum, write: onCommit)
    }

    private func moveScrub(_ dx: Double, step: Double, speed: Double = 1) {
        guard let scrub else { return }
        show(scrub.move(dx, step: step * style.scrubMultiplier, speed: speed))
    }

    private func endScrub() { scrub?.end(); scrub = nil }

    private func displayed(_ value: Double?) -> String { value.map { style.format($0) } ?? "" }

    private func show(_ value: Double?) {
        entered = displayed(value)
        draft.show(text, for: target)
    }

    private func sync() {
        entered = nil
        draft.show(text, for: target)
    }

    private func step(by multiplier: Double) {
        guard draft.target == target else { sync(); return }
        guard let base = style.parse(text, current: value) ?? value ?? fallback else {
            if let onStep { onStep(multiplier) }
            return
        }
        // Every key press is one edit. Mark its value as shown so a subsequent blur cannot write it again.
        apply(style.stepped(from: base, by: multiplier))
    }

    private func commit() {
        guard live, let input = draft.pending(entered, target: target) else { sync(); return }
        if let onText, onText(input) { sync(); return }
        let relative = FieldMath.isRelative(input)
        if value == nil, relative, let onRelative { onRelative(input); sync(); return }
        guard let raw = style.parse(input, current: value) else { sync(); return }
        apply(raw, relative: recordsRelative && style == .expression && relative ? input : nil)
    }

    private func apply(_ raw: Double, relative: String? = nil) {
        let v = NumericInput.clean(NumericInput.clamp(normalize?(raw) ?? raw, minimum, maximum))
        let shouldWrite = v != value || writesUnchanged
        show(style == .scale ? value : v)
        guard shouldWrite else { return }
        EditGesture.relative = relative
        defer { EditGesture.relative = nil }
        onCommit(v)
    }

    static func format(_ value: Double) -> String { NumberFieldStyle.expression.format(value) }
}

extension NumberField {
    init(value: Int, range: ClosedRange<Int>, step: Int, unit: String?, label: String, onCommit: @escaping (Int) -> Void) {
        self.init(prefix: "", value: Double(value), suffix: unit ?? "", minimum: Double(range.lowerBound),
                  maximum: Double(range.upperBound), style: .integer(step: step), accessibilityTitle: label) { onCommit(Int($0)) }
    }
}
