// Tests for ThumbnailFrameLogic.swift: the thumbnail board from the page's message, the render request and what a
// picture stands for, when the card is drawn again, the menu titles.
// Run from apps/macos:
//   swiftc -parse-as-library ThumbnailFrameLogic.swift Tests/ThumbnailFrameLogicTests.swift -o /tmp/thumb-tests && /tmp/thumb-tests

import Foundation

@main
struct ThumbnailFrameLogicTests {
    static var failures = 0
    static var checks = 0

    static func check(_ ok: Bool, _ what: @autoclosure () -> String, line: Int = #line) {
        checks += 1
        if !ok { failures += 1; print("FAIL line \(line): \(what())") }
    }

    static func main() {
        parse(); render(); changes(); words()
        print(failures == 0 ? "ok: \(checks) checks" : "\(failures) of \(checks) checks failed")
        exit(failures == 0 ? 0 : 1)
    }

    static func parse() {
        check(ThumbnailBoard(["id": "T", "width": 480, "height": 300]) == ThumbnailBoard(id: "T", width: 480, height: 300), "a full message")
        check(ThumbnailBoard(["id": "T", "width": NSNull()]) == ThumbnailBoard(id: "T"), "a board that hugs its content has no width")
        check(ThumbnailBoard(NSNull()) == nil, "null: no thumbnail")
        check(ThumbnailBoard(nil) == nil, "missing: no thumbnail")
        check(ThumbnailBoard(["id": ""]) == nil, "an empty id is none")
    }

    static func render() {
        check(ThumbnailFrame.boardWidth / ThumbnailFrame.boardHeight == ThumbnailFrame.ratio, "the board is the card's shape")
        let b = ThumbnailFrame.renderBody(file: "/Users/you/Studio.canvas", path: "/state/thumbnails/k.png", page: "p2")
        check(b["file"] as? String == "/Users/you/Studio.canvas", "the file")
        check(b["render"] as? String == "/state/thumbnails/k.png", "into the card's PNG")
        check(b["page"] as? String == "p2", "the page shown")
        check(ThumbnailFrame.renderBody(file: "f", path: "p", page: nil)["page"] == nil, "no page: the server picks the first")
        let t = ThumbnailBoard(id: "T", width: 480)
        let k1 = ThumbnailFrame.renderKey(file: "f", board: t, page: "p1", revision: "r1")
        check(k1 == ThumbnailFrame.renderKey(file: "f", board: t, page: "p2", revision: "r1"), "a thumbnail board does not depend on the page shown")
        check(k1 != ThumbnailFrame.renderKey(file: "f", board: t, page: "p1", revision: "r2"), "an edit: a new picture")
        check(k1 != ThumbnailFrame.renderKey(file: "f", board: ThumbnailBoard(id: "U"), page: "p1", revision: "r1"), "another board: a new picture")
        let p1 = ThumbnailFrame.renderKey(file: "f", board: nil, page: "p1", revision: "r1")
        check(p1 != k1, "the page's boards are another picture than the board")
        check(p1 != ThumbnailFrame.renderKey(file: "f", board: nil, page: "p2", revision: "r1"), "another page: a new picture")
    }

    static func changes() {
        let t = ThumbnailBoard(id: "T"), u = ThumbnailBoard(id: "U")
        check(!ThumbnailFrame.changed(old: nil, file: "f", board: t), "a file that just loaded waits for its snapshot moment")
        check(!ThumbnailFrame.changed(old: ("g", nil), file: "f", board: t), "another file's state is not a change")
        check(ThumbnailFrame.changed(old: ("f", nil), file: "f", board: t), "a board marked")
        check(ThumbnailFrame.changed(old: ("f", t), file: "f", board: u), "the mark moved")
        check(ThumbnailFrame.changed(old: ("f", t), file: "f", board: nil), "the mark cleared")
        check(!ThumbnailFrame.changed(old: ("f", t), file: "f", board: ThumbnailBoard(id: "T", width: 10)), "the same board resized waits too")
    }

    static func words() {
        check(ThumbnailFrame.menuTitle(isThumbnail: false) == "Use as File Thumbnail", "menu, not marked")
        check(ThumbnailFrame.menuTitle(isThumbnail: true) == "Stop Using as File Thumbnail", "menu, marked")
        for s in [ThumbnailFrame.toast(set: true), ThumbnailFrame.toast(set: false), ThumbnailFrame.menuTitle(isThumbnail: true)] {
            check(!s.contains("\u{2014}"), "no em dash in \(s)")
        }
    }
}
