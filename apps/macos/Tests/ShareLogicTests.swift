// Tests for ShareLogic.swift: the shell secret, the approval hash and intents, and what the Share popover offers.
// Run from apps/macos:
//   swiftc -parse-as-library ShellLogic.swift SettingsLogic.swift ShareLogic.swift Tests/ShareLogicTests.swift -o /tmp/share-tests && /tmp/share-tests

import Foundation

@main
struct ShareLogicTests {
    static var failures = 0
    static var checks = 0

    static func check(_ ok: Bool, _ what: @autoclosure () -> String, line: Int = #line) {
        checks += 1
        if !ok { failures += 1; print("FAIL line \(line): \(what())") }
    }

    static func main() {
        secret(); canon(); intents(); cloudIntents(); publishBody(); target(); buttons(); texts(); keychain(); agentSwitch(); usageText()
        print(failures == 0 ? "ok: \(checks) checks" : "\(failures) of \(checks) checks failed")
        exit(failures == 0 ? 0 : 1)
    }

    static let file = "3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b"

    static func secret() {
        let a = ShellSecret.generate(), b = ShellSecret.generate()
        check(a.count == 64 && a.allSatisfy { $0.isHexDigit && !$0.isUppercase }, "32 bytes as 64 lowercase hex characters")
        check(a != b, "every secret is new")
        check(ShellSecret.launch == ShellSecret.launch, "one secret for the launch")
    }

    static func canon() {
        // Vectors from cloud/protocol-share.ts canonicalJson and approvalHash.
        let p: [String: Any] = ["file": file, "title": "Caf\u{00E9} \"Q3\" \\ plan\n\u{01} \u{65E5}\u{672C}", "mode": "password",
                                "boards": ["b2", "b1"], "expiresDays": NSNull(), "comments": true]
        check(ApprovalCanon.json(p) == "{\"boards\":[\"b2\",\"b1\"],\"comments\":true,\"expiresDays\":null,\"file\":\"\(file)\",\"mode\":\"password\",\"title\":\"Caf\u{00E9} \\\"Q3\\\" \\\\ plan\\n\\u0001 \u{65E5}\u{672C}\"}", "canonical text: \(ApprovalCanon.json(p))")
        check(ApprovalCanon.hash(action: "publish", params: p) == "5ceda35d8c54fa1320bda7df19abdc0c1fe0fc08d92bb0375cd918375ae1e9f2", "hash with escapes and unicode")
        let q: [String: Any] = ["file": file, "mode": "link", "boards": ["b1"], "expiresDays": 7, "comments": false]
        check(ApprovalCanon.hash(action: "publish", params: q) == "b4191cb60a2921be809fa75f895de367d2bcd548b3d12ff6c632578dd3c993be", "hash with numbers and booleans")
        let parsed = try! JSONSerialization.jsonObject(with: Data("{\"file\":\"\(file)\",\"mode\":\"link\",\"boards\":[\"b1\"],\"expiresDays\":7,\"comments\":false}".utf8)) as! [String: Any]
        check(ApprovalCanon.hash(action: "publish", params: parsed) == "b4191cb60a2921be809fa75f895de367d2bcd548b3d12ff6c632578dd3c993be", "parsed JSON gives the same hash (booleans stay booleans)")
        check(ApprovalCanon.hash(action: "update-link", params: q) != ApprovalCanon.hash(action: "publish", params: q), "the action is part of the hash")
    }

