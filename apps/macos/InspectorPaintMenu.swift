import SwiftUI

struct FillTypeMenu<Shaders: View>: View {
    let choose: (PaintLogic.PaintKind) -> Void
    @ViewBuilder let shaders: () -> Shaders
    @State private var hovered: PaintLogic.PaintKind?
    @FocusState private var focused: PaintLogic.PaintKind?

    private let height: CGFloat = 26
    private let glyph: CGFloat = 12

    var body: some View {
        VStack(spacing: 0) {
            ForEach(PaintLogic.PaintKind.fillMenu, id: \.self) { kind in
                Group {
                    if kind == .shader {
                        Menu(content: shaders) { label(kind) }
                            .menuStyle(.button).menuIndicator(.hidden).help(kind.menuTitle)
                    } else {
                        Button { choose(kind) } label: { label(kind) }
                            .help(kind.menuTitle)
                    }
                }
                .accessibilityLabel(kind.menuTitle)
                .qaID("fill-type", label: kind.menuTitle)
                .focusable().focused($focused, equals: kind).focusEffectDisabled()
                .onHover { entered in
                    if entered { hovered = kind }
                    else if hovered == kind { hovered = nil }
                }
            }
        }
        .buttonStyle(.plain)
        .padding(4)
        .frame(width: 164)
        .background(Palette.popover)
        .defaultFocus($focused, .solid)
        .onMoveCommand { direction in
            guard direction == .up || direction == .down else { return }
            let kinds = PaintLogic.PaintKind.fillMenu
            let index = kinds.firstIndex(of: focused ?? .solid) ?? 0
            let step = direction == .up ? -1 : 1
            hovered = nil
            focused = kinds[(index + step + kinds.count) % kinds.count]
        }
    }

    private func label(_ kind: PaintLogic.PaintKind) -> some View {
        HStack(spacing: PillPadding.gap(height: height, horizontal: 8, font: Typography.bodyFont)) {
            Image(systemName: kind.menuSymbol).font(.system(size: glyph)).foregroundStyle(Palette.mutedFg)
                .frame(width: glyph).accessibilityHidden(true)
            Text(kind.menuTitle).font(Typography.body).lineLimit(1)
            Spacer(minLength: 0)
            if kind == .shader {
                Image(systemName: "chevron.right").font(.system(size: 8, weight: .medium))
                    .foregroundStyle(Palette.mutedFg).accessibilityHidden(true)
            }
        }
        .foregroundStyle(Palette.fg)
        .padding(.leading, PillPadding.icon(height: height, icon: glyph))
        .padding(.trailing, PillPadding.text(height: height, base: 6))
        .frame(height: height)
        .background(Capsule().fill((hovered ?? focused) == kind ? Palette.hover : .clear))
        .contentShape(Rectangle())
    }
}
