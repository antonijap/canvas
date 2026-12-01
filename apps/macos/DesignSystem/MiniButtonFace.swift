import SwiftUI

struct MiniButtonFace: View {
    let symbol: String
    var active = false
    var hovering = false
    var inRow = false
    var inField = false
    var side: CGFloat = Metric.sidebarRow
    var radius: CGFloat? = nil
    var glyphSize: CGFloat = GlyphSize.field
    var glyphNudge: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var fill: Color {
        if active || inField { return Palette.active }
        if hovering { return inRow ? Palette.active : Palette.hover }
        return .clear
    }

    var body: some View {
        let width = inField ? 22 : inRow ? Metric.field : side
        let shape = RoundedRectangle(cornerRadius: radius ?? (inField ? 6 : inRow ? Metric.radiusField : width / 2),
                                     style: .continuous)
        Image(systemName: symbol).symbolRenderingMode(.hierarchical)
            .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
            .font(.system(size: glyphSize, weight: .medium))
            .foregroundStyle(active || hovering ? Palette.fg : Palette.mutedFg)
            .offset(y: glyphNudge)
            .frame(width: width, height: width)
            .background(shape.fill(fill))
            .contentShape(shape)
    }
}
