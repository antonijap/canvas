// Tests for ThumbnailFrameLogic.swift: the thumbnail board from the page's message, the export scale and body, when the
// card is drawn again, the menu titles.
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
        parse(); scale(); export(); changes(); words()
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

    static func scale() {
        check(ThumbnailFrame.scale(width: 480) == 2, "the ready-made board draws at 2x, 960 px")
        check(ThumbnailFrame.scale(width: 1440) == 960.0 / 1440.0, "a desktop board draws smaller")
        check(ThumbnailFrame.scale(width: 100) == 4, "a tiny board stops at the export's 4x")
        check(ThumbnailFrame.scale(width: 100_000) == 0.1, "a huge board stops at 0.1x")
        check(ThumbnailFrame.scale(width: nil) == 2, "unknown width: 2x")
        check(ThumbnailFrame.scale(width: 0) == 2, "zero width: 2x")
        check(ThumbnailFrame.boardWidth / ThumbnailFrame.boardHeight == ThumbnailFrame.ratio, "the board is the card's shape")
    }

    static func export() {
        let b = ThumbnailFrame.exportBody(file: "/Users/you/Studio.canvas", board: ThumbnailBoard(id: "T", width: 480), path: "/state/thumbnails/k.png")
        check(b["ids"] as? [String] == ["T"], "the board alone")
        check(b["format"] as? String == "png", "a PNG")
        check(b["scale"] as? Double == 2, "at the card's pixels")
        check(b["path"] as? String == "/state/thumbnails/k.png", "into the card's PNG")
        let k1 = ThumbnailFrame.renderKey(file: "f", board: ThumbnailBoard(id: "T", width: 480), revision: "r1")
        check(k1 == ThumbnailFrame.renderKey(file: "f", board: ThumbnailBoard(id: "T", width: 480), revision: "r1"), "the same picture: the same key")
        check(k1 != ThumbnailFrame.renderKey(file: "f", board: ThumbnailBoard(id: "T", width: 480), revision: "r2"), "an edit: a new picture")
        check(k1 != ThumbnailFrame.renderKey(file: "f", board: ThumbnailBoard(id: "U", width: 480), revision: "r1"), "another board: a new picture")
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