    static func intents() {
        var s = ShareIntentStore()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        let params: [String: Any] = ["file": file, "mode": "link", "boards": ["b1"], "expiresDays": 7, "comments": false]
        s.record(action: "publish", params: params, now: t0)
        check(s.consume(action: "publish", params: params, now: t0.addingTimeInterval(5)), "the same request inside 30 s is approved")
        check(!s.consume(action: "publish", params: params, now: t0.addingTimeInterval(6)), "an intent answers once")
        s.record(action: "publish", params: params, now: t0)
        check(!s.consume(action: "publish", params: params, now: t0.addingTimeInterval(30)), "30 s is too old")
        s.record(action: "publish", params: params, now: t0)
        check(!s.consume(action: "update-link", params: params, now: t0.addingTimeInterval(1)), "another action needs the dialog")
        var wider = params; wider["mode"] = "password"
        check(!s.consume(action: "publish", params: wider, now: t0.addingTimeInterval(1)), "other parameters need the dialog")
        var boards = params; boards["boards"] = ["b1", "b2"]
        check(!s.consume(action: "publish", params: boards, now: t0.addingTimeInterval(1)), "more boards need the dialog")
        var comments = params; comments["comments"] = true
        check(!s.consume(action: "publish", params: comments, now: t0.addingTimeInterval(1)), "guest comments turned on need the dialog")
        var extra = params; extra["personId"] = "p1"
        check(!s.consume(action: "publish", params: extra, now: t0.addingTimeInterval(1)), "an extra parameter needs the dialog")
        var titled = params; titled["title"] = "Plan"; titled["account"] = "Studio"; titled["host"] = "studio.workers.dev"
        check(s.consume(action: "publish", params: titled, now: t0.addingTimeInterval(2)), "words Node adds for the dialog do not matter")
        check(!s.consume(action: "publish", params: params, now: t0.addingTimeInterval(1_000_000)), "an empty store approves nothing")
        s.record(action: "publish", params: params, now: t0.addingTimeInterval(100))
        check(!s.consume(action: "publish", params: params, now: t0), "an intent from the future is not trusted")
    }

    static func cloudIntents() {
        var s = ShareIntentStore()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        let a = "6f1c1b6e-2f0a-4b53-9d0e-7c1a2b3c4d5e", b = "7a2d2c7f-3a1b-4c64-8e1f-8d2b3c4d5e6f"
        s.record(action: "uninstall", params: CloudIntent.of(installId: a, host: "canvas-cloud://\(a)"), now: t0)
        // What Node sends for an uninstall (src/cloudflare-install.ts): account and host for the words, the installation bound.
        check(!s.consume(action: "uninstall", params: ["account": "Studio", "host": "other.workers.dev", "installId": b], now: t0.addingTimeInterval(1)),
              "an uninstall intent for one Cloud does not approve another's")
        check(s.consume(action: "uninstall", params: ["account": "Studio", "host": "canvas-cloud-abc234.studio.workers.dev", "installId": a], now: t0.addingTimeInterval(1)),
              "it approves its own")
        s.record(action: "install", params: CloudIntent.install(accountId: "0123456789abcdef0123456789abcdef", account: "Studio", plan: "free"), now: t0)
        check(!s.consume(action: "install", params: ["account": "Studio", "accountId": "fedcba9876543210fedcba9876543210", "plan": "free"], now: t0.addingTimeInterval(1)),
              "an install intent for one account does not approve another of the same name")
        check(s.consume(action: "install", params: ["account": "Studio", "accountId": "0123456789abcdef0123456789abcdef", "plan": "free"], now: t0.addingTimeInterval(1)),
              "it approves its own account")
    }

    static func publishBody() {
        let body = ShareLogic.publishBody(fileId: file, mode: "link", comments: true, expiresDays: NSNull(), boards: ["b1", "b2"])
        check((body["scope"] as? [String: Any])?["boards"] as? [String] == ["b1", "b2"], "the boards chosen are always sent, all of them too")
        var s = ShareIntentStore()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        let params: [String: Any] = ["file": file, "mode": "link", "boards": ["b1"], "expiresDays": 7, "comments": false]
        s.record(action: "publish", params: params, now: t0)
        var shown = params; shown["title"] = "Plan"; shown["pages"] = ["Flows"]; shown["boardNames"] = ["Home"]
        check(s.consume(action: "publish", params: shown, now: t0.addingTimeInterval(1)), "the page and board names Node adds for the dialog do not change the match")
        let d = ShareApprovalText.detail(shown)
        check(d.contains("File: Plan") && d.contains("Page: Flows") && d.contains("Boards: 1 (Home)"), "the dialog names the file, the page and the boards: \(d)")
    }

