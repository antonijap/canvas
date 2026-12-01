import SwiftUI

struct ChipLabel: View {
    enum Size {
        case small, standard, token

        var height: CGFloat {
            switch self {
            case .small: 16
            case .standard: ChipMetric.height
            case .token: 20
            }
        }

        var radius: CGFloat {
            switch self {
            case .small: height / 2
            case .standard: ChipMetric.cornerRadius
            case .token: 6
            }
        }

        var baseInset: CGFloat { self == .standard ? ChipMetric.horizontalPadding : 5 }

        var font: NSFont {
            switch self {
            case .small: NSFont.systemFont(ofSize: 10, weight: .semibold)
            case .standard: Typography.chipFont
            case .token: NSFont.systemFont(ofSize: 12)
            }
        }
    }

    enum Tone {
        case alpha, neutral, missing, contrastPass, contrastFail
        case trackingAuto(isOn: Bool)
        case cloud(HomeLogic.Tone)
        case token(hovering: Bool)

        var colors: (fill: Color, ink: Color) {
            switch self {
            case .alpha: (BadgeInk.amberFill, BadgeInk.amber)
            case .neutral, .trackingAuto(false): (Palette.hover, Palette.mutedFg)
            case .missing: (Palette.warn.opacity(0.16), Color(light: 0x854D0E, dark: 0xF59E0B))
            case .trackingAuto(true): (Palette.sel.opacity(0.14), Palette.sel)
            case .contrastPass: (Palette.ok.opacity(0.14), CloudInk.live)
            case .contrastFail: (Palette.warn.opacity(0.14), CloudInk.warn)
            case .cloud(.live): (Palette.ok.opacity(0.16), CloudInk.live)
            case .cloud(.attention): (Palette.warn.opacity(0.18), CloudInk.warn)
            case .cloud(.muted): (Palette.active, Palette.mutedFg)
            case .token(let hovering): (hovering ? Palette.active.opacity(1.6) : Palette.active, Palette.fg)
            }
        }

        func font(at size: Size) -> NSFont {
            if case .trackingAuto = self { return NSFont.systemFont(ofSize: 11, weight: .semibold) }
            return size.font
        }

        var dot: Color? {
            switch self {
            case .cloud(.live): Palette.ok
            case .cloud(.attention): Palette.warn
            default: nil
            }
        }
    }

    let text: String
    let tone: Tone
    var size: Size = .standard
    var swatch: Color? = nil

    var body: some View {
        let font = tone.font(at: size)
        let labelFont = size == .small ? Font(font).monospacedDigit() : Font(font)
        let textInset = PillPadding.text(height: size.height, radius: size.radius, base: size.baseInset)
        let swatchSize: CGFloat = 12
        let dot = tone.dot
        let iconSize = swatch.map { _ in swatchSize } ?? dot.map { _ in ChipMetric.dotSize }
        let gap = size == .standard ? ChipMetric.dotGap : PillPadding.gap(height: size.height, horizontal: size.baseInset, font: font)
        let shape = size == .small ? AnyShape(Capsule()) : AnyShape(RoundedRectangle(cornerRadius: size.radius))

        HStack(spacing: gap) {
            if let swatch {
                ColorChip(color: swatch).scaleEffect(swatchSize / 14).frame(width: swatchSize, height: swatchSize)
            } else if let dot {
                StatusDot(color: dot, size: ChipMetric.dotSize)
            }
            Text(text).font(labelFont).foregroundStyle(tone.colors.ink)
                .lineLimit(1).truncationMode(.middle).frame(height: font.pointSize).qaText(text)
        }
        .padding(.leading, iconSize.map { PillPadding.icon(height: size.height, icon: $0) } ?? textInset)
        .padding(.trailing, textInset)
        .frame(height: size.height)
        .background(shape.fill(tone.colors.fill))
        .contentShape(shape)
        .fixedSize(horizontal: size != .token, vertical: true)
    }
}

/// Status text follows the hue of its own tinted background.
enum CloudInk {
    static let live = Color(light: 0x15803D, dark: 0x86EFAC)
    static let warn = Color(light: 0xB45309, dark: 0xFCD34D)
}
