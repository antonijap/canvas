// Run: node qa/gpu-loss-e2e.ts (starts a scratch server and passes the page's URL).
// WebKit ends its GPU process when it crashes or stops answering, and `navigator.gpu` in the open document never
// gives out an adapter again. Loads the page as the app does, in a window off screen, kills that view's own GPU
// process twice and checks that the page draws again each time, at the page and camera it had.
import AppKit
import WebKit

@main
struct GpuProcessLossOffscreen {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let frame = NSRect(x: -20000, y: -20000, width: 900, height: 600)
        let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        let view = WKWebView(frame: NSRect(origin: .zero, size: frame.size))
        QAWebView.keepAwake(view)
        window.contentView = view
        window.orderBack(nil)
        view.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
        Task { @MainActor in
            await run(view)
            exit(EXIT_SUCCESS)
        }
        app.run()
    }

    @MainActor static func js(_ source: String, _ view: WKWebView) async -> String {
        do { return String(describing: try await view.callAsyncJavaScript(source, contentWorld: .page) ?? "none") }
        catch { return "error: \(error.localizedDescription)" }
    }

    @MainActor static func drawn(_ view: WKWebView, _ step: String) async {
        let start = Date()
        while Date().timeIntervalSince(start) < 15 {
            if await js("return !!window.__canvas?.settled()", view) == "1" {
                print("PASS \(step) (\(String(format: "%.1f", Date().timeIntervalSince(start))) s)")
                return
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        print("FAIL \(step): renderer", await js("return window.__canvas?.renderer + ', ' + window.__canvas?.note", view))
        exit(EXIT_FAILURE)
    }

    @MainActor static func run(_ view: WKWebView) async {
        await drawn(view, "the page draws")
        // A page shown the way an agent shows one, which is not remembered: the reload must not leave it.
        let shown = await js("const h = window.canvasHost, p = h.pages.find((p) => p.id !== h.page); if (!p) return 'no second page'; await h.setPage(p.id); return h.page === p.id", view)
        guard shown == "1" else { print("FAIL could not show another page: \(shown)"); exit(EXIT_FAILURE) }
        await drawn(view, "a page an agent opened draws")
        let camera = "const c = window.canvasHost.cam; return [c.x, c.y, c.z].map((n) => n.toFixed(2)).join(' ') + ' ' + window.canvasHost.page"
        for round in 1...2 {
            let before = await js(camera, view)
            guard let pid = (view.value(forKey: "_gpuProcessIdentifier") as? NSNumber)?.int32Value, pid > 1 else {
                print("FAIL no GPU process to end")
                exit(EXIT_FAILURE)
            }
            kill(pid, SIGKILL)
            // The page hears of it a moment later; do not count the old engine as the new one.
            let start = Date()
            while await js("return window.__canvas?.renderer", view) == "engine", Date().timeIntervalSince(start) < 5 {
                try? await Task.sleep(for: .milliseconds(20))
            }
            await drawn(view, "the page draws again after its GPU process ended, round \(round)")
            let after = await js(camera, view)
            print(before == after ? "PASS the page and camera stay" : "FAIL the page or camera changed: \(before) -> \(after)")
            if before != after { exit(EXIT_FAILURE) }
        }
    }
}
