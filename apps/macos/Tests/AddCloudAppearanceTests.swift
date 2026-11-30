// Run: bash apps/macos/Tests/run-offscreen.sh AddCloudAppearanceTests
import AppKit
import SwiftUI
import WebKit

@main
struct AddCloudAppearanceTests {
    struct Fixture {
        let name: String
        let step: AddCloudStep
        var draft = AddCloudDraft()
        var cloud: CloudEntry?
    }

    @MainActor static func main() throws {
        let out = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? "../../qa/out/join-dialog")
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let model = CanvasModel(configuration: WKWebViewConfiguration(), base: URL(string: "http://127.0.0.1:5199")!)
        let invite = CloudInvite(name: "Studio", hostId: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b",
                                 addr: "tc" + String(repeating: "a", count: 32), code: "", link: "")
        let code = "ccj" + "_" + String(repeating: "0", count: 16) + "." + String(repeating: "a", count: 43)
        let inviteLink = "canvas://cloud/join?v=1&host=\(invite.hostId)&tc=\(invite.addr)&code=\(code)&name=Studio"
        precondition(CloudInvite.parse(inviteLink)?.name == "Studio")
        let fixtures = [
            Fixture(name: "pick", step: .pick),
            Fixture(name: "join-empty", step: .join(nil)),
            Fixture(name: "join-typed-invalid", step: .join(nil), draft: .init(link: "canvas://cloud/join")),
            Fixture(name: "join-typed-valid", step: .join(nil), draft: .init(link: inviteLink)),
            Fixture(name: "join-link", step: .join(invite)),
            Fixture(name: "join-already", step: .join(invite), cloud: .init(url: invite.url, name: "Studio", kind: .joined)),
            Fixture(name: "join-hosts-it", step: .join(invite), cloud: .init(url: invite.url, name: "Studio", kind: .hosted)),
            Fixture(name: "join-error", step: .join(invite), draft: .init(problem: "Could not reach the host.")),
            Fixture(name: "join-working", step: .join(invite), draft: .init(working: true)),
            Fixture(name: "host", step: .host, draft: .init(cloudName: "Studio")),
            Fixture(name: "server-empty", step: .server),
            Fixture(name: "server-local", step: .server, draft: .init(address: "http://localhost:9000", devEmail: "anna@studio.test")),
        ]
        let standard = UserDefaults.standard
        let saved = AppSettings.load(standard)
        defer { saved.save(standard); NSApp.appearance = nil }
        var failures = 0
        for dark in [false, true] {
            let appearance = NSAppearance(named: dark ? .darkAqua : .aqua)!
            let opposite = NSAppearance(named: dark ? .aqua : .darkAqua)!
            let label = dark ? "dark" : "light"
            let expected = dark ? 0x27272A : 0xFFFFFF
            for forced in [false, true] {
                NSApp.appearance = appearance
                (forced ? opposite : appearance).performAsCurrentDrawingAppearance {
                    for fixture in fixtures {
                        model.prefs.clouds = fixture.cloud.map { [$0] } ?? []
                        let route = AddCloudPanel.Route()
                        route.step = fixture.step
                        let window = AddCloudPanel.makeWindow(AddCloudSheet(model: model, route: route, draft: fixture.draft) {})
                        let mode = forced ? "forced-" + label : label
                        let name = mode + "-" + fixture.name
                        let view = window.contentView!
                        window.setContentSize(view.fittingSize)
                        let bitmap: NSBitmapImageRep
                        do {
                            bitmap = try offscreenBitmap(view)
                            try writeOffscreenPNG(bitmap, to: out.appendingPathComponent(name + ".png"))
                        } catch { preconditionFailure("Could not save \(name): \(error)") }
                        var windowColor: NSColor?
                        appearance.performAsCurrentDrawingAppearance { windowColor = window.backgroundColor.usingColorSpace(.sRGB) }
                        var pixel = [Int](repeating: 0, count: 4)
                        bitmap.getPixel(&pixel, atX: 2, y: 2)
                        let viewColor = (pixel[0] << 16) | (pixel[1] << 8) | pixel[2]
                        let appearanceName: NSAppearance.Name = dark ? .darkAqua : .aqua
                        let correctAppearance = view.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == appearanceName
                        if rgb(windowColor) != expected || !near(viewColor, expected) || !correctAppearance || !window.titlebarAppearsTransparent {
                            failures += 1
                            print("FAIL \(name): window \(hex(rgb(windowColor))), view \(hex(viewColor)), expected \(hex(expected)) and transparent title bar")
                        }
                        window.close()
                    }
                }
            }
        }
        print("Rendered \(fixtures.count * 4) offscreen views. \(failures) appearance failures.")
        if failures > 0 { exit(1) }
    }

    static func rgb(_ input: NSColor?) -> Int {
        guard let c = input?.usingColorSpace(.sRGB) else { return -1 }
        return (Int((c.redComponent * 255).rounded()) << 16)
            | (Int((c.greenComponent * 255).rounded()) << 8)
            | Int((c.blueComponent * 255).rounded())
    }

    static func near(_ a: Int, _ b: Int) -> Bool {
        [0, 8, 16].allSatisfy { abs(((a >> $0) & 255) - ((b >> $0) & 255)) <= 2 }
    }

    static func hex(_ rgb: Int) -> String { String(format: "#%06X", rgb) }
}
