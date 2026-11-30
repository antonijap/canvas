// Run: bash apps/macos/Tests/run-offscreen.sh CloudAccountRefreshTests
import AppKit
import SwiftUI

@main
struct CloudAccountRefreshTests {
    @MainActor static func main() async throws {
        let base = URL(string: "http://127.0.0.1:5198")!
        let studio = CloudEntry(url: "https://studio.test", name: "Studio", kind: .server)
        let workshop = CloudEntry(url: "https://workshop.test", name: "Workshop", kind: .server)
        var requests: [String?] = []
        var pending: CheckedContinuation<(Data, Int)?, Never>?
        var refreshed = false
        let account = CloudAccount { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems
            precondition(query?.contains(URLQueryItem(name: "fresh", value: "1")) == true)
            let url = query?.first { $0.name == "url" }?.value
            requests.append(url)
            if let url {
                precondition(url == workshop.url, "Only the missing Cloud should be retried")
                if requests.filter({ $0 == url }).count == 1 { return (Data(), 404) }
                return await withCheckedContinuation { pending = $0 }
            }
            return (data(["clouds": [["url": studio.url, "status": "signedOut"]]]), 200)
        }
        let refresh = Task {
            await account.refresh(base: base, clouds: { [studio, workshop] }, fresh: true)
            refreshed = true
        }
        for _ in 0..<100 {
            if pending != nil { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        guard let pending, refreshed, account.state(studio).status == "signedOut",
              !account.state(workshop).known, requests == [nil, workshop.url, workshop.url] else {
            print("FAIL: the aggregate must update Studio and return while Workshop still waits")
            exit(1)
        }
        print("PASS Cloud refresh publishes the aggregate and returns while the missing Cloud retries")
        if let png = CommandLine.arguments.dropFirst().first {
            let rows = NSHostingView(rootView: VStack(spacing: 0) {
                CloudListRow(entry: studio, state: account.state(studio), hosting: false) {}
                Divider()
                CloudListRow(entry: workshop, state: account.state(workshop), hosting: false) {}
            }.frame(width: 360).background(Palette.canvasBg))
            let window = NSWindow(contentViewController: NSViewController())
            window.isReleasedWhenClosed = false
            window.contentView = rows
            window.setContentSize(rows.fittingSize)
            try writeOffscreenPNG(offscreenBitmap(rows), to: URL(fileURLWithPath: png))
            window.close()
        }
        pending.resume(returning: (data(["url": workshop.url, "status": "connected"]), 200))
        await refresh.value
        for _ in 0..<100 {
            if account.state(workshop).known { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        precondition(account.state(workshop).status == "connected")
        precondition(account.state(studio).status == "signedOut" && requests.count == 3)
        print("PASS the successful retry updates only the missing Cloud")
    }

    private static func data(_ json: [String: Any]) -> Data {
        try! JSONSerialization.data(withJSONObject: json)
    }
}