    static func target() {
        let cf = CloudEntry(id: "c1", url: "canvas-cloud://\(file)", kind: .cloudflare)
        let joined = CloudEntry(id: "c2", url: "canvas-cloud://9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", kind: .joined)
        let key = CloudFilePath.key(for: cf.url)
        let id = "7d1c2b3a-0000-4000-8000-00000000000a"
        let inCloud = "/Users/you/Library/Application Support/Canvas/cloud-files/\(key)/\(id).canvas"
        check(ShareLogic.target(file: inCloud, clouds: [cf])?.cloud.id == "c1" && ShareLogic.target(file: inCloud, clouds: [cf])?.id == id, "a file in a Cloudflare Cloud can be shared")
        check(ShareLogic.target(file: inCloud, clouds: [joined]) == nil, "a Mac Cloud's file cannot")
        let other = "/Users/you/Library/Application Support/Canvas/cloud-files/\(CloudFilePath.key(for: joined.url))/\(id).canvas"
        check(ShareLogic.target(file: other, clouds: [cf, joined]) == nil, "a file in another Cloud cannot")
        check(ShareLogic.target(file: "/Users/you/Documents/plan.canvas", clouds: [cf]) == nil, "a local file cannot")
        check(ShareLogic.target(file: nil, clouds: [cf]) == nil, "no file, no share")
        check(ShareLogic.disabledTip == "Move this file to a Cloudflare Cloud to share a link", "the tooltip")
    }

    static func shared(_ mode: String = "link", comments: Bool = false, expiresAt: String? = nil) -> ShareState {
        var j: [String: Any] = ["shared": true, "id": "AAAAAAAAAAAAAAAAAAAAAA", "mode": mode, "url": "https://x.y.workers.dev/s/AAAAAAAAAAAAAAAAAAAAAA",
                                "comments": comments, "guestThreads": 2, "liveVersion": 1, "updatedAt": "2026-12-03T10:00:00.000Z"]
        if let expiresAt { j["expiresAt"] = expiresAt }
        return ShareState(j)
    }

    static func buttons() {
        let none = ShareState()
        check(!none.shared && ShareState(["shared": false]).shared == false, "not shared")
        var d = ShareDraft()
        check(ShareLogic.buttons(none, d, boards: 3, busy: false) == .init(create: true), "a link can be created")
        d.access = .password
        check(!ShareLogic.buttons(none, d, boards: 3, busy: false).create, "a password link needs a password first")
        d.password = "  "
        check(!ShareLogic.buttons(none, d, boards: 3, busy: false).create, "spaces are no password")
        d.password = "open sesame"
        check(ShareLogic.buttons(none, d, boards: 3, busy: false).create, "with a password it can")
        d.access = .private
        check(!ShareLogic.buttons(none, d, boards: 3, busy: false).create, "private creates nothing")
        d = ShareDraft(); d.excluded = ["a", "b", "c"]
        check(!ShareLogic.buttons(none, d, boards: 3, busy: false).create, "no boards, no link")
        check(ShareLogic.buttons(none, ShareDraft(), boards: 3, busy: true) == .init(), "nothing while busy")

        let live = shared()
        let same = ShareDraft(from: live)
        check(ShareLogic.buttons(live, same, boards: 3, busy: false) == .init(copy: true, update: true, save: false, stop: true), "a live link: copy, update, stop")
        var changed = same; changed.comments = true
        check(ShareLogic.buttons(live, changed, boards: 3, busy: false) == .init(copy: false, update: false, save: true, stop: true), "a change offers Save changes")
        var pw = same; pw.access = .password
        check(!ShareLogic.buttons(live, pw, boards: 3, busy: false).save, "moving to a password needs one")
        pw.password = "x1"
        check(ShareLogic.buttons(live, pw, boards: 3, busy: false).save, "with a password it saves")
        let protected = shared("password")
        var newPw = ShareDraft(from: protected); newPw.password = "new"
        check(ShareLogic.buttons(protected, newPw, boards: 3, busy: false).save, "a new password on a password link saves")
        check(ShareLogic.buttons(protected, ShareDraft(from: protected), boards: 3, busy: false).save == false, "the old password stays when none is typed")

        check(ShareLogic.accessAction(live, same) == nil, "nothing changed, nothing to approve")
        var pwd = same; pwd.access = .password; pwd.password = "x"
        check(ShareLogic.accessAction(live, pwd) == "set-password", "a password is approved")
        var narrower = ShareDraft(from: live); narrower.access = .password
        check(ShareLogic.accessAction(shared("link"), narrower) == nil, "narrowing access without a new password needs no dialog")
        var wide = ShareDraft(from: protected); wide.access = .link
        check(ShareLogic.accessAction(protected, wide) == "access-widen", "a password link opened to everyone is widening")
        var cm = same; cm.comments = true
        check(ShareLogic.accessAction(live, cm) == "access-widen", "turning guest comments on is widening")
        var forever = ShareDraft(from: shared(expiresAt: "2099-01-01T00:00:00Z")); forever.expiry = .never
        check(ShareLogic.accessAction(shared(expiresAt: "2099-01-01T00:00:00Z"), forever) == "access-widen", "a longer life is widening")
        check(ShareExpiry.from(expiresAt: nil) == .never && ShareExpiry.from(expiresAt: Date().addingTimeInterval(6 * 86_400)) == .week && ShareExpiry.from(expiresAt: Date().addingTimeInterval(29 * 86_400)) == .month, "expiry choices from a date")
        check(ShareExpiry.allCases.map(\.title) == ["7 days", "30 days", "Never"] && ShareAccess.allCases.map(\.title) == ["Private", "Anyone with the link", "Link + password"], "the rows")
    }

