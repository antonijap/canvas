// Run: bash apps/macos/Tests/run-offscreen.sh DSLabelsOffscreen
import AppKit
import SwiftUI
import WebKit

@main
struct DSLabelsOffscreen {
    @MainActor static func main() async throws {
        let out = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? "../../qa/out/ds-labels")
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let studio = CloudEntry(id: "studio", url: "https://studio.example.com", name: "Studio", kind: .server)
        let archive = CloudEntry(id: "archive", url: "https://archive.example.com", name: "Archive", kind: .server)
        let defaults = UserDefaults.standard
        let saved = defaults.volatileDomain(forName: UserDefaults.argumentDomain)
        var fixture = saved
        fixture[Recents.key] = Recents.encode([])
        fixture[AppSettings.prefix + CloudList.key] = CloudList.encode([studio, archive])
        fixture[ColorRecents.globalKey] = ["#465DEA", "#F2AE63", "#112A26"]
        fixture["canvas.colorPicker.mode"] = "hex"
        defaults.setVolatileDomain(fixture, forName: UserDefaults.argumentDomain)
        defer { defaults.setVolatileDomain(saved, forName: UserDefaults.argumentDomain); NSApp.appearance = nil }

        precondition(URLProtocol.registerClass(CloudFixture.self))
        defer { URLProtocol.unregisterClass(CloudFixture.self) }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let model = CanvasModel(configuration: configuration, base: URL(string: "http://labels.example.test")!)
        let note = WidgetKindInfo(["id": "note", "title": "Note", "symbol": "note.text"])!
        let timer = WidgetKindInfo(["id": "studio-timer", "title": "Studio timer", "symbol": "timer", "local": true])!
        model.widgetKinds = [note, timer]

        let account = CloudAccount.shared
        await account.refresh(model, fresh: true)
        precondition(account.state(studio).status == "signedOut" && account.state(archive).status == "down")
        model.homeShown = true
        HomeStore.shared.section = .cloud(studio.id)

        let accent = LibItem(id: "accent", kind: "variable", key: "accent", title: "Accent", leaf: "Accent",
                             type: "color", values: [TokenValue(theme: "", value: "#465DEA")], count: 1, swatch: nil)
        let tokens = [LibSection(id: "colors", title: "Colors",
                                 entries: [LibEntry(id: "accent", title: "Accent", items: [accent], isGroup: false)])]

        for dark in [false, true] {
            let mode = dark ? "dark" : "light"
            let scheme: ColorScheme = dark ? .dark : .light
            let appearance = NSAppearance(named: dark ? .darkAqua : .aqua)!
            NSApp.appearance = appearance

            func capture<V: View>(_ name: String, @ViewBuilder content: () -> V) throws {
                let view = content().background(Palette.canvasBg).environment(\.colorScheme, scheme)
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
                try writeOffscreenPNG(bitmap, to: out.appendingPathComponent("\(mode)-\(name).png"))
                print("\(mode)-\(name) \(bitmap.pixelsWide)x\(bitmap.pixelsHigh)")
            }

            try capture("widgets") {
                VStack(spacing: 0) { WidgetsPanel(model: model) }
                    .frame(width: Metric.sidebarWidth, height: 360, alignment: .top)
            }
            account.selected = nil
            try capture("settings-cloud") {
                SettingsPane(model: model, tab: .cloud).frame(height: 220)
            }
            account.selected = studio.id
            try capture("settings-cloud-detail") {
                SettingsPane(model: model, tab: .cloud).frame(height: 360)
            }
            try capture("home") {
                ZStack(alignment: .topLeading) {
                    HomeView(model: model, sidebarReserve: Metric.sidebarWidth)
                    LeftColumn(model: model, panelWidth: Metric.sidebarWidth, panelMax: Metric.sidebarMax)
                }
                .frame(width: 825, height: 430)
            }
            try capture("color-picker") {
                ColorPickerPopover(value: "#465DEA", tokens: tokens, context: .init(background: "#FFFFFF"),
                                   onChange: { _ in }, onCommit: { _ in }, onPickToken: { _ in },
                                   listHeight: 470)
            }
        }
    }
}

private final class CloudFixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "labels.example.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let json = url.path == "/api/cloud/status" ? """
            {"clouds":[{"url":"https://studio.example.com","status":"signedOut"},{"url":"https://archive.example.com","status":"down"}]}
            """ : "{}"
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                                              headerFields: ["Content-Type": "application/json"])!,
                            cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
