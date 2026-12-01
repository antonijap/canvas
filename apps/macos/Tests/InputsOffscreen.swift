// bash apps/macos/Tests/run-offscreen.sh InputsOffscreen
import AppKit
import SwiftUI
import WebKit

@main
struct InputsOffscreen {
    @MainActor static func main() async throws {
        let out = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? "../../qa/out/ds-inputs")
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

        let cloud = CloudEntry(id: "studio", url: "http://localhost:9000", name: "Studio",
                               devEmail: "anna@studio.test", kind: .server)
        let defaults = UserDefaults.standard
        let saved = defaults.volatileDomain(forName: UserDefaults.argumentDomain)
        var fixture = saved
        fixture[AppSettings.prefix + "commentName"] = "Anna"
        fixture[AppSettings.prefix + CloudList.key] = CloudList.encode([cloud])
        fixture[Recents.key] = Recents.encode([])
        fixture["canvas.openFiles"] = [String]()
        fixture["canvas.theme"] = "system"
        fixture[SidebarSection.defaultsKey] = SidebarSection.layers.rawValue
        defaults.setVolatileDomain(fixture, forName: UserDefaults.argumentDomain)
        defer { defaults.setVolatileDomain(saved, forName: UserDefaults.argumentDomain) }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let model = CanvasModel(configuration: configuration, base: URL(string: "http://127.0.0.1:5199")!)
        precondition(model.prefs.commentName == "Anna")
        precondition(model.prefs.clouds == [cloud])

        let headerSearch = NSHostingView(rootView: SearchField(prompt: "Search files", text: .constant(""), size: .header))
        let headerButton = NSHostingView(rootView: FieldButton(title: "New file", symbol: "plus") {})
        precondition(headerSearch.fittingSize.height == 28 && headerSearch.fittingSize.height == headerButton.fittingSize.height)

        let selection = Selection(id: "title", node: [
            "type": "text", "name": "Studio title", "content": "Studio", "x": 40, "y": 32, "width": 220, "height": 42,
            "fontFamily": "Helvetica Neue", "fontSize": 32, "fontWeight": 500, "letterSpacing": 0.4,
            "fill": "#5967A8", "rotation": 0, "flipX": true
        ], parentId: nil, isPath: false, ids: ["title"])

        for scheme in [ColorScheme.light, .dark] {
            let mode = scheme == .light ? "light" : "dark"
            let appearance = NSAppearance(named: scheme == .light ? .aqua : .darkAqua)!
            NSApp.appearance = appearance

            let inspector = ScrollView {
                InspectorBody(model: model, fonts: model.fonts, s: selection)
                    .environment(\.fieldFill, Palette.sidebarField)
            }
            .scrollIndicators(.never)
            .frame(width: Metric.propsWidth, height: 760)
            .sidebarSurface(canvasEdge: .leading)
            try render(inspector, named: "\(mode)-inspector", scheme: scheme, appearance: appearance, out: out)

            let settings = SettingsPane(model: model, tab: .general)
                .fixedSize(horizontal: false, vertical: true)
            try render(settings, named: "\(mode)-settings", scheme: scheme, appearance: appearance, out: out)

            model.homeShown = true
            let home = ZStack(alignment: .topLeading) {
                HomeView(model: model, sidebarReserve: Metric.sidebarWidth)
                LeftColumn(model: model, panelWidth: Metric.sidebarWidth, panelMax: Metric.sidebarMax)
            }
            .frame(width: 720, height: 360)
            try render(home, named: "\(mode)-home", scheme: scheme, appearance: appearance, out: out)

            let cloudPage = CloudPage(model: model, entry: cloud)
                .frame(width: SettingsPane.width)
            try render(cloudPage, named: "\(mode)-cloud", scheme: scheme, appearance: appearance, out: out)
        }
        print("PASS 8 offscreen input screenshots")
        try await checkDraftOnSwitch()
    }

    private struct DraftFixture: View {
        let entry: String
        let write: (String, String) -> Void

        var body: some View {
            TextInputField(placeholder: "Name", value: entry == "first" ? "Studio" : "Anna", flushWhenHidden: true) {
                write(entry, $0)
            }
            .id(entry)
            .padding(16).frame(width: 200)
        }
    }

    @MainActor private static func checkDraftOnSwitch() async throws {
        var writes: [[String]] = []
        let record: (String, String) -> Void = { writes.append([$0, $1]) }
        let host = NSHostingView(rootView: DraftFixture(entry: "first", write: record))
        let window = NSWindow(contentViewController: NSViewController())
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.setContentSize(host.fittingSize)
        defer { window.close() }

        func findEditor(in view: NSView) -> NSTextField? {
            view as? NSTextField ?? view.subviews.lazy.compactMap(findEditor).first
        }

        _ = try offscreenBitmap(host)
        try await Task.sleep(for: .milliseconds(50))
        guard let field = findEditor(in: host), window.makeFirstResponder(field),
              let editor = field.currentEditor() as? NSTextView else {
            preconditionFailure("The offscreen text field needs a field editor")
        }
        editor.selectAll(nil)
        editor.insertText("Studio draft", replacementRange: editor.selectedRange())
        precondition(editor.string == "Studio draft")
        try await Task.sleep(for: .milliseconds(50))
        precondition(writes.isEmpty, "Typing leaves the saved text in place")

        host.rootView = DraftFixture(entry: "second", write: record)
        _ = try offscreenBitmap(host)
        try await Task.sleep(for: .milliseconds(50))
        precondition(writes == [["first", "Studio draft"]], "Switching entries saves once to the original entry")
        print("PASS offscreen text draft saves to its original entry")
    }

    @MainActor private static func render<Content: View>(_ view: Content, named name: String, scheme: ColorScheme,
                                                       appearance: NSAppearance, out: URL) throws {
        let host = NSHostingView(rootView: view.background(Palette.canvasBg).environment(\.colorScheme, scheme))
        let window = NSWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = appearance
        window.contentView = host
        window.setContentSize(host.fittingSize)
        defer { window.close() }
        let bitmap = try offscreenBitmap(host)
        precondition(bitmap.pixelsWide > 0 && bitmap.pixelsHigh > 0)
        try writeOffscreenPNG(bitmap, to: out.appendingPathComponent(name + ".png"))
    }
}
