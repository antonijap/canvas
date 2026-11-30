import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("Cloud refresh catches up to the shell list and keeps the newest account status", { skip: process.platform !== "darwin" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-cloud-refresh-"));
  try {
    const source = fs.readFileSync("apps/macos/CloudSettings.swift", "utf8");
    const methods = source.slice(source.indexOf("    private var nextRefresh"), source.indexOf("    // MARK: Adding")).replaceAll("URLSession.shared", "testSession");
    const state = source.slice(source.indexOf("struct CloudState:"), source.indexOf("/// What GET /api/cloud/host"));
    fs.writeFileSync(path.join(dir, "Refresh.swift"), `
import Foundation
${state}
final class Transport: URLProtocol, @unchecked Sendable {
    static var listed = false
    static var probes = 0
    static let lock = NSLock()
    static var holdNextStatus = false
    static var stale: Transport?
    static var hasStale: Bool { lock.withLock { stale != nil } }
    static func releaseStale() {
        let reply = lock.withLock { let reply = stale; stale = nil; return reply }
        reply?.reply(#"{"clouds":[{"url":"http://127.0.0.1:1234","status":"signedOut"}]}"#)
    }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let probe = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems?.contains { $0.name == "url" } == true
        let (listed, held) = Self.lock.withLock {
            if probe { Self.probes += 1; Self.listed = Self.probes > 1 }
            if !probe && Self.holdNextStatus {
                Self.holdNextStatus = false
                Self.stale = self
                return (Self.listed, true)
            }
            return (Self.listed, false)
        }
        if held { return }
        let account = #"{"url":"http://127.0.0.1:1234","status":"connected","email":"anna@studio.test","role":"owner"}"#
        let body = probe ? account : (listed ? #"{"clouds":["# + account + "]}" : #"{"clouds":[]}"#)
        reply(body, status: probe && !listed ? 404 : 200)
    }
    private func reply(_ body: String, status: Int = 200) {
        client!.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: Data(body.utf8)); client!.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
let testSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Transport.self]
    return URLSession(configuration: config)
}()
struct Prefs { var clouds = [CloudEntry(url: "http://127.0.0.1:1234", kind: .server)] }
final class CanvasModel { let base = URL(string: "http://127.0.0.1:9999")!; var prefs = Prefs() }
@MainActor final class Account {
    var states: [String: CloudState] = [:]
${methods}
}
@main struct Check {
    @MainActor static func main() async {
        let account = Account()
        let model = CanvasModel()
        let url = model.prefs.clouds[0].url
        await account.refresh(model, fresh: true)
        for _ in 0..<100 where account.states[url]?.status != "connected" { try? await Task.sleep(nanoseconds: 10_000_000) }
        guard account.states[url]?.status == "connected" else { print("FAIL: first Home refresh missed the new Cloud"); exit(1) }
        print("ok: new Cloud status read after the list arrived")

        Transport.lock.withLock { Transport.holdNextStatus = true }
        let older = Task { await account.refresh(model) }
        for _ in 0..<100 where !Transport.hasStale { try? await Task.sleep(nanoseconds: 10_000_000) }
        guard Transport.hasStale else { print("FAIL: missing delayed status request"); exit(1) }
        await account.refresh(model, fresh: true)
        Transport.releaseStale()
        await older.value
        let status = account.states[url]
        let label = CloudStatusText.account(email: status?.email, role: status?.role)
        guard status?.status == "connected", label == "Signed in as anna@studio.test, owner" else {
            print("FAIL: a delayed signed-out poll replaced the verified account"); exit(1)
        }
        print("ok: a delayed poll keeps Signed in as anna@studio.test, owner")
    }
}
`);
    const binary = path.join(dir, "refresh");
    execFileSync("swiftc", ["-module-cache-path", "/tmp/canvas-swift-modules", "-parse-as-library", "apps/macos/ShellLogic.swift", "apps/macos/SettingsLogic.swift", path.join(dir, "Refresh.swift"), "-o", binary], { stdio: "pipe" });
    const output = execFileSync(binary, { encoding: "utf8" });
    assert.match(output, /ok: new Cloud status/);
    assert.match(output, /ok: a delayed poll keeps Signed in as anna@studio.test, owner/);
    process.stdout.write(output);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
