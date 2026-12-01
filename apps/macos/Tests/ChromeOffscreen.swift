// Run with bash apps/macos/Tests/run-offscreen.sh ChromeOffscreen.
import AppKit
import SwiftUI
import WebKit

@main
struct ChromeOffscreen {
    @MainActor static func main() throws {
        let out = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? "../../qa/out/ds-chrome")
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

        let defaults = UserDefaults.standard
        let domain = defaults.volatileDomain(forName: UserDefaults.argumentDomain)
        var fixture = domain
        fixture[Recents.key] = Recents.encode([])
        fixture[AppSettings.prefix + CloudList.key] = CloudList.encode([])
        fixture[SidebarSection.defaultsKey] = SidebarSection.layers.rawValue
        fixture["canvas.sidebar.pagesCollapsed"] = false
        defaults.setVolatileDomain(fixture, forName: UserDefaults.argumentDomain)
        defer { defaults.setVolatileDomain(domain, forName: UserDefaults.argumentDomain) }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let model = CanvasModel(configuration: configuration, base: URL(string: "http://127.0.0.1:5199")!)
        model.revision = "fixture"
        model.pages = [PageInfo(id: "draft", name: "Studio draft", count: 0),
                       PageInfo(id: "review", name: "Review", count: 0)]
        model.activePage = "draft"

        var failures = 0
        let height = ToolPalette.height(compact: true)
        if height != 68 {
            failures += 1
            print("FAIL compact tool palette height \(height), expected 68")
        }
        for dark in [false, true] {
            let mode = dark ? "dark" : "light"
            let scheme: ColorScheme = dark ? .dark : .light
            let appearance = NSAppearance(named: dark ? .darkAqua : .aqua)!
            NSApp.appearance = appearance
            let rows = HStack(alignment: .top, spacing: 0) {
                HomeSidebar(model: model).frame(width: 224)
                ListRow(title: "Reference", sidebar: true, active: true).frame(width: 224)
            }
            .frame(width: 448, height: 190, alignment: .top)
            .background(Palette.canvasBg)
            .environment(\.colorScheme, scheme)
            let bitmap = try render(rows, appearance: appearance)
            let scale = bitmap.pixelsWide / 448
            let home = pixel(bitmap, x: 208 * scale, y: 14 * scale)
            let reference = pixel(bitmap, x: (224 + 208) * scale, y: 14 * scale)
            let plain = pixel(bitmap, x: (224 + 208) * scale, y: 42 * scale)
            if home != reference || reference == plain {
                failures += 1
                print("FAIL \(mode) Home Recents fill \(home), selected sidebar row \(reference), background \(plain)")
            }

            model.homeShown = false
            let sidebar = LeftColumn(model: model, panelWidth: Metric.sidebarWidth, panelMax: Metric.sidebarMax)
                .frame(width: Metric.sidebarWidth, height: 245)
                .background(Palette.canvasBg)
                .environment(\.colorScheme, scheme)
            try writeOffscreenPNG(render(sidebar, appearance: appearance), to: out.appendingPathComponent("\(mode)-sidebar-pages.png"))

            model.homeShown = true
            let homeView = ZStack(alignment: .topLeading) {
                HomeView(model: model, sidebarReserve: Metric.sidebarWidth)
                LeftColumn(model: model, panelWidth: Metric.sidebarWidth, panelMax: Metric.sidebarMax)
            }
            .frame(width: 684, height: 325)
            .background(Palette.canvasBg)
            .environment(\.colorScheme, scheme)
            try writeOffscreenPNG(render(homeView, appearance: appearance), to: out.appendingPathComponent("\(mode)-home.png"))

            let titlebar = TipLabel(text: "Quick actions", shortcut: "⌘K")
            let tool = TipBubble(text: "Sticker", keys: ["⇧S"])
            let panelSize = fittingSize(titlebar)
            let bubbleSize = fittingSize(TipBubble(text: "Quick actions", keys: ["⌘K"]))
            let room = 2 * TipLabel.shadowRoom
            let toolSize = fittingSize(tool)
            let key = fittingSize(Keycap(key: "S"))
            let chord = fittingSize(Keycap(key: "⇧S"))
            if panelSize != NSSize(width: bubbleSize.width + room, height: bubbleSize.height + room)
                || toolSize.height != 28 || key != NSSize(width: 20, height: 20) || chord.width <= key.width
                || chord.height != key.height || fittingSize(Keycap(key: "⌥", size: .small)) != NSSize(width: 16, height: 16) {
                failures += 1
                print("FAIL \(mode) chrome sizing: panel \(panelSize), bubble \(bubbleSize), tool \(toolSize), key \(key), chord \(chord)")
            }
            print("\(mode) titlebar tip fitting size \(panelSize)")

            let controls = VStack(alignment: .leading, spacing: 15) {
                HStack(spacing: 16) {
                    tool
                    TipBubble(text: "Ask about this", keys: ["command", "return"], dark: true)
                    TipBubble(text: "Updating artwork", dark: true, detail: "2 of 4")
                }
                HStack(spacing: 16) {
                    Keycaps(keys: ["⌥", "1"], size: .small, tone: .sidebar)
                    Keycaps(keys: ["⌘", "↩", "Space"])
                    MiniButton(symbol: "plus", help: "Add page") {}
                    MiniButtonFace(symbol: "plus", hovering: true)
                    MiniButton(symbol: "lock", help: "Unlock aspect ratio", active: true, radius: 6) {}
                    MiniButton(symbol: "plus", help: "Add page", enabled: false) {}
                    MiniButtonFace(symbol: "ellipsis", hovering: true, side: Metric.field, glyphSize: 13)
                }
                titlebar
            }
            .padding(24)
            .background(Palette.canvasBg)
            .environment(\.colorScheme, scheme)
            try writeOffscreenPNG(render(controls, appearance: appearance), to: out.appendingPathComponent("\(mode)-controls.png"))
        }
        if failures > 0 { exit(EXIT_FAILURE) }
        print("PASS Home selection matches the sidebar row in light and dark")
        print("PASS titlebar shadow room, tool tooltip height and keycap sizes in light and dark")
    }

    @MainActor private static func fittingSize<Content: View>(_ view: Content) -> NSSize {
        NSHostingView(rootView: view).fittingSize
    }

    @MainActor private static func render<Content: View>(_ view: Content, appearance: NSAppearance) throws -> NSBitmapImageRep {
        let host = NSHostingView(rootView: view)
        let window = NSWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = appearance
        window.contentView = host
        window.setContentSize(host.fittingSize)
        defer { window.close() }
        return try offscreenBitmap(host)
    }

    private static func pixel(_ bitmap: NSBitmapImageRep, x: Int, y: Int) -> [Int] {
        var rgba = [Int](repeating: 0, count: 4)
        bitmap.getPixel(&rgba, atX: x, y: y)
        return rgba
    }
}
