import SwiftUI

struct SectionHeader<Trailing: View>: View {
    enum Level { case group, card }

    let title: String
    var level: Level = .group
    var detail: String? = nil
    var symbol: String? = nil
    var tint: Color? = nil
    var expanded: Bool? = nil
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 6) {
            if let expanded { SectionHeader<EmptyView>.chevron(expanded: expanded) }
            if let symbol { Image(systemName: symbol).glyph(10).foregroundStyle(tint ?? Palette.mutedFg) }
            Text(title)
                .font(level == .group ? Typography.section : Typography.label.weight(.semibold))
                .foregroundStyle(level == .group ? Palette.mutedFg : Palette.fg)
                .lineLimit(1)
                .qaText(title)
            if let detail {
                Text(detail).font(Typography.micro).monospacedDigit()
                    .foregroundStyle(Palette.mutedFg).lineLimit(1)
            }
            Spacer(minLength: 0)
            trailing()
        }
    }
}

extension SectionHeader where Trailing == EmptyView {
    init(title: String, level: Level = .group, detail: String? = nil, expanded: Bool? = nil) {
        self.init(title: title, level: level, detail: detail, expanded: expanded, trailing: { EmptyView() })
    }

    static func chevron(expanded: Bool) -> some View {
        Image(systemName: expanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(Palette.mutedFg)
            .frame(width: 10)
            .accessibilityHidden(true)
    }

    static func sidebarDisclosure(title: String, collapsed: Binding<Bool>) -> some View {
        Button {
            withAnimation(Motion.fast) { collapsed.wrappedValue.toggle() }
        } label: {
            // Title first, chevron after it, so "Pages" and "Layers" line up with the sidebar's other group labels.
            HStack(spacing: 4) {
                Self(title: title).fixedSize()
                chevron(expanded: !collapsed.wrappedValue)
                Spacer(minLength: 0)
            }
                .padding(.horizontal, 6)
                .frame(height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(collapsed.wrappedValue ? "Show \(title)" : "Hide \(title)")
        .qaID("sidebar-group-toggle", label: title)
    }
}
