import SwiftUI

struct Keycap: View {
    enum Size {
        case regular, small

        var height: CGFloat { self == .regular ? 20 : 16 }
        var radius: CGFloat { self == .regular ? 5 : 4 }
    }

    enum Tone {
        case standard, sidebar, dark

        var fill: Color {
            switch self {
            case .standard: Palette.active
            case .sidebar: SidebarStyle.selection
            case .dark: .white.opacity(0.15)
            }
        }

        var glyph: Color { self == .dark ? .white.opacity(0.85) : Palette.fg }
    }

    let key: String
    var size: Size = .regular
    var tone: Tone = .standard

    private var symbol: String? {
        ShortcutCatalog.symbols[key] ?? (ShortcutCatalog.symbols.values.contains(key) ? key : nil)
    }

    var body: some View {
        let weight: Font.Weight = size == .small ? .medium : .semibold
        Group {
            if let symbol {
                Image(systemName: symbol).font(.system(size: size == .small ? 9 : 10, weight: weight))
            } else {
                Text(key).font(.system(size: 11, weight: weight)).lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .frame(minWidth: key.count > 1 ? size.height : nil)
                    .padding(.horizontal, PillPadding.text(height: size.height, radius: size.radius, base: key.count > 1 ? 5 : 0))
            }
        }
        .foregroundStyle(tone.glyph)
        .frame(minWidth: size.height)
        .frame(height: size.height)
        .background(tone.fill, in: RoundedRectangle(cornerRadius: size.radius, style: .continuous))
    }
}

struct Keycaps: View {
    let keys: [String]
    var size: Keycap.Size = .regular
    var tone: Keycap.Tone = .standard

    var body: some View {
        let spacing: CGFloat = switch tone {
        case .standard: 3
        case .sidebar: 6
        case .dark: 2
        }
        HStack(spacing: spacing) {
            ForEach(keys.indices, id: \.self) { i in
                Keycap(key: keys[i], size: size, tone: tone)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(keys.joined(separator: " "))
    }
}
