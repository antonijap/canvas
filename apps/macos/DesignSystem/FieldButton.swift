import SwiftUI

/// An action at field height, so it lines up with the fields beside it.
struct FieldButton: View {
    enum Style {
        case plain, prominent, destructive, component
    }

    let title: String
    let symbol: String?
    var style: Style = .plain
    /// As wide as its column and a control tall.
    var wide = false
    var trailing: CGFloat? = nil
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled
    @State private var hovering = false

    private var ink: Color {
        switch style {
        case .plain: Palette.fg
        case .prominent: Palette.primaryFg
        case .destructive: Palette.danger
        case .component: Palette.component
        }
    }

    private var fill: Color {
        let highlighted = isEnabled && hovering
        switch style {
        case .plain, .destructive: return highlighted ? Palette.active : Palette.field.opacity(0.6)
        case .prominent: return Palette.primary.opacity(highlighted ? 0.88 : 1)
        case .component: return Palette.componentSoft.opacity(highlighted ? 1.6 : 1)
        }
    }

    var body: some View {
        let component = style == .component
        let shape = RoundedRectangle(cornerRadius: Metric.radiusField, style: .continuous)
        return Button(action: action) {
            HStack(alignment: component ? .center : .firstTextBaseline, spacing: 6) {
                if let symbol {
                    Image(systemName: symbol).glyph(component ? GlyphSize.caption : GlyphSize.field)
                        .qaID("field-button-glyph", label: title)
                }
                Text(title).font(Typography.label).lineLimit(1).qaID("field-button-text", label: title)
            }
            .capCentered(12, weight: .medium)
            .foregroundStyle(ink)
            // Optical padding accounts for the side bearings of the glyph and closing ellipsis.
            .padding(.leading, component ? 10 : (symbol == nil ? 12 : 11.5))
            .padding(.trailing, trailing ?? (component ? 10 : (title.hasSuffix("\u{2026}") ? 11 : 12)))
            .frame(maxWidth: wide ? .infinity : nil).frame(height: wide ? Metric.control : Metric.field)
            .background(shape.fill(fill))
            .qaID("field-button", label: title)
            .contentShape(shape)
        }
        .buttonStyle(FieldButtonPress())
        .opacity(isEnabled ? 1 : 0.5)
        .onHover { h in withAnimation(Motion.fast) { hovering = h } }
    }
}

/// Pressed feedback only: `.plain` also fades a disabled label, on top of the button's own disabled look.
private struct FieldButtonPress: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.7 : 1)
    }
}
