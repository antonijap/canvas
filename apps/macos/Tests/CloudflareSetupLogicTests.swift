// Tests for CloudflareSetupLogic.swift (the token page, plan lines, install gate, progress) and the Keychain value
// format (Keychain.swift NodeKeychainValue).
// Run from apps/macos:
//   swiftc -parse-as-library ShellLogic.swift SettingsLogic.swift Keychain.swift CloudflareSetupLogic.swift Tests/CloudflareSetupLogicTests.swift -o /tmp/cf-setup-tests && /tmp/cf-setup-tests

import Foundation

@main
struct CloudflareSetupLogicTests {
    static var failures = 0
    static var checks = 0

    static func check(_ ok: Bool, _ what: @autoclosure () -> String, line: Int = #line) {
        checks += 1
        if !ok { failures += 1; print("FAIL line \(line): \(what())") }
    }

    static func main() {
        tokenPage(); plans(); gate(); progress(); keychain(); texts(); signIn()
        print(failures == 0 ? "ok: \(checks) checks" : "\(failures) of \(checks) checks failed")
        exit(failures == 0 ? 0 : 1)
    }

    static func account(plan: String = "free", deploy: Bool = true, subdomain: String? = "studio") -> CloudflareAccount {
        var j: [String: Any] = ["id": "a1", "name": "Studio", "plan": plan, "canDeploy": deploy, "turnstile": false]
        if let subdomain { j["subdomain"] = subdomain }
        return CloudflareAccount(j)!
    }

    static func tokenPage() {
        // Pinned: the page the button opens. The encoded JSON is what encodeURIComponent gives for PERMISSION_KEYS.
        let expected = "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22turnstile_sites%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22billing%22%2C%22type%22%3A%22read%22%7D%5D&name=Canvas%20Cloud"
        check(CloudflareToken.url() == expected, "the prefilled token page: \(CloudflareToken.url())")
        check(URL(string: CloudflareToken.url())?.host == "dash.cloudflare.com", "it is a Cloudflare dashboard address")
        // The groups agree with the contract the Node installer checks against (cloud/protocol-share.ts PERMISSION_KEYS).
        if let text = try? String(contentsOfFile: "../../cloud/protocol-share.ts", encoding: .utf8),
           let start = text.range(of: "export const PERMISSION_KEYS"), let end = text.range(of: "];", range: start.upperBound..<text.endIndex) {
            let block = String(text[start.upperBound..<end.lowerBound])
            let found = block.components(separatedBy: "key: \"").dropFirst().map { part -> CloudflareToken.Permission in
                let key = String(part.prefix(while: { $0 != "\"" }))
                let type = part.components(separatedBy: "type: \"").dropFirst().first.map { String($0.prefix(while: { $0 != "\"" })) } ?? ""
                return CloudflareToken.Permission(key: key, type: type)
            }
            check(found == CloudflareToken.permissions, "the token groups match PERMISSION_KEYS: \(found)")
        } else {
            check(false, "cloud/protocol-share.ts not found: run from apps/macos")
        }
        check(CloudflareToken.clean("  abc123_TOKEN-x \n") == "abc123_TOKEN-x", "a pasted token is trimmed")
        check(CloudflareToken.clean("") == nil && CloudflareToken.clean("two words") == nil && CloudflareToken.clean(String(repeating: "a", count: 300)) == nil, "empty, spaced or long text is not a token")
        let n = CloudflareToken.nonce()
        check(CloudflareToken.pendingAccount(nonce: n) == "cf-api:pending:\(n)" && n != CloudflareToken.nonce(), "each pending item has its own name")
        check(CloudflareToken.pendingAccount(nonce: "short") == nil && CloudflareToken.pendingAccount(nonce: "bad nonce bad nonce bad") == nil, "a bad nonce has no account")
        check(CloudflareToken.account(installId: "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b") == "cf-api:3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b", "the token's home once installed")
        check(CloudflareToken.account(installId: "pending") == nil, "only an install id")
    }

    static func plans() {
        check(CloudflareSetupLogic.planLine(.free) == "This account can\u{2019}t be billed. If links get too many visits they pause until 00:00 UTC.", "the Free line")
        check(CloudflareSetupLogic.planLine(.paid) == CloudflareSetupLogic.planLine(.unknown), "an unknown plan reads as paid")
        check(CloudflareSetupLogic.planLine(.paid).contains("spending limit") && CloudflareSetupLogic.planLine(.paid).contains("00:00 UTC"), "the paid warning names the spending limit and the reset")
        check(!CloudflareSetupLogic.needsAcknowledgement(.free) && CloudflareSetupLogic.needsAcknowledgement(.paid) && CloudflareSetupLogic.needsAcknowledgement(.unknown), "paid and unknown need I understand")
        for p in [CloudflareAccount.Plan.free, .paid] {
            let t = CloudflareSetupLogic.planLine(p)
            check(!t.contains("\u{2014}") && !t.contains("\u{00B7}"), "no em dash or middot")
        }
    }

