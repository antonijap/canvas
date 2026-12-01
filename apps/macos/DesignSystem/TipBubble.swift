import SwiftUI

struct TipBubble: View {
    let text: String
    var keys: [String] = []
    var dark = false
    var detail: String? = nil

    var body: some View {
        let radius: CGFloat = dark ? 6 : 5
        let base: CGFloat = dark ? 8 : 7
        let font = dark ? Typography.labelFont : Typography.microFont
        let gap = PillPadding.gap(vertical: TooltipInsets.vertical, horizontal: base, font: font)
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        let bubble = TooltipInsets(radius: radius, base: base, trailingIcon: keys.isEmpty || detail != nil ? nil : Keycap.Size.regular.height) {
            HStack(spacing: detail == nil ? gap : 8) {
                Text(text)
                    .font(dark ? Typography.label : Typography.micro)
                    .foregroundStyle(dark ? Color.white : Palette.fg)
                    .lineLimit(dark ? 1 : 4)
                if !keys.isEmpty { Keycaps(keys: keys, tone: dark ? .dark : .standard).fixedSize() }
                if let detail {
                    Text(detail).font(.system(size: 12)).foregroundStyle(.white.opacity(0.65)).lineLimit(1)
                }
            }
            .frame(maxWidth: dark ? nil : 280, alignment: .leading)
        }
        if dark {
            bubble.glassBar(in: shape, fill: Palette.tooltip).fixedSize()
        } else {
            bubble.background(shape.fill(Palette.popover))
                .shadow(color: .black.opacity(0.08), radius: 1.5, y: 1)
                .shadow(color: .black.opacity(0.18), radius: 8, y: 4)
        }
    }
}