    static func texts() {
        let s = shared(comments: true)
        let at = ShareState.date("2026-12-03T10:00:00.000Z")!
        check(ShareLogic.updatedLine(s, now: at.addingTimeInterval(30)) == "Last updated just now", "just now")
        check(ShareLogic.updatedLine(s, now: at.addingTimeInterval(180)) == "Last updated 3 minutes ago", "minutes")
        check(ShareLogic.updatedLine(s, now: at.addingTimeInterval(3600)) == "Last updated 1 hour ago", "an hour")
        check(ShareLogic.updatedLine(s, now: at.addingTimeInterval(3 * 86_400)) == "Last updated 3 days ago", "days")
        check(ShareLogic.updatedLine(ShareState(), now: at) == nil, "nothing before sharing")
        check(ShareLogic.autoLine(s) == nil, "no line for a link this Mac does not keep current")
        var on = s; on.autoOn = true
        check(ShareLogic.autoLine(on)?.text == "Updates by itself after each change" && ShareLogic.autoLine(on)?.failed == false, "keeps itself current")
        var waiting = on; waiting.autoPending = true
        check(ShareLogic.autoLine(waiting)?.text.hasPrefix("Updating the link") == true, "an update is on its way")
        var failed = waiting; failed.autoError = "The page this link shows is gone or has no boards."
        check(ShareLogic.autoLine(failed)?.failed == true && ShareLogic.autoLine(failed)?.text.contains("page this link shows is gone") == true, "a failed update is shown, not silent")
        let parsed = ShareState(["shared": true, "id": "x", "autoUpdate": ["on": true, "pending": false, "lastError": ["code": "quota", "message": "Too big"]]])
        check(parsed.autoOn && !parsed.autoPending && parsed.autoError == "Too big", "autoUpdate from GET /api/share")
        check(ShareLogic.guestLine(s) == "2 guest comment threads" && ShareLogic.guestLine(shared(comments: false)) == nil, "guest comment count only when comments are on")
        check(ShareLogic.problem(code: "denied", message: nil).contains("Deny") && ShareLogic.problem(code: "quota", message: "Too many") == "Too many" && ShareLogic.problem(code: nil, message: nil) == "Could not change the link", "problems in plain words")
        check(ShareApprovalText.title("publish") == "Publish a share link?", "dialog title")
        let d = ShareApprovalText.detail(["title": "Plan", "mode": "password", "boards": ["a", "b"], "expiresDays": NSNull(), "comments": true])
        check(d.contains("File: Plan") && d.contains("Link + password") && d.contains("Boards: 2") && d.contains("Expires: never") && d.contains("Guest comments: on") && d.contains("updates itself"), "dialog detail: \(d)")
        let all = ["install", "update", "uninstall", "repair", "publish", "update-link", "access-widen", "set-password", "invite", "remove-member", "stop-all"].map(ShareApprovalText.title)
        check(Set(all).count == all.count && all.allSatisfy { !$0.contains("\u{2014}") }, "every action has its own plain title")
    }

