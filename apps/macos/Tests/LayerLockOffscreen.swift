// Run: bash apps/macos/Tests/run-offscreen.sh LayerLockOffscreen
import AppKit
import SwiftUI
import WebKit

private final class LayerFixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "layer-lock.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let board: [String: Any] = ["i": "board", "k": "frame", "ct": true, "c": [
            ["i": "second", "k": "rect", "l": true],
            ["i": "first", "k": "rect", "l": true]
        ]]
        let body: [String: Any] = request.url?.path == "/api/layers" ? [
            "boards": [["id": "board", "key": "fixture", "tree": board]]
        ] : [:]
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@main
struct LayerLockOffscreen {
    @MainActor static func main() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        URLProtocol.registerClass(LayerFixture.self)
        defer { URLProtocol.unregisterClass(LayerFixture.self) }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let model = CanvasModel(configuration: configuration, base: URL(string: "http://layer-lock.test")!)
        model.revision = "fixture"
        model.currentFile = "fixture.canvas"
        model.boards = [Board(id: "board", name: "Board", width: 100, height: 100)]
        let store = LayersStore.of(model)
        store.documentChanged()
        store.toggle(store.rows[0])
        for _ in 0..<30 where store.rows.count < 3 { try await Task.sleep(for: .milliseconds(50)) }
        guard store.rows.count == 3 else { fail("missing layer fixture") }

        let width: CGFloat = 240
        let host = NSHostingView(rootView: VStack(spacing: 0) {
            LayersRows(model: model, store: store)
        }.frame(width: width))
        let window = NSWindow(contentRect: NSRect(x: -30000, y: -30000, width: width, height: SidebarStyle.row * 3),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.close() }
        window.orderFrontRegardless()
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(100))

        let x = width - 6 - 22 - 11
        let y = SidebarStyle.row * 1.5
        func send(_ type: NSEvent.EventType, to p: NSPoint, clicks: Int = 1) async throws {
            let event = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [],
                                          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                          context: nil, eventNumber: 0, clickCount: clicks, pressure: type == .leftMouseUp ? 0 : 1)!
            window.sendEvent(event)
            try await Task.sleep(for: .milliseconds(70))
        }

        let padlock = NSPoint(x: x, y: y)
        try await send(.leftMouseDown, to: padlock)
        try await send(.leftMouseUp, to: padlock)
        guard !store.rows[1].locked else { fail("click should unlock the row without a mouse move") }
        guard store.rows[2].locked else { fail("click should leave the next row locked") }
        try await send(.leftMouseDown, to: padlock, clicks: 2)
        try await send(.leftMouseUp, to: padlock, clicks: 2)
        guard store.renaming == nil else { fail("two presses on the padlock should never rename the layer") }
        guard store.rows[1].locked else { fail("a second press should lock the same row again") }

        let end = NSPoint(x: x, y: y - SidebarStyle.row)
        try await send(.leftMouseDown, to: padlock)
        try await send(.leftMouseDragged, to: end)
        try await send(.leftMouseUp, to: end)
        guard store.rows.dropFirst().allSatisfy({ !$0.locked }) else { fail("drag should unlock both rows") }
        let name = NSPoint(x: width / 2, y: y)
        for count in 1...2 {
            try await send(.leftMouseDown, to: name, clicks: count)
            try await send(.leftMouseUp, to: name, clicks: count)
        }
        guard store.renaming == "first" else { fail("a double-click on the row body should still rename it") }
        print("PASS offscreen padlock click and drag")
    }

    private static func fail(_ message: String) -> Never {
        print("FAIL \(message)")
        exit(1)
    }
}
