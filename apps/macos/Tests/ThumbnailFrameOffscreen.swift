// Run: bash apps/macos/Tests/run-offscreen.sh ThumbnailFrameOffscreen
// The file's thumbnail board, end to end in the app without a server or a window: the page names a board, the app
// asks the export for that board into the card's PNG (once per revision), Home's card shows that picture, and the
// inspector's and menu's choice posts the mark. Writes qa/out/thumbnail-frame-card.png to look at.
import AppKit
import SwiftUI
import WebKit

private final class Fixture: URLProtocol {
    nonisolated(unsafe) static var exports: [[String: Any]] = []
    nonisolated(unsafe) static var marks: [[String: Any]] = []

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

    override func startLoading() {
        let b = body()
        var reply: [String: Any] = [:]
        switch request.url?.path {
        case "/api/export":
            Fixture.exports.append(b)
            // The board's picture: a 960 x 600 PNG, solid orange, the way the export writes it.
            let scale = b["scale"] as? Double ?? 1
            let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(480 * scale), pixelsHigh: Int(300 * scale), bitsPerSample: 8,
                                       samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
            NSColor(srgbRed: 1, green: 0.5, blue: 0, alpha: 1).setFill()
            NSRect(x: 0, y: 0, width: rep.pixelsWide, height: rep.pixelsHigh).fill()
            NSGraphicsContext.restoreGraphicsState()
            try? rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: b["path"] as! String))
            reply = ["files": [["path": b["path"] as! String]]]
        case "/api/thumbnail-frame":
            Fixture.marks.append(b)
            reply = ["ok": true, "id": b["id"] ?? NSNull()]
        default: break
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
        let file = "/Users/you/Studio.canvas"
        model.currentFile = file
        model.revision = "r1"
        model.homeShown = true

        // The file loads with no thumbnail, then a board is marked (here, or on another Mac through a Cloud).
        model.applyThumbnailBoard(NSNull())
        let before = HomeStore.shared.thumbVersion
        model.applyThumbnailBoard(["id": "T", "width": 480, "height": 300])
        guard model.isThumbnailBoard("T"), !model.isThumbnailBoard("U") else { fail("the page's mark should be the model's") }
        for _ in 0..<40 where HomeStore.shared.thumbVersion == before { try await Task.sleep(for: .milliseconds(50)) }
        guard Fixture.exports.count == 1, let e = Fixture.exports.first else { fail("marking a board should draw it once, got \(Fixture.exports.count)") }
        guard e["ids"] as? [String] == ["T"], e["format"] as? String == "png", e["scale"] as? Double == 2,
              e["path"] as? String == Thumbnails.url(state: state.path, path: file).path else { fail("export body \(e)") }
        guard HomeStore.shared.thumbVersion > before else { fail("the card should read its picture again") }
        guard let picture = HomeStore.shared.thumbnail(file), Int(picture.representations.first?.pixelsWide ?? 0) == 960 else { fail("the card should hold the 960 px board picture") }

        // The snapshot moment with nothing changed draws nothing new; an edit draws again.
        _ = model.renderThumbnailBoard(file: file)
        guard Fixture.exports.count == 1 else { fail("same revision: no new export, got \(Fixture.exports.count)") }
        model.revision = "r2"
        _ = model.renderThumbnailBoard(file: file)
        for _ in 0..<40 where Fixture.exports.count < 2 { try await Task.sleep(for: .milliseconds(50)) }
        guard Fixture.exports.count == 2 else { fail("an edited board should draw again") }
        guard !model.renderThumbnailBoard(file: "/Users/you/Other.canvas") else { fail("another file has no thumbnail board here") }

        // Home's card shows the board's picture.
        let card = FileCard(title: "Studio", thumbnail: picture, open: {}) { Text("Today") }.frame(width: 260).padding(20)
        let host = NSHostingView(rootView: card.background(Color.white))
        host.frame = NSRect(x: 0, y: 0, width: 300, height: 260)
        let bitmap = try offscreenBitmap(host)
        try writeOffscreenPNG(bitmap, to: out.appendingPathComponent("thumbnail-frame-card.png"))
        let mid = bitmap.colorAt(x: bitmap.pixelsWide / 2, y: Int(Double(bitmap.pixelsHigh) * 0.35))?.usingColorSpace(.sRGB)
        guard let mid, mid.redComponent > 0.9, abs(mid.greenComponent - 0.5) < 0.1, mid.blueComponent < 0.1 else { fail("the card should show the board's picture, got \(String(describing: mid))") }

        // The menu and the inspector post the mark; clearing posts null.
        model.setThumbnailFrame("U")
        model.setThumbnailFrame(nil)
        for _ in 0..<40 where Fixture.marks.count < 2 { try await Task.sleep(for: .milliseconds(50)) }
        guard Fixture.marks.count == 2, Fixture.marks[0]["id"] as? String == "U", Fixture.marks[0]["file"] as? String == file,
              Fixture.marks[1]["id"] is NSNull else { fail("mark requests \(Fixture.marks)") }
        model.addThumbnailBoard()
        for _ in 0..<40 where Fixture.marks.count < 3 { try await Task.sleep(for: .milliseconds(50)) }
        guard Fixture.marks.count == 3, Fixture.marks[2]["add"] as? Bool == true else { fail("add request \(Fixture.marks.last ?? [:])") }

        // Cleared: the next snapshot is the canvas again (no export for this file).
        model.applyThumbnailBoard(NSNull())
        guard !model.renderThumbnailBoard(file: file) else { fail("cleared: the snapshot takes over") }
        print("PASS offscreen thumbnail frame: export once per revision, card shows the board, mark requests")
    }

    private static func fail(_ message: String) -> Never {
        print("FAIL \(message)")
        exit(1)
    }
}