    static func keychain() {
        check(ShareKeychain.account(shareId: "AAAAAAAAAAAAAAAAAAAAAA") == "share-pw:AAAAAAAAAAAAAAAAAAAAAA" && ShareKeychain.account(shareId: "short") == nil, "link password item")
        check(ShareKeychain.pendingAccount(fileId: file.uppercased()) == "share-pw:pending:\(file)" && ShareKeychain.pendingAccount(fileId: "x") == nil, "pending password item")
    }

    /// Settings > Cloud "Agents can move and share files without asking": off asks every time; on lets these
    /// actions through without the dialog and with a notice; removing a Cloud or people always asks.
    static func usageText() {
        check(CloudUsageText.amount(8_200_000, unit: "count") == "8.2M", "millions: \(CloudUsageText.amount(8_200_000, unit: "count"))")
        check(CloudUsageText.amount(950, unit: "count") == "950", "small counts stay whole")
        check(CloudUsageText.amount(25_000_000_000, unit: "count") == "25B", "billions")
        check(CloudUsageText.amount(14_213_120, unit: "bytes") == "14.2 MB", "bytes as MB")
        check(CloudUsageText.amount(5e9, unit: "bytes") == "5 GB", "bytes as GB")
        check(CloudUsageText.amount(12.5, unit: "GB-s") == "12.5 GB-s", "duration")
        check(CloudUsageText.line(used: 8_200_000, limit: 10_000_000, unit: "count", pct: 82) == "8.2M of 10M (82%)", "used of included")
        check(CloudUsageText.period(kind: "month", limitsOf: "paid") == "This month (UTC), against Workers Paid's included amounts", "paid period")
        check(CloudUsageText.period(kind: "day", limitsOf: "free") == "Today (UTC), against Workers Free's daily limits", "free period")
        check(CloudUsageText.level(79) == 0 && CloudUsageText.level(80) == 80 && CloudUsageText.level(97) == 95, "levels")
    }

    static func agentSwitch() {
        let all = ["install", "update", "uninstall", "repair", "publish", "update-link", "access-widen", "set-password",
                   "invite", "remove-member", "stop-all", "something-new"]
        for a in all { check(!AgentApproval.allows(action: a, switchOn: false), "switch off asks for \(a)") }
        for a in ["install", "update", "publish", "update-link", "access-widen", "set-password", "stop-all", "set-domain"] {
            check(AgentApproval.allows(action: a, switchOn: true), "switch on lets \(a) through")
        }
        for a in ["uninstall", "repair", "invite", "remove-member", "something-new", ""] {
            check(!AgentApproval.allows(action: a, switchOn: true), "switch on still asks for \(a)")
        }
        let n = AgentApproval.notice(action: "publish", params: ["title": "Plan", "mode": "link"])
        check(n.hasPrefix("An agent ") && n.contains("Plan"), "notice names the file: \(n)")
        check(AgentApproval.notice(action: "install", params: ["account": "Studio"]).contains("Studio"), "install notice names the account")
        check(!AgentApproval.notice(action: "stop-all", params: [:]).isEmpty, "every allowed action has a notice")
        check(AgentApproval.notice(action: "set-domain", params: ["domain": "share.example.com"]).contains("share.example.com"), "domain notice names it")
        check(AgentApproval.notice(action: "set-domain", params: ["domain": NSNull()]).contains("workers.dev"), "removing the domain says links go back to workers.dev")
        check(ShareApprovalText.title("set-domain") == "Use a custom domain for share links?", "domain dialog title")
        check(ShareApprovalText.detail(["host": "x.workers.dev", "domain": "share.example.com"]).contains("Domain: share.example.com"), "domain dialog detail")
        check(ShareApprovalText.detail(["domain": NSNull()]).contains("Domain: none"), "removing the domain in the dialog")
    }
}
