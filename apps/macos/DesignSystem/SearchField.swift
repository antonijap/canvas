import SwiftUI

struct SearchField: View {
    enum Size {
        case regular, header, compact

        var height: CGFloat {
            switch self {
            case .regular: Metric.control
            case .header: Metric.field
            case .compact: 24
            }
        }

        var inset: CGFloat {
            switch self {
            case .regular: 12
            case .header: 10
            case .compact: 8
            }
        }
    }

    let prompt: String
    @Binding var text: String
    var size: Size = .regular
    var font = Typography.body
    var fill = Palette.hover
    var focus: FocusState<Bool>.Binding?
    var qaLabel: String?
    var accessibilityTitle: String?
    var onMove: ((Int) -> Void)?
    var onEscape: (() -> Void)?
    var onSubmit: (() -> Void)?
    @FocusState private var ownFocus: Bool

    var body: some View {
        let inset = size.inset
        HStack(spacing: PillPadding.gap(height: size.height, horizontal: inset, font: Typography.bodyFont)) {
            Image(systemName: "magnifyingglass").glyph(12).frame(width: 12).foregroundStyle(Palette.mutedFg)
                .accessibilityHidden(true)
            editor
        }
        .padding(.leading, PillPadding.icon(height: size.height, icon: 12))
        .padding(.trailing, PillPadding.text(height: size.height, base: inset))
        .frame(height: size.height)
        .background(Capsule().fill(fill))
    }

    private var editor: some View {
        TextField(prompt, text: $text, prompt: Text(prompt).foregroundStyle(Palette.placeholder))
            .textFieldStyle(.plain).font(font).lineLimit(1)
            .accessibilityLabel(accessibilityTitle ?? prompt)
            .qaText(qaLabel ?? prompt)
            .focused(focus ?? $ownFocus)
            .onSubmit { onSubmit?() }
            .onKeyPress(.downArrow) { move(1) }
            .onKeyPress(.upArrow) { move(-1) }
            .onKeyPress(.escape) {
                guard let onEscape else { return .ignored }
                onEscape()
                return .handled
            }
    }

    private func move(_ direction: Int) -> KeyPress.Result {
        guard let onMove else { return .ignored }
        onMove(direction)
        return .handled
    }
}
