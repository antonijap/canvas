import SwiftUI

/// A shared track for exclusive choices, independent toggles, and momentary actions.
struct SegmentedIcons<Tag: Hashable>: View {
    enum Content {
        case icon(String), text(String)
    }

    struct Item {
        let content: Content
        let tag: Tag
        let label: String
        var help = ""
        var enabled = true
        var qaID: String?
        var qaLabel: String?
    }

    private let segments: [Item]
    private let selected: Set<Tag>
    private let enabled: Bool
    private let toggles: Bool
    private let compact: Bool
    private let textFont: Font
    private let fixedLabels: Bool
    private let onSelect: (Tag) -> Void
    @Environment(\.fieldFill) private var fieldFill

    init(segments: [Item], selected: Set<Tag> = [], enabled: Bool = true, toggles: Bool = false,
         compact: Bool = false, textFont: Font = Typography.micro, fixedLabels: Bool = false,
         onSelect: @escaping (Tag) -> Void) {
        self.segments = segments
        self.selected = selected
        self.enabled = enabled
        self.toggles = toggles
        self.compact = compact
        self.textFont = textFont
        self.fixedLabels = fixedLabels
        self.onSelect = onSelect
    }

    init(items: [(symbol: String, tag: Tag, help: String)], selection: Tag?, enabled: Bool = true,
         onSelect: @escaping (Tag) -> Void) {
        self.init(segments: items.map { Item(content: .icon($0.symbol), tag: $0.tag, label: $0.help, help: $0.help) },
                  selected: selection.map { [$0] } ?? [], enabled: enabled, onSelect: onSelect)
    }

    init(textItems: [(title: String, tag: Tag)], selection: Tag?, enabled: Bool = true,
         compact: Bool = false, textFont: Font = Typography.micro, fixedLabels: Bool = false,
         onSelect: @escaping (Tag) -> Void) {
        self.init(segments: textItems.map { Item(content: .text($0.title), tag: $0.tag, label: $0.title) },
                  selected: selection.map { [$0] } ?? [], enabled: enabled, compact: compact,
                  textFont: textFont, fixedLabels: fixedLabels, onSelect: onSelect)
    }

    init(toggleItems: [(symbol: String, on: Bool, help: String)], enabled: Bool = true,
         onToggle: @escaping (Int, Bool) -> Void) where Tag == Int {
        let segments = toggleItems.enumerated().map { index, item in
            Item(content: .icon(item.symbol), tag: index, label: item.help, help: item.help)
        }
        let selected = Set(toggleItems.indices.filter { toggleItems[$0].on })
        self.init(segments: segments, selected: selected, enabled: enabled, toggles: true) { index in
            onToggle(index, !selected.contains(index))
        }
    }

    var body: some View {
        HStack(spacing: 2) {
            ForEach(segments.indices, id: \.self) { i in
                let item = segments[i]
                SegmentButton(item: item, selected: selected.contains(item.tag), toggles: toggles,
                              height: compact ? 20 : Metric.field - 4, textFont: textFont,
                              fixedLabels: fixedLabels, emphasize: compact) { onSelect(item.tag) }
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: Metric.radiusField, style: .continuous).fill(fieldFill))
        .opacity(enabled ? 1 : 0.5).disabled(!enabled)
    }

    private struct SegmentButton: View {
        let item: Item
        let selected: Bool
        let toggles: Bool
        let height: CGFloat
        let textFont: Font
        let fixedLabels: Bool
        let emphasize: Bool
        let action: () -> Void
        @State private var hovering = false
        @Environment(\.isEnabled) private var enabled

        @ViewBuilder var body: some View {
            let hovered = !selected && hovering && enabled && item.enabled
            let button = Button(action: action) {
                label
                    .foregroundStyle(selected || hovered ? Palette.fg : Palette.mutedFg)
                    .frame(maxWidth: .infinity).frame(height: height)
                    // Hover is lighter than the selected fill, so pointing at a segment never looks like a second choice.
                    .background(RoundedRectangle(cornerRadius: Metric.radiusField - 2, style: .continuous)
                        .fill(selected ? Palette.active : hovered ? Palette.hover : .clear))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(item.help)
            .accessibilityLabel(item.label)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .opacity(item.enabled ? 1 : 0.4).disabled(!item.enabled)
            .onHover { h in withAnimation(Motion.fast) { hovering = h } }

            if toggles {
                marked(button.accessibilityValue(selected ? "On" : "Off").accessibilityAddTraits(.isToggle))
            } else {
                marked(button)
            }
        }

        @ViewBuilder private var label: some View {
            switch item.content {
            case .icon(let symbol):
                Image(systemName: symbol).glyph(12)
            case .text(let title):
                let text = Text(title).font(textFont).fontWeight(emphasize && selected ? .semibold : nil)
                    .lineLimit(1).minimumScaleFactor(0.85).qaText(title)
                if fixedLabels { text.fixedSize().padding(.horizontal, 4) } else { text }
            }
        }

        @ViewBuilder private func marked<V: View>(_ view: V) -> some View {
            if let id = item.qaID { view.qaID(id, label: item.qaLabel) } else { view }
        }
    }
}
