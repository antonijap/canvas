// Run: bash apps/macos/Tests/run-offscreen.sh ChipLayoutTests
import AppKit
import SwiftUI

@main
struct ChipLayoutTests {
    @MainActor static func main() {
        var failures = 0
        func check(_ condition: Bool, _ message: String) {
            if !condition { failures += 1; print("FAIL: \(message)") }
        }
        func size<V: View>(_ view: V) -> NSSize {
            NSHostingView(rootView: view).fittingSize
        }
        let alpha = size(ChipLabel(text: "Alpha", tone: .alpha))
        let plain = size(Text("Alpha").font(.system(size: 12, weight: .medium)))
        check(alpha.height == 22, "Alpha has the shared 22-point height, got \(alpha.height)")
        let textInset: CGFloat = 10.5
        check(abs(alpha.width - plain.width - 2 * textInset) < 1, "Alpha uses 12-point medium text and compensated text insets")
        for (text, tone) in [("Live", HomeLogic.Tone.live), ("Sign in", .attention), ("Checking", .muted)] {
            let chip = ChipLabel(text: text, tone: .cloud(tone))
            let status = size(chip)
            let button = size(Button(action: {}) { chip }.buttonStyle(.plain))
            let label = size(Text(text).font(.system(size: 12, weight: .medium)))
            check(status == button, "\(text) has the same size in a row and in an action")
            check(status.height == alpha.height, "\(text) matches Alpha height")
            let leading = tone == .muted ? textInset : 8 + 6 + ChipMetric.dotGap
            check(abs(status.width - label.width - leading - textInset) < 1, "\(text) shares typography and centres its leading dot when present")
        }
        for (text, tone) in [("Auto", ChipLabel.Tone.trackingAuto(isOn: true)), ("Missing", .missing), ("Canvas only", .neutral), ("4.5:1 AA", .contrastPass)] {
            let chip = size(ChipLabel(text: text, tone: tone, size: .small))
            check(chip.height == 16 && ChipLabel.Size.small.radius == 8, "\(text) uses the 16-point capsule")
        }
        let token = ChipLabel(text: "Studio accent", tone: .token(hovering: false), size: .token)
        let swatch = ChipLabel(text: token.text, tone: .token(hovering: true), size: .token, swatch: .blue)
        check(size(token).height == 20 && size(swatch).height == 20 && ChipLabel.Size.token.radius == 6, "Token chips preserve their height and corners")
        check(size(swatch).width > size(token).width, "A color token chip leaves space for its swatch")
        let narrow = ImageRenderer(content: swatch)
        narrow.proposedSize = ProposedViewSize(width: 50, height: 20)
        check((narrow.nsImage?.size.width ?? .infinity) <= 50, "A token chip can fit a narrow field")
        print(failures == 0 ? "ok: chip layout" : "\(failures) chip layout failures")
        exit(failures == 0 ? 0 : 1)
    }
}