    static func gate() {
        let L = CloudflareSetupLogic.self
        check(L.canInstall(hasToken: true, account: account(), acknowledged: false, subdomainTyped: "", working: false), "free account with a subdomain: Install is on")
        check(!L.canInstall(hasToken: false, account: account(), acknowledged: false, subdomainTyped: "", working: false), "no token: off")
        check(!L.canInstall(hasToken: true, account: nil, acknowledged: false, subdomainTyped: "", working: false), "no account: off")
        check(!L.canInstall(hasToken: true, account: account(deploy: false), acknowledged: true, subdomainTyped: "", working: false), "an account that cannot deploy: off")
        check(!L.canInstall(hasToken: true, account: account(plan: "paid"), acknowledged: false, subdomainTyped: "", working: false), "paid, not acknowledged: off")
        check(L.canInstall(hasToken: true, account: account(plan: "paid"), acknowledged: true, subdomainTyped: "", working: false), "paid, acknowledged: on")
        check(!L.canInstall(hasToken: true, account: account(plan: "unknown"), acknowledged: false, subdomainTyped: "", working: false), "unknown plan, not acknowledged: off")
        check(!L.canInstall(hasToken: true, account: account(subdomain: nil), acknowledged: false, subdomainTyped: "", working: false), "no workers.dev name and none typed: off")
        check(!L.canInstall(hasToken: true, account: account(subdomain: nil), acknowledged: false, subdomainTyped: "-bad-", working: false), "a bad name: off")
        check(L.canInstall(hasToken: true, account: account(subdomain: nil), acknowledged: false, subdomainTyped: " My-Studio ", working: false), "a good name: on")
        check(!L.canInstall(hasToken: true, account: account(), acknowledged: false, subdomainTyped: "", working: true), "while installing: off")
        check(L.subdomain("My-Studio") == "my-studio" && L.subdomain("a") == "a" && L.subdomain("") == nil && L.subdomain("a b") == nil && L.subdomain("-a") == nil && L.subdomain("a.b") == nil, "workers.dev names")
        check(L.subdomain(String(repeating: "a", count: 64)) == nil && L.subdomain(String(repeating: "a", count: 63)) != nil, "at most 63 characters")
        let body = L.installBody(account: account(plan: "paid", subdomain: nil), acknowledged: true, subdomainTyped: "Studio")
        check(body["accountId"] as? String == "a1" && body["subdomain"] as? String == "studio" && body["planAck"] as? Bool == true, "the install body")
        check(body.keys.allSatisfy { !$0.lowercased().contains("token") }, "the token is never in the body")
        let free = L.installBody(account: account(), acknowledged: false, subdomainTyped: "ignored")
        check(free["subdomain"] == nil && free["planAck"] == nil, "a free account with a name sends neither")
        check(L.tokenProblem([]) != nil && L.tokenProblem([account(deploy: false)]) != nil && L.tokenProblem([account()]) == nil, "what a token cannot do is said")
        check(L.accountsProblem([], signedIn: true)?.contains("Connect Cloudflare") == true && L.accountsProblem([account()], signedIn: true) == nil, "what a sign-in cannot reach says to connect again")
        check(L.accountsProblem([account(deploy: false)], signedIn: true)?.contains("token") == false, "a sign-in is not called a token")
        check(CloudflareAccount(["name": "x"]) == nil, "an account needs an id")
    }

    static func progress() {
        let L = CloudflareSetupLogic.self
        check(L.progress(journal: []).label == "Starting" && L.progress(journal: []).fraction < 0.1, "nothing yet")
        check(L.progress(journal: ["subdomain:begin"]).label == "Checking your workers.dev address", "first step")
        check(L.progress(journal: ["name:begin"]).label == "Choosing a name", "name is not read as me")
        let up = L.progress(journal: ["subdomain", "name", "upload"])
        check(up.label == "Uploading the Worker", "the furthest step shows")
        check(L.progress(journal: ["upload", "subdomain"]).label == "Uploading the Worker", "an earlier step after a later one does not move it back")
        check(L.progress(journal: ["ready:begin"]).fraction > up.fraction, "later steps are further along")
        check(L.progress(journal: ["subdomain", "name", "keychain", "upload", "workersdev", "ready", "bootstrap:begin"]).label == "Making you the owner", "the real journal's steps")
        check(L.progress(journal: ["subdomain", "name", "keychain", "upload", "workersdev", "ready", "bootstrap", "done"]).fraction < 1, "never full before it is done")
        check(L.progress(journal: ["keychain"]).label == "Choosing a name" && L.progress(journal: ["workersdev"]).label == "Turning it on", "keychain and workersdev steps")
    }

