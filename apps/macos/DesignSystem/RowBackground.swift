import SwiftUI

private struct RowBackground: ViewModifier {
    let sidebar: Bool
    let selected: Bool
    let hovering: Bool

    func body(content: Content) -> some View {
        content.background(
            RoundedRectangle(cornerRadius: sidebar ? SidebarStyle.radius : Metric.radiusRow, style: .continuous)
                .fill(selected ? (sidebar ? SidebarStyle.selection : Palette.active) : hovering ? Palette.hover : .clear)
        )
    }
}

extension View {
    func rowBackground(sidebar: Bool = false, selected: Bool, hovering: Bool = false) -> some View {
        modifier(RowBackground(sidebar: sidebar, selected: selected, hovering: hovering))
    }
}
