// The Cloudflare setup sheet's rules, without SwiftUI so Tests/CloudflareSetupLogicTests.swift runs them alone:
//   swiftc -parse-as-library ShellLogic.swift SettingsLogic.swift Keychain.swift CloudflareSetupLogic.swift Tests/CloudflareSetupLogicTests.swift
// Connect Cloudflare (the sign-in the Node server runs, src/cloudflare-auth.ts), the prefilled token page of the
// "Use an API token instead" fallback, the plan lines, the install gate and the progress words. The install itself
// runs in the Node server (src/cloudflare-install.ts).

import Foundation

/// How Connect Cloudflare is going (GET /api/cloud/cloudflare/status?nonce=, `signIn`; cloud/protocol-share.ts CfSignIn).
struct CloudflareSignIn: Equatable {
    enum State: String { case idle, waiting, signedIn = "signed_in", failed, cancelled }
    let state: State
    /// Cloudflare's consent page, to open again; only an https://dash.cloudflare.com/oauth2/auth address is kept.
    let url: URL?
    let problem: String?

    init?(_ j: [String: Any]) {
        guard let raw = j["state"] as? String, raw != "idle", let state = State(rawValue: raw) else { return nil }
        self.state = state
        if let text = j["url"] as? String, let u = URL(string: text), u.scheme == "https", u.host == "dash.cloudflare.com", u.path == "/oauth2/auth" {
            url = u
        } else {
            url = nil
        }
        if state == .failed {
            let words = (j["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            problem = words.isEmpty ? "Cloudflare sign-in did not finish. Click Connect Cloudflare to try again." : words
        } else {
            problem = nil
        }
    }
}

/// The token page of the Cloudflare dashboard with the permissions Canvas needs already ticked ("Use an API token instead").
enum CloudflareToken {
    struct Permission: Equatable { let key: String; let type: String }
    /// The same groups as cloud/protocol-share.ts PERMISSION_KEYS, in the same order (a test compares the two).
    static let permissions: [Permission] = [
        Permission(key: "workers_scripts", type: "edit"),
        Permission(key: "turnstile_sites", type: "edit"),
        Permission(key: "billing", type: "read"),
    ]
    static let tokenName = "Canvas Cloud"

    static func url(_ permissions: [Permission] = permissions) -> String {
        let json = "[" + permissions.map { "{\"key\":\"\($0.key)\",\"type\":\"\($0.type)\"}" }.joined(separator: ",") + "]"
        let safe = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
        let keys = json.addingPercentEncoding(withAllowedCharacters: safe) ?? ""
        let name = tokenName.addingPercentEncoding(withAllowedCharacters: safe) ?? ""
        return "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=\(keys)&name=\(name)"
    }

    /// What the paste field takes: one line, trimmed. Nil when empty or more than a token can be.
    static func clean(_ pasted: String) -> String? {
        let t = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, t.count <= 200, !t.contains(where: { $0.isWhitespace }) else { return nil }
        return t
    }

    /// A fresh name for the pending Keychain item (cf-api:pending:<nonce>): 24 characters from A-Za-z0-9_-.
    static func nonce() -> String {
        let chars = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")
        return String((0..<24).map { _ in chars.randomElement()! })
    }

    static func pendingAccount(nonce: String) -> String? {
        nonce.range(of: "^[A-Za-z0-9_-]{16,64}$", options: .regularExpression) != nil ? "cf-api:pending:\(nonce)" : nil
    }

    /// cf-api:<installId>, once the Cloud exists.
    static func account(installId: String) -> String? {
        installId.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", options: .regularExpression) != nil ? "cf-api:\(installId)" : nil
    }
}

/// One account the token reaches (CfVerifyResult.accounts).
struct CloudflareAccount: Equatable, Identifiable {
    enum Plan: String { case free, paid, unknown }
    let id: String
    let name: String
    let plan: Plan
    let canDeploy: Bool
    let turnstile: Bool
    /// The account's workers.dev name, or nil when it has none yet.
    let subdomain: String?

    init?(_ j: [String: Any]) {
        guard let id = j["id"] as? String, !id.isEmpty else { return nil }
        self.id = id
        name = (j["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Cloudflare account"
        plan = Plan(rawValue: j["plan"] as? String ?? "") ?? .unknown
        canDeploy = j["canDeploy"] as? Bool ?? false
        turnstile = j["turnstile"] as? Bool ?? false
        subdomain = (j["subdomain"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }
}

enum CloudflareSetupLogic {
    /// "This account can't be billed..." for Free, the billing warning for Paid and for a plan Canvas could not read.
    static func planLine(_ plan: CloudflareAccount.Plan) -> String {
        switch plan {
        case .free:
            return "This account can\u{2019}t be billed. If links get too many visits they pause until 00:00 UTC."
        case .paid, .unknown:
            return "This account can be billed. Cloudflare counts every visit to your links, including refused ones, plus Durable Object time, database rows and storage. Canvas sets limits, but only Cloudflare\u{2019}s account-wide spending limit caps the bill, and it does not cover every charge. Free daily quotas reset at 00:00 UTC."
        }
    }
    static let acknowledgement = "I understand"
    static func needsAcknowledgement(_ plan: CloudflareAccount.Plan) -> Bool { plan != .free }

    /// A workers.dev name: lowercase letters, digits and hyphens, 1 to 63 characters, no hyphen at either end.
    static func subdomain(_ typed: String) -> String? {
        let t = typed.trimmingCharacters(in: .whitespaces).lowercased()
        return t.range(of: "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", options: .regularExpression) != nil ? t : nil
    }

    /// Install is on when the token is in, an account that can deploy is picked, a paid plan is acknowledged, and an
    /// account without a workers.dev name has a valid one typed.
    static func canInstall(hasToken: Bool, account: CloudflareAccount?, acknowledged: Bool, subdomainTyped: String, working: Bool) -> Bool {
        guard hasToken, !working, let account, account.canDeploy else { return false }
        if needsAcknowledgement(account.plan) && !acknowledged { return false }
        if account.subdomain == nil && subdomain(subdomainTyped) == nil { return false }
        return true
    }

    /// The body of POST /api/cloud/cloudflare/install (CfInstallRequest). The token is never in it.
    static func installBody(account: CloudflareAccount, acknowledged: Bool, subdomainTyped: String) -> [String: Any] {
        var body: [String: Any] = ["accountId": account.id]
        if account.subdomain == nil, let s = subdomain(subdomainTyped) { body["subdomain"] = s }
        if needsAcknowledgement(account.plan) { body["planAck"] = acknowledged }
        body["turnstile"] = account.turnstile
        return body
    }

    // MARK: Connect Cloudflare

    static let tokenFallbackTitle = "Use an API token instead"
    static let waitingLine = "Cloudflare opened in your browser. Click Allow there, then come back."
    static let signedInLine = "Connected to Cloudflare."

    static func connectTitle(_ state: CloudflareSignIn.State) -> String {
        state == .waiting ? "Waiting for your browser\u{2026}" : "Connect Cloudflare"
    }

    /// One sign-in at a time, and none while an install runs.
    static func canConnect(signIn: CloudflareSignIn.State, working: Bool) -> Bool {
        !working && signIn != .waiting
    }

    /// Why the accounts are not enough, in one line, or nil when they are.
    static func accountsProblem(_ accounts: [CloudflareAccount], signedIn: Bool) -> String? {
        guard signedIn else { return tokenProblem(accounts) }
        if accounts.isEmpty { return "Your Cloudflare sign-in reaches no account. Click Connect Cloudflare and pick an account on Cloudflare's page." }
        if !accounts.contains(where: \.canDeploy) { return "Your Cloudflare sign-in cannot edit Workers in these accounts. Ask an account admin, or connect another account." }
        return nil
    }

    /// Why a token is not enough, in one line, or nil when it is.
    static func tokenProblem(_ accounts: [CloudflareAccount]) -> String? {
        if accounts.isEmpty { return "That token reaches no Cloudflare account. Create it again with the button above." }
        if !accounts.contains(where: \.canDeploy) { return "That token cannot edit Workers. Create it again with the button above." }
        return nil
    }

    // MARK: Progress

    /// The install's steps in order, each with the words shown and the journal step names it covers (src/cloudflare-install.ts
    /// writes "<step>:begin" before a step and "<step>" after it).
    static let stages: [(label: String, words: [String])] = [
        ("Checking your workers.dev address", ["subdomain"]),
        ("Choosing a name", ["name", "keychain"]),
        ("Uploading the Worker", ["upload"]),
        ("Turning it on", ["workersdev"]),
        ("Setting up spam protection", ["turnstile"]),
        ("Waiting for it to start", ["ready"]),
        ("Making you the owner", ["bootstrap", "done"]),
    ]

    /// How far the install got, from the journal's step names: the label of the furthest stage, and 0...1.
    static func progress(journal steps: [String]) -> (label: String, fraction: Double) {
        var furthest = -1
        for step in steps {
            // Whole words only: "name" must not count as "me".
            let words = Set(step.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init))
            if let i = stages.firstIndex(where: { $0.words.contains(where: words.contains) }) { furthest = max(furthest, i) }
        }
        guard furthest >= 0 else { return ("Starting", 0.02) }
        return (stages[furthest].label, Double(furthest + 1) / Double(stages.count + 1))
    }

    /// What the Cloud page and the remove prompt say about taking a Cloud off Cloudflare.
    static func removeText(name: String) -> String {
        "Canvas deletes the Worker and everything stored in it from your Cloudflare account, and every link to \(name) stops working. Files in \(name) are deleted there, so keep a copy first. This cannot be undone."
    }

    /// "Worker 1.4.0" and the update line.
    static func versionLine(version: String?, updateAvailable: Bool) -> String {
        guard let version, !version.isEmpty else { return "Not known yet" }
        return updateAvailable ? "\(version), an update is ready" : version
    }
}
