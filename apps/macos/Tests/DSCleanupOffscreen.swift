// Run: bash apps/macos/Tests/run-offscreen.sh DSCleanupOffscreen
import AppKit
import SwiftUI
import WebKit

@main
struct DSCleanupOffscreen {
    @MainActor static func main() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let out = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? "../../qa/out/ds-cleanup")
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

        let studio = CloudEntry(id: "studio", url: "https://studio.example.test", name: "Studio", kind: .server)
        let review = CloudEntry(id: "review", url: "canvas-cloud://11111111-1111-4111-8111-111111111111", name: "Review", kind: .joined)
        let alpha = RGBA(hex: "#465DEA80")!
        let defaults = UserDefaults.standard
        let saved = defaults.volatileDomain(forName: UserDefaults.argumentDomain)
        var fixture = saved
        fixture[Recents.key] = Recents.encode([])
        fixture[AppSettings.prefix + CloudList.key] = CloudList.encode([studio, review])
        fixture[AppSettings.prefix + "commentName"] = "Anna"
        fixture[SidebarSection.defaultsKey] = SidebarSection.layers.rawValue
        fixture["canvas.sidebar.pagesCollapsed"] = false
        fixture["canvas.colorPicker.mode"] = "hex"
        fixture[ColorRecents.globalKey] = ["#465DEA80", "#F2AE63", "#112A26"]
        defaults.setVolatileDomain(fixture, forName: UserDefaults.argumentDomain)
        defer { defaults.setVolatileDomain(saved, forName: UserDefaults.argumentDomain) }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let model = CanvasModel(configuration: configuration, base: URL(string: "http://127.0.0.1:1")!)
        model.homeShown = false
        model.revision = "fixture"
        model.pages = [PageInfo(id: "draft", name: "Draft", count: 2), PageInfo(id: "review", name: "Review", count: 0)]
        model.activePage = "draft"
        model.boards = [Board(id: "cover", name: "Cover", width: 1200, height: 800),
                        Board(id: "details", name: "Details", width: 1200, height: 800)]
        model.selectedBoard = "cover"

        for dark in [false, true] {
            let mode = dark ? "dark" : "light"
            let appearance = NSAppearance(named: dark ? .darkAqua : .aqua)!
            NSApp.appearance = appearance

            func capture<V: View>(_ name: String, @ViewBuilder content: () -> V) throws {
                let view = content().background(Palette.canvasBg).environment(\.colorScheme, dark ? .dark : .light)
                let host = NSHostingView(rootView: view)
                let window = NSWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.appearance = appearance
                window.contentView = host
                window.setContentSize(host.fittingSize)
                defer { window.close() }
                host.layoutSubtreeIfNeeded()
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
                let bitmap = try offscreenBitmap(host)
                precondition(!window.isVisible)
                try writeOffscreenPNG(bitmap, to: out.appendingPathComponent("\(mode)-\(name).png"))
                print("\(mode)-\(name) \(bitmap.pixelsWide)x\(bitmap.pixelsHigh)")
            }

            try capture("settings-cloud") {
                SettingsPane(model: model, tab: .cloud).frame(height: 180)
            }
            try capture("color-picker") {
                VStack(alignment: .leading, spacing: 6) {
                    ListRow(title: "Accent at 50%", chip: alpha.color)
                    ColorPickerPopover(value: alpha.hex, context: .init(background: "#FFFFFF"),
                                       onChange: { _ in }, onCommit: { _ in }, onPickToken: { _ in },
                                       listHeight: 420)
                        .background(Palette.popover, in: RoundedRectangle(cornerRadius: Metric.radius))
                }
                .padding(12)
            }
            try capture("sidebar") {
                LeftColumn(model: model, panelWidth: Metric.sidebarWidth, panelMax: Metric.sidebarMax)
                    .frame(width: Metric.sidebarWidth, height: 280)
            }
        }
    }
}
