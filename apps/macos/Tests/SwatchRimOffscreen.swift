// Run: bash apps/macos/Tests/run-offscreen.sh SwatchRimOffscreen [out.png]
// A dark opaque swatch on a dark sidebar must show no light rim: the checkerboard behind it stays inside its edge.
import AppKit
import SwiftUI

@main
struct SwatchRimOffscreen {
    @MainActor static func main() {
        let navy = Color(red: 0.13, green: 0.18, blue: 0.35)
        let view = ColorChip(color: navy).padding(8).background(Color(white: 0.12)).environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 4
        let rep = NSBitmapImageRep(data: renderer.nsImage!.tiffRepresentation!)!
        if let path = CommandLine.arguments.dropFirst().first {
            try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
        }
        var brightest: CGFloat = 0
        for y in 0..<rep.pixelsHigh { for x in 0..<rep.pixelsWide { brightest = max(brightest, rep.colorAt(x: x, y: y)!.brightnessComponent) } }
        // The navy itself is 0.35 bright; a white checker edge pushed the rim past 0.43.
        guard brightest <= 0.37 else { print("FAIL: light rim around the swatch, brightest pixel \(brightest)"); exit(1) }
        print("ok: no rim, brightest pixel \(brightest)")
    }
}
