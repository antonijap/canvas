// Share links, without SwiftUI so Tests/ShareLogicTests.swift runs it alone:
//   swiftc -parse-as-library ShellLogic.swift SettingsLogic.swift ShareLogic.swift Tests/ShareLogicTests.swift
// What the Share popover offers, the shell's side of the native approval (cloud/protocol-share.ts: ApprovalRequest,
// ApprovalAnswer), and the Keychain names of a link's password.

import Foundation
import CryptoKit
import Security

// MARK: Approval

/// The per-launch secret the shell hands the Node server at spawn (first line of its stdin) and sends back with every
/// share.confirm answer, so Node knows the answer came from the app and not from a caller of /api/cmd.
enum ShellSecret {
    /// 32 random bytes as 64 lowercase hex characters.
    static func generate() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            for i in bytes.indices { bytes[i] = UInt8.random(in: 0...255) }
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
    /// What the app holds for this launch.
    static let launch = generate()
}

/// JSON with object keys sorted at every depth, as cloud/protocol-share.ts canonicalJson writes it, so the shell can
/// check the hash Node sent against the parameters it shows.
enum ApprovalCanon {
    static func json(_ value: Any) -> String {
        switch value {
        case is NSNull: return "null"
        case let s as String: return string(s)
        case let a as [Any]: return "[" + a.map { $0 is NSNull ? "null" : json($0) }.joined(separator: ",") + "]"
        case let d as [String: Any]:
            return "{" + d.keys.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }
                .map { string($0) + ":" + json(d[$0]!) }.joined(separator: ",") + "}"
        case let n as NSNumber:
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
            let d = n.doubleValue
            return d == d.rounded() && abs(d) < 1e15 ? String(Int64(d)) : "\(d)"
        default: return "null"
        }
    }

    /// JSON.stringify for a string: quotes, backslashes and control characters escaped, everything else as is.
    static func string(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
            }
        }
        return out + "\""
    }

    /// SHA-256 hex of action + "\n" + canonical params.
    static func hash(action: String, params: [String: Any]) -> String {
        SHA256.hash(data: Data("\(action)\n\(json(params))".utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

/// What the person just asked for in the Share popover. A matching approval request inside 30 seconds is answered
/// yes without a dialog: pressing the button was the consent. One intent answers one request, and it matches only the
/// exact parameters it names (the display-only context fields aside).
struct ShareIntentStore {
    static let lifetime: TimeInterval = 30
    /// Fields Node adds for the dialog's wording; they do not change what is done. The installation (installId) and the
    /// Cloudflare account (accountId) are not among them: an intent matches only the Cloud it was made for.
    static let displayOnly: Set<String> = ["title", "account", "host", "pages", "boardNames"]
    private var intents: [(key: String, at: Date)] = []

    static func key(action: String, params: [String: Any]) -> String {
        ApprovalCanon.json(["action": action, "params": params.filter { !displayOnly.contains($0.key) }])
    }

    mutating func record(action: String, params: [String: Any], now: Date = Date()) {
        intents.removeAll { now.timeIntervalSince($0.at) >= Self.lifetime }
        intents.append((Self.key(action: action, params: params), now))
    }

    /// True once for a recorded intent that matches and is under 30 seconds old.
    mutating func consume(action: String, params: [String: Any], now: Date = Date()) -> Bool {
        intents.removeAll { now.timeIntervalSince($0.at) >= Self.lifetime || $0.at > now }
        let k = Self.key(action: action, params: params)
        guard let i = intents.firstIndex(where: { $0.key == k }) else { return false }
        intents.remove(at: i)
        return true
    }
}

/// The intent parameters for an action on a Cloudflare Cloud, with the same binding fields Node sends
/// (src/cloudflare-install.ts and src/cloud.ts): the installation for update, repair, uninstall, invite and remove,
/// the Cloudflare account for an install.
enum CloudIntent {
    static func of(installId: String, host: String, _ extra: [String: Any] = [:]) -> [String: Any] {
        extra.merging(["installId": installId.lowercased(), "host": host]) { $1 }
    }
    static func install(accountId: String, account: String, plan: String) -> [String: Any] {
        ["accountId": accountId, "account": account, "plan": plan]
    }
}

/// The words of the Allow or Deny dialog, from the action and its parameters.
/// Settings > Cloud "Agents can move and share files without asking". With it on, these approvals pass without the
/// dialog and Canvas shows a notice instead. Removing a Cloud, repairing its owner and anything about people always
/// ask, and so does any action this list does not know.
enum AgentApproval {
    static let allowed: Set<String> = ["install", "update", "publish", "update-link", "access-widen", "set-password", "stop-all", "set-domain"]

    static func allows(action: String, switchOn: Bool) -> Bool { switchOn && allowed.contains(action) }

    static func notice(action: String, params: [String: Any]) -> String {
        let file = (params["title"] as? String).map { " \($0)" } ?? ""
        switch action {
        case "install": return "An agent installed Canvas Cloud on Cloudflare" + ((params["account"] as? String).map { " (\($0))" } ?? "")
        case "update": return "An agent updated the Cloud's Worker"
        case "publish": return "An agent shared\(file) as a link"
        case "update-link": return "An agent updated the link of\(file)"
        case "access-widen": return "An agent widened who can open\(file)"
        case "set-password": return "An agent set the link password of\(file)"
        case "stop-all": return "An agent stopped every share link"
        case "set-domain":
            if let d = params["domain"] as? String { return "An agent set share links to \(d)" }
            return "An agent moved share links back to workers.dev"
        default: return "An agent changed a share link"
        }
    }
}

enum ShareApprovalText {
    static func title(_ action: String) -> String {
        switch action {
        case "install": return "Install Canvas Cloud on Cloudflare?"
        case "update": return "Update the Worker on Cloudflare?"
        case "uninstall": return "Remove Canvas Cloud from Cloudflare?"
        case "repair": return "Repair the owner of this Cloud?"
        case "publish": return "Publish a share link?"
        case "update-link": return "Update the share link?"
        case "access-widen": return "Widen who can open this link?"
        case "set-password": return "Set the link password?"
        case "invite": return "Create an invite?"
        case "remove-member": return "Remove this person?"
        case "stop-all": return "Stop every share link?"
        case "set-domain": return "Use a custom domain for share links?"
        default: return "Allow this?"
        }
    }

    /// One plain line per parameter that is set.
    static func detail(_ params: [String: Any]) -> String {
        var lines: [String] = []
        if let v = params["title"] as? String { lines.append("File: \(v)") }
        if let v = params["account"] as? String { lines.append("Cloudflare account: \(v)") }
        if let v = params["host"] as? String { lines.append("Cloud: \(v)") }
        if let v = params["mode"] as? String {
            lines.append("Who can open it: " + (ShareAccess(rawValue: v)?.title ?? v))
        }
        if let v = params["pages"] as? [String], !v.isEmpty { lines.append((v.count == 1 ? "Page: " : "Pages: ") + v.joined(separator: ", ")) }
        if let v = params["boards"] as? [Any] {
            let names = (params["boardNames"] as? [String] ?? []).filter { !$0.isEmpty }
            lines.append("Boards: \(v.count)" + (names.isEmpty ? "" : " (" + names.prefix(12).joined(separator: ", ") + (names.count > 12 ? ", and more" : "") + ")"))
        }
        if params.keys.contains("expiresDays") {
            lines.append("Expires: " + ((params["expiresDays"] as? Int).map { "in \($0) days" } ?? "never"))
        }
        if let v = params["comments"] as? Bool { lines.append("Guest comments: " + (v ? "on" : "off")) }
        // A share link keeps itself current (src/share-auto.ts): say what this Allow covers from now on.
        if params["boards"] is [Any], params["mode"] is String {
            lines.append("After edits the link updates itself with these boards. Sharing every board of a page also adds new boards on that page.")
        }
        if let v = params["label"] as? String { lines.append("Person: \(v)") }
        if let v = params["role"] as? String { lines.append("Role: \(v)") }
        if let v = params["plan"] as? String { lines.append("Cloudflare plan: \(v)") }
        if params.keys.contains("domain") {
            lines.append("Domain: " + ((params["domain"] as? String) ?? "none, links use workers.dev"))
        }
        return lines.joined(separator: "\n")
    }
}

// MARK: The popover

enum ShareAccess: String, CaseIterable, Equatable {
    case `private`, link, password
    var title: String {
        switch self {
        case .private: return "Private"
        case .link: return "Anyone with the link"
        case .password: return "Link + password"
        }
    }
    var symbol: String {
        switch self {
        case .private: return "lock"
        case .link: return "link"
        case .password: return "key"
        }
    }
}

enum ShareExpiry: Equatable, CaseIterable {
    case week, month, never
    var days: Int? { switch self { case .week: return 7; case .month: return 30; case .never: return nil } }
    var title: String { switch self { case .week: return "7 days"; case .month: return "30 days"; case .never: return "Never" } }
    /// The choice that stands for a link's expiry: none is Never, else the nearer of 7 and 30 days.
    static func from(expiresAt: Date?, now: Date = Date()) -> ShareExpiry {
        guard let expiresAt else { return .never }
        return expiresAt.timeIntervalSince(now) <= 8 * 86_400 ? .week : .month
    }
}

/// A file's share as GET /api/share answers it (AppShareState).
struct ShareState: Equatable {
    var shared = false
    var id = ""
    var mode: ShareAccess = .private
    var url = ""
    var comments = false
    var expiresAt: Date?
    var updatedAt: Date?
    var liveVersion: Int?
    var guestThreads = 0
    /// The link keeps itself current after edits (src/share-auto.ts): on, an update waiting, and why the last one failed.
    var autoOn = false
    var autoPending = false
    var autoError: String?

    init() {}
    init(_ j: [String: Any]) {
        guard j["shared"] as? Bool == true else { return }
        shared = true
        id = j["id"] as? String ?? ""
        mode = ShareAccess(rawValue: j["mode"] as? String ?? "") ?? .link
        url = j["url"] as? String ?? ""
        comments = j["comments"] as? Bool ?? false
        expiresAt = (j["expiresAt"] as? String).flatMap(ShareState.date)
        updatedAt = (j["updatedAt"] as? String).flatMap(ShareState.date)
        liveVersion = j["liveVersion"] as? Int
        guestThreads = j["guestThreads"] as? Int ?? 0
        if let a = j["autoUpdate"] as? [String: Any], a["on"] as? Bool == true {
            autoOn = true
            autoPending = a["pending"] as? Bool ?? false
            autoError = (a["lastError"] as? [String: Any])?["message"] as? String
        }
    }

    static func date(_ s: String) -> Date? {
        let a = ISO8601DateFormatter(); a.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let b = ISO8601DateFormatter(); b.formatOptions = [.withInternetDateTime]
        return a.date(from: s) ?? b.date(from: s)
    }
}

/// What the person has set in the popover and not applied yet.
struct ShareDraft: Equatable {
    var access: ShareAccess = .link
    var password = ""
    var comments = false
    var expiry: ShareExpiry = .never
    /// Boards left out of the link, by board id.
    var excluded: Set<String> = []

    init() {}
    init(from s: ShareState) {
        access = s.shared ? s.mode : .link
        comments = s.comments
        expiry = ShareExpiry.from(expiresAt: s.expiresAt)
    }
}

enum ShareLogic {
    static let disabledTip = "Move this file to a Cloudflare Cloud to share a link"
    static let shareTip = "Share a link"

    /// The body of a publish or an update: the boards chosen always go as the scope, so the server publishes exactly
    /// them (never its default page) and asks approval for exactly them.
    static func publishBody(fileId: String, mode: String, comments: Bool, expiresDays: Any, boards: [String]) -> [String: Any] {
        ["file": fileId, "mode": mode, "comments": comments, "expiresDays": expiresDays, "scope": ["boards": boards]]
    }

    /// The Cloudflare Cloud a file lives in (its package sits in that Cloud's cache), and the file's id there.
    static func target(file: String?, clouds: [CloudEntry]) -> (cloud: CloudEntry, id: String)? {
        guard let file, let path = CloudFilePath(file),
              let cloud = clouds.first(where: { $0.kind == .cloudflare && CloudFilePath.key(for: $0.url) == path.key }) else { return nil }
        return (cloud, path.id.lowercased())
    }

    /// What the popover's buttons can do now.
    struct Buttons: Equatable {
        var create = false
        var copy = false
        var update = false
        var save = false
        var stop = false
    }

    static func hasPassword(_ draft: ShareDraft) -> Bool { !draft.password.trimmingCharacters(in: .whitespaces).isEmpty }

    /// Differences between a live share and the draft that need Save changes.
    static func changed(_ s: ShareState, _ d: ShareDraft) -> Bool {
        guard s.shared else { return false }
        return d.access != s.mode || d.comments != s.comments || d.expiry != ShareExpiry.from(expiresAt: s.expiresAt)
            || (d.access == .password && hasPassword(d))
    }

    static func buttons(_ s: ShareState, _ d: ShareDraft, boards: Int, busy: Bool) -> Buttons {
        guard !busy else { return Buttons() }
        let included = boards - d.excluded.count
        if !s.shared {
            // A password link needs its password before it exists.
            let ok = d.access != .private && included > 0 && (d.access != .password || hasPassword(d))
            return Buttons(create: ok)
        }
        let needsPassword = d.access == .password && s.mode != .password && !hasPassword(d)
        let dirty = changed(s, d)
        return Buttons(copy: !dirty, update: !dirty && included > 0, save: dirty && d.access != .private && !needsPassword, stop: true)
    }

    /// The approval action a change of access needs: more access, or a password, is asked about; less is not.
    static func accessAction(_ s: ShareState, _ d: ShareDraft) -> String? {
        if d.access == .password && hasPassword(d) { return "set-password" }
        let rank: (ShareAccess) -> Int = { $0 == .private ? 0 : $0 == .password ? 1 : 2 }
        if rank(d.access) > rank(s.mode) { return "access-widen" }
        if !s.comments && d.comments { return "access-widen" }
        let was = s.expiresAt == nil ? Int.max : ShareExpiry.from(expiresAt: s.expiresAt).days ?? Int.max
        if (d.expiry.days ?? Int.max) > was { return "access-widen" }
        return nil
    }

    /// "Last updated 3 minutes ago", or nothing before the first version.
    static func updatedLine(_ s: ShareState, now: Date = Date()) -> String? {
        guard s.shared, let at = s.updatedAt else { return nil }
        let seconds = max(0, now.timeIntervalSince(at))
        if seconds < 60 { return "Last updated just now" }
        if seconds < 3600 { let m = Int(seconds / 60); return "Last updated \(m) minute\(m == 1 ? "" : "s") ago" }
        if seconds < 86_400 { let h = Int(seconds / 3600); return "Last updated \(h) hour\(h == 1 ? "" : "s") ago" }
        let d = Int(seconds / 86_400)
        return "Last updated \(d) day\(d == 1 ? "" : "s") ago"
    }

    /// How the link keeps up with the file: a failed update first, so it is never silent.
    static func autoLine(_ s: ShareState) -> (text: String, failed: Bool)? {
        guard s.shared, s.autoOn else { return nil }
        if let e = s.autoError, !e.isEmpty { return ("Could not update the link by itself: \(e)", true) }
        if s.autoPending { return ("Updating the link with your latest changes\u{2026}", false) }
        return ("Updates by itself after each change", false)
    }

    static func guestLine(_ s: ShareState) -> String? {
        guard s.shared, s.comments else { return nil }
        return s.guestThreads == 0 ? "No guest comments yet" : "\(s.guestThreads) guest comment thread\(s.guestThreads == 1 ? "" : "s")"
    }

    /// The same words for every failure code of the share routes (AppShareError).
    static func problem(code: String?, message: String?) -> String {
        switch code {
        case "needs_app": return "Canvas has to approve this. Try again from the Share button."
        case "denied": return "You chose Deny, so nothing was shared."
        case "not_cloudflare": return ShareLogic.disabledTip
        case "changed_outside": return "This Worker was changed outside Canvas."
        default: return (message?.isEmpty == false ? message! : nil) ?? "Could not change the link"
        }
    }
}

/// Where a link's password waits in the Keychain (cloud/protocol-share.ts KEYCHAIN_ITEMS sharePw, sharePwPending).
enum ShareKeychain {
    static let service = "cc.getcanvas.canvas.cloud"
    static func account(shareId: String) -> String? {
        shareId.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil ? "share-pw:\(shareId)" : nil
    }
    static func pendingAccount(fileId: String) -> String? {
        let id = fileId.lowercased()
        return id.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", options: .regularExpression) != nil ? "share-pw:pending:\(id)" : nil
    }
}

/// Cloudflare usage in words for Settings > Cloud (src/cloudflare-usage.ts reads it; this only writes it out).
enum CloudUsageText {
    private static func trim(_ v: Double) -> String {
        let r = (v * 10).rounded() / 10
        return r == r.rounded() ? String(Int(r)) : String(format: "%.1f", r)
    }
    static func amount(_ n: Double, unit: String) -> String {
        if unit == "bytes" { return n >= 1e9 ? "\(trim(n / 1e9)) GB" : "\(trim(n / 1e6)) MB" }
        let s = n >= 1e9 ? "\(trim(n / 1e9))B" : n >= 1e6 ? "\(trim(n / 1e6))M" : n >= 1e3 ? "\(trim(n / 1e3))K" : unit == "count" ? String(Int(n.rounded())) : trim(n)
        return unit == "count" ? s : "\(s) \(unit)"
    }
    static func line(used: Double, limit: Double, unit: String, pct: Int) -> String {
        "\(amount(used, unit: unit)) of \(amount(limit, unit: unit)) (\(pct)%)"
    }
    static func period(kind: String, limitsOf: String) -> String {
        kind == "month" ? "This month (UTC), against Workers \(limitsOf == "paid" ? "Paid" : "Free")'s included amounts"
            : "Today (UTC), against Workers \(limitsOf == "paid" ? "Paid" : "Free")'s daily limits"
    }
    /// The warning level a percentage reached: 0, 80 or 95.
    static func level(_ pct: Int) -> Int { pct >= 95 ? 95 : pct >= 80 ? 80 : 0 }
}
