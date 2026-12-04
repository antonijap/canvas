// Run: bash apps/macos/Tests/run-offscreen.sh CloudFilesEdgeOffscreen
// A Cloud's files page, laid out as Home lays it out (the page's gutter around it): the cards' shadows show past their
// left and right edges and are not cut at the scroll view's sides. Writes qa/out/cloud-files-edges.png to look at.
import AppKit
import SwiftUI

private final class Fixture: URLProtocol {
    static let cloud = "https://cloud.example.com"

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "cloud-files-edges.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        let reply: [String: Any]
        if path.hasSuffix("/api/cloud/status") {
            reply = ["url": Self.cloud, "name": "Studio"]
        } else if path.hasSuffix("/api/cloud/files") {
            reply = ["role": "viewer", "key": "edges", "files": [
                ["id": "f1", "name": "Plans", "updated_at": "2026-12-01T10:00:00Z"],
                ["id": "f2", "name": "Review", "updated_at": "2026-12-02T10:00:00Z"],
            ]]
        } else {
            reply = [:]
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: reply))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@main
struct CloudFilesEdgeOffscreen {
    @MainActor static func main() async throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let out = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("../../qa/out").standardizedFileURL
        let state = out.appendingPathComponent("cloud-files-edges-state")
        try? FileManager.default.removeItem(at: state)
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
        setenv("CANVAS_STATE_DIR", state.path, 1)
        defer { try? FileManager.default.removeItem(at: state) }
        URLProtocol.registerClass(Fixture.self)
        defer { URLProtocol.unregisterClass(Fixture.self) }

        let model = CanvasModel(configuration: .init(), base: URL(string: "http://cloud-files-edges.test")!)
        let entry = CloudEntry(url: Fixture.cloud, name: "Studio", kind: .cloudflare)
        let width = 640.0, height = 420.0, gutter = Double(HomeMetric.gutter)
        // As Home.swift places the page: the gutter on both sides, on the window's colour.
        let page = CloudFilesView(model: model, entry: entry)
            .padding(.horizontal, HomeMetric.gutter).padding(.top, 20).padding(.bottom, HomeMetric.gutter)
            .frame(width: width, height: height)
            .background(Color.white)
        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: width, height: height), styleMask: [.borderless], backing: .buffered, defer: false)
        let host = NSHostingView(rootView: page)
        host.frame = NSRect(x: 0, y: 0, width: width, height: height)
        window.contentView = host

        var bitmap = try offscreenBitmap(host)
        func color(_ x: Double, _ y: Double) -> NSColor? {
            let sx = Double(bitmap.pixelsWide) / width, sy = Double(bitmap.pixelsHigh) / height
            return bitmap.colorAt(x: Int(x * sx), y: Int(y * sy))?.usingColorSpace(.sRGB)
        }
        // The first card's picture starts at the gutter; wait until the files list has drawn it.
        func cardTop() -> Double? {
            for y in stride(from: 40.0, to: height - 40, by: 1) {
                if let c = color(gutter + 40, y), c.brightnessComponent < 0.97 { return y }
            }
            return nil
        }
        var top: Double?
        for _ in 0..<100 {
            try await Task.sleep(for: .milliseconds(50))
            bitmap = try offscreenBitmap(host)
            if let t = cardTop() { top = t; break }
        }
        try writeOffscreenPNG(bitmap, to: out.appendingPathComponent("cloud-files-edges.png"))
        guard let top else { fail("the Cloud's files should show") }

        // Just outside the first card's left edge, halfway down its picture: the shadow, not the page's flat white.
        let y = top + 60
        guard let side = color(gutter - 3, y), let far = color(4, y) else { fail("no pixels") }
        guard far.brightnessComponent > 0.995 else { fail("the page edge should be plain white, got \(far)") }
        guard side.brightnessComponent < far.brightnessComponent - 0.004 else {
            fail("the card's shadow is cut at its left edge: \(side.brightnessComponent) next to the card, \(far.brightnessComponent) at the page edge")
        }
        print("PASS cloud files: card shadows show past the left edge (\(side.brightnessComponent) vs \(far.brightnessComponent))")
    }

    static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data("FAIL \(message)\n".utf8))
        exit(1)
    }
}
