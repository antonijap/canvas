// Run: bash apps/macos/Tests/run-offscreen.sh ThumbnailFrameOffscreen
// A file's card picture, end to end in the app without a server or a window: the app asks the server to draw the card
// (the page's boards fitted, or the thumbnail board) instead of photographing the window, once per revision; the cards
// on Home and on a Cloud page show it whole; the menu and inspector post the mark. Writes
// qa/out/thumbnail-frame-cards.png to look at.
import AppKit
import SwiftUI
import WebKit

private final class Fixture: URLProtocol {
    nonisolated(unsafe) static var renders: [[String: Any]] = []
    nonisolated(unsafe) static var marks: [[String: Any]] = []
    nonisolated(unsafe) static var marked: String?

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "thumbnail-frame.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private func body() -> [String: Any] {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var buf = [UInt8](repeating: 0, count: 65536)
            while stream.hasBytesAvailable { let n = stream.read(&buf, maxLength: buf.count); if n <= 0 { break }; data.append(buf, count: n) }
        }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    /// What the server draws: the thumbnail board (solid orange), or three boards fitted on the canvas colour, the
    /// outer two close to the picture's left and right edges, as src/thumbnail-overview.ts lays them out.
    static func picture(to path: String) {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 960, pixelsHigh: 600, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        if marked != nil {
            NSColor(srgbRed: 1, green: 0.5, blue: 0, alpha: 1).setFill(); NSRect(x: 0, y: 0, width: 960, height: 600).fill()
        } else {
            NSColor(srgbRed: 0.965, green: 0.965, blue: 0.965, alpha: 1).setFill(); NSRect(x: 0, y: 0, width: 960, height: 600).fill()
            NSColor(srgbRed: 0.9, green: 0.28, blue: 0.3, alpha: 1).setFill(); NSRect(x: 44, y: 245, width: 54, height: 110).fill()
            NSColor(srgbRed: 0.19, green: 0.64, blue: 0.42, alpha: 1).setFill(); NSRect(x: 453, y: 245, width: 54, height: 110).fill()
            NSColor(srgbRed: 0.03, green: 0.4, blue: 0.92, alpha: 1).setFill(); NSRect(x: 862, y: 245, width: 54, height: 110).fill()
        }
        NSGraphicsContext.restoreGraphicsState()
        try? rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
    }

    override func startLoading() {
        let b = body()
        var reply: [String: Any] = ["ok": true]
        if request.url?.path == "/api/thumbnail-frame" {
            if let path = b["render"] as? String {
                Fixture.renders.append(b)
                Fixture.picture(to: path)
                reply = ["ok": true, "kind": Fixture.marked == nil ? "page" : "board", "width": 960, "height": 600]
            } else {
                Fixture.marks.append(b)
                reply = ["ok": true, "id": b["id"] ?? NSNull()]
            }
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: reply))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@main
struct ThumbnailFrameOffscreen {
    @MainActor static func main() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let out = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("../../qa/out").standardizedFileURL
        let state = out.appendingPathComponent("thumbnail-frame-state")
        try? FileManager.default.removeItem(at: state)
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
        setenv("CANVAS_STATE_DIR", state.path, 1)
        defer { try? FileManager.default.removeItem(at: state) }
        URLProtocol.registerClass(Fixture.self)
        defer { URLProtocol.unregisterClass(Fixture.self) }

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let model = CanvasModel(configuration: configuration, base: URL(string: "http://thumbnail-frame.test")!)
        // A real package on disk (saveThumbnail draws only for a file that exists): one on this Mac, one a Cloud's copy.
        let local = state.appendingPathComponent("Studio.canvas").path
        let cloud = CloudFilePath.cached(home: state.path, key: "cloudkey", id: "file1")
        for p in [local, cloud] { try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true) }

        func open(_ file: String) {
            model.currentFile = file
            model.revision = "r1"
            model.activePage = "p1"
            model.applyThumbnailBoard(NSNull())
        }
        func waitRenders(_ n: Int) async throws {
            for _ in 0..<60 where Fixture.renders.count < n { try await Task.sleep(for: .milliseconds(50)) }
        }

        // No thumbnail board: the tab hiding draws the page's boards fitted, through the server, not the window.
        for (i, file) in [local, cloud].enumerated() {
            open(file)
            var done = false
            model.saveThumbnail(of: model.webView, file: file) { done = true }
            try await waitRenders(i + 1)
            for _ in 0..<20 where !done { try await Task.sleep(for: .milliseconds(50)) }
            guard Fixture.renders.count == i + 1, done else { fail("hiding \(file) should draw its card once, got \(Fixture.renders.count)") }
            let r = Fixture.renders[i]
            guard r["file"] as? String == file, r["page"] as? String == "p1",
                  r["render"] as? String == Thumbnails.url(state: state.path, path: file).path else { fail("render body \(r)") }
        }
        // The same revision again: nothing new. Another page or an edit: drawn again.
        model.saveThumbnail(of: model.webView, file: cloud)
        try await Task.sleep(for: .milliseconds(150))
        guard Fixture.renders.count == 2 else { fail("same page and revision: no new render, got \(Fixture.renders.count)") }
        model.activePage = "p2"
        model.saveThumbnail(of: model.webView, file: cloud)
        try await waitRenders(3)
        guard Fixture.renders.count == 3, Fixture.renders[2]["page"] as? String == "p2" else { fail("another page should draw again") }

        // Home (on this Mac) and a Cloud page read the same pictures: every board whole, none cut at the edges.
        let store = HomeStore.shared
        guard let localPicture = store.thumbnail(local), let cloudPicture = store.thumbnail(cloud) else { fail("both cards should have a picture") }
        let cards = HStack(alignment: .top, spacing: 24) {
            FileCard(title: "Studio", thumbnail: localPicture, open: {}) { Text("On this Mac") }.frame(width: 240)
            FileCard(title: "Shared", thumbnail: cloudPicture, open: {}) { Text("Cloud") }.frame(width: 240)
        }.padding(20).background(Color.white)
        let host = NSHostingView(rootView: cards)
        host.frame = NSRect(x: 0, y: 0, width: 544, height: 240)
        let bitmap = try offscreenBitmap(host)
        try writeOffscreenPNG(bitmap, to: out.appendingPathComponent("thumbnail-frame-cards.png"))
        let sx = Double(bitmap.pixelsWide) / 544, sy = Double(bitmap.pixelsHigh) / 240
        func color(_ x: Double, _ y: Double) -> NSColor? { bitmap.colorAt(x: Int(x * sx), y: Int(y * sy))?.usingColorSpace(.sRGB) }
        // Card pictures are 240 x 150 at (20, 20) and (284, 20); the outer boards sit 4.6% to 10% in from each side.
        for left in [20.0, 284.0] {
            let y = 20 + 150 * 0.5
            guard let red = color(left + 240 * 0.075, y), red.redComponent > 0.8, red.greenComponent < 0.45 else { fail("the left board should show whole on the card at \(left)") }
            guard let blue = color(left + 240 * 0.925, y), blue.blueComponent > 0.8, blue.redComponent < 0.2 else { fail("the right board should show whole on the card at \(left)") }
        }

        // A thumbnail board marked: drawn again at once, and that picture replaces the page's.
        Fixture.marked = "T"
        model.applyThumbnailBoard(["id": "T", "width": 480, "height": 300])
        try await waitRenders(4)
        guard Fixture.renders.count == 4, model.isThumbnailBoard("T") else { fail("marking a board should draw the card again") }
        guard let board = store.thumbnail(cloud), let c = (board.representations.first as? NSBitmapImageRep)?.colorAt(x: 480, y: 300)?.usingColorSpace(.sRGB),
              c.redComponent > 0.9, abs(c.greenComponent - 0.5) < 0.1 else { fail("the card should show the thumbnail board") }

        // The menu and the inspector post the mark; clearing posts null and draws the page's boards again.
        model.setThumbnailFrame("U")
        model.setThumbnailFrame(nil)
        model.addThumbnailBoard()
        for _ in 0..<60 where Fixture.marks.count < 3 { try await Task.sleep(for: .milliseconds(50)) }
        guard Fixture.marks.count == 3, Fixture.marks[0]["id"] as? String == "U", Fixture.marks[0]["file"] as? String == cloud,
              Fixture.marks[1]["id"] is NSNull, Fixture.marks[2]["add"] as? Bool == true else { fail("mark requests \(Fixture.marks)") }
        Fixture.marked = nil
        model.applyThumbnailBoard(NSNull())
        try await waitRenders(5)
        guard Fixture.renders.count == 5 else { fail("clearing the mark should draw the page's boards again") }
        print("PASS offscreen card picture: page boards fitted on Home and a Cloud page, thumbnail board, once per revision, mark requests")
    }

    private static func fail(_ message: String) -> Never {
        print("FAIL \(message)")
        exit(1)
    }
}