    static func keychain() {
        // The same text Node's encodeKeychainValue gives (cloud/protocol-share.ts).
        check(NodeKeychainValue.encode(["token": "tok/en+\u{00E9}"]) == "eyJ0b2tlbiI6InRvay9lbivDqSJ9", "token vector from Node")
        check(NodeKeychainValue.encode(["password": "p\u{00E4}ssw\u{00F6}rd \"x\" \u{1F600}"]) == "eyJwYXNzd29yZCI6InDDpHNzd8O2cmQgXCJ4XCIg8J+YgCJ9", "password vector from Node")
        check(NodeKeychainValue.decode("eyJ0b2tlbiI6InRvay9lbivDqSJ9")?["token"] == "tok/en+\u{00E9}", "Node's text reads back")
        check(NodeKeychainValue.decode("not base64!") == nil && NodeKeychainValue.decode("") == nil, "other text is not an item")
        let round = ["token": "a\nb \u{4E2D}\u{6587} \\ \""]
        check(NodeKeychainValue.decode(NodeKeychainValue.encode(round) ?? "") == round, "round trip")
        check(!(NodeKeychainValue.encode(["token": "secret value"]) ?? "").contains("secret"), "the stored text is not the plain token")
        // A sign-in Node wrote (src/cloudflare-auth.ts): every value is text, so the shell can move it to cf-api:<install id>.
        let oauth = NodeKeychainValue.decode("eyJraW5kIjoib2F1dGgiLCJ0b2tlbiI6Im9hdXRoQWNjZXNzLnRva2VudG9rZW4iLCJyZWZyZXNoIjoib2F1dGhSZWZyZXNoLnRva2VudG9rZW4iLCJleHBpcmVzIjoiMjAyNi0xMi0wNFQxMDowMDowMC4wMDBaIn0=")
        check(oauth?["kind"] == "oauth" && oauth?["expires"] == "2026-12-04T10:00:00.000Z" && oauth?.count == 4, "a Node-written sign-in reads back whole: \(String(describing: oauth))")
    }

    static func texts() {
        check(CloudflareSetupLogic.removeText(name: "Studio").contains("deletes the Worker"), "removal says what is deleted")
        check(CloudflareSetupLogic.versionLine(version: nil, updateAvailable: false) == "Not known yet", "no version yet")
        check(CloudflareSetupLogic.versionLine(version: "1.2.0", updateAvailable: true).contains("update"), "an update is said")
    }

    static func signIn() {
        let waiting = CloudflareSignIn(["state": "waiting", "url": "https://dash.cloudflare.com/oauth2/auth?client_id=x"])
        check(waiting?.state == .waiting && waiting?.url?.host == "dash.cloudflare.com", "waiting for the browser, with the page")
        check(CloudflareSignIn(["state": "waiting", "url": "https://evil.example/oauth2/auth"])?.url == nil, "only Cloudflare's consent page is kept to open again")
        check(CloudflareSignIn(["state": "waiting", "url": "http://dash.cloudflare.com/oauth2/auth"])?.url == nil, "https only")
        check(CloudflareSignIn(["state": "signed_in"])?.state == .signedIn, "signed in")
        let failed = CloudflareSignIn(["state": "failed", "code": "denied", "message": "You did not allow Canvas on Cloudflare."])
        check(failed?.state == .failed && failed?.problem == "You did not allow Canvas on Cloudflare.", "a failure keeps the server's words")
        check(CloudflareSignIn(["state": "failed"])?.problem?.contains("Connect Cloudflare") == true, "a failure without words still says what to do")
        check(CloudflareSignIn(["state": "cancelled"])?.state == .cancelled && CloudflareSignIn(["state": "cancelled"])?.problem == nil, "a cancel is quiet")
        check(CloudflareSignIn(["state": "nope"]) == nil && CloudflareSignIn([:]) == nil, "anything else is not a state")
        let L = CloudflareSetupLogic.self
        check(L.connectTitle(.idle) == "Connect Cloudflare" && L.connectTitle(.waiting) == "Waiting for your browser\u{2026}", "the button's words")
        check(L.waitingLine.contains("Allow"), "the waiting line says what to click")
        check(L.canConnect(signIn: .idle, working: false) && !L.canConnect(signIn: .waiting, working: false) && !L.canConnect(signIn: .idle, working: true), "one sign-in at a time, not while installing")
        check(L.canConnect(signIn: .failed, working: false) && L.canConnect(signIn: .cancelled, working: false), "try again after a failure or a cancel")
        for t in [L.waitingLine, L.signedInLine, L.connectTitle(.idle), L.tokenFallbackTitle] {
            check(!t.contains("\u{2014}") && !t.contains("\u{00B7}"), "no em dash or middot: \(t)")
        }
    }
}
