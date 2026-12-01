// Tests for FileSelectionLogic.swift: click, Command and Shift clicks, menus, select all, pruning and the marquee.
// Run from apps/macos:
//   swiftc -parse-as-library FileSelectionLogic.swift Tests/FileSelectionLogicTests.swift -o /tmp/file-selection-tests && /tmp/file-selection-tests

import Foundation

@main
struct FileSelectionLogicTests {
    static var failures = 0
    static var checks = 0

    static func check(_ ok: Bool, _ what: @autoclosure () -> String, line: Int = #line) {
        checks += 1
        if !ok { failures += 1; print("FAIL line \(line): \(what())") }
    }

    static let order = ["a", "b", "c", "d", "e"]

    static func main() {
        clicks(); shiftRuns(); menus(); all(); prune(); marquee()
        print(failures == 0 ? "ok: \(checks) checks" : "\(failures) of \(checks) checks failed")
        exit(failures == 0 ? 0 : 1)
    }

    static func clicks() {
        var s = FileSelection()
        check(s.isEmpty, "starts empty")
        s.click("b", order: order)
        check(s.ids == ["b"], "a click selects one card")
        s.click("d", order: order)
        check(s.ids == ["d"], "another click replaces it")
        s.click("a", order: order, command: true)
        check(s.ids == ["a", "d"], "Command-click adds")
        s.click("d", order: order, command: true)
        check(s.ids == ["a"], "Command-click on a selected card removes it")
        check(s.ordered(order) == ["a"], "ordered follows the grid")
    }

    static func shiftRuns() {
        var s = FileSelection()
        s.click("b", order: order)
        s.click("d", order: order, shift: true)
        check(s.ids == ["b", "c", "d"], "Shift-click selects the run from the anchor")
        s.click("a", order: order, shift: true)
        check(s.ids == ["a", "b"], "a second Shift-click replaces the run, it does not grow it")
        s.click("e", order: order, command: true)
        s.click("c", order: order, shift: true)
        check(s.ids == ["a", "b", "c", "d", "e"], "a run after Command-click keeps what was selected before it")
        var fresh = FileSelection()
        fresh.click("c", order: order, shift: true)
        check(fresh.ids == ["c"], "Shift-click with no anchor selects that card")
        check(fresh.anchor == "c", "and becomes the anchor")
    }

    static func menus() {
        var s = FileSelection()
        s.click("a", order: order); s.click("c", order: order, command: true)
        check(s.targets("c", order: order) == ["a", "c"], "a menu on a selected card acts on the selection")
        check(s.targets("b", order: order) == ["b"], "a menu on another card acts on it alone")
        s.menu(on: "c")
        check(s.ids == ["a", "c"], "right-click inside the selection keeps it")
        s.menu(on: "e")
        check(s.ids == ["e"], "right-click outside selects that card alone")
    }

    static func all() {
        var s = FileSelection()
        s.selectAll(order)
        check(s.ids == Set(order), "select all")
        s.clear()
        check(s.isEmpty && s.anchor == nil, "clear")
    }

    static func prune() {
        var s = FileSelection()
        s.click("a", order: order); s.click("c", order: order, command: true)
        s.prune(["c", "d"])
        check(s.ids == ["c"], "cards no longer shown leave the selection")
        check(s.anchor == "c", "a shown anchor stays")
        s.prune(["d"])
        check(s.isEmpty && s.anchor == nil, "and so does an anchor that is gone")
    }

    static func marquee() {
        let frames: [String: CGRect] = [
            "a": CGRect(x: 0, y: 0, width: 100, height: 80),
            "b": CGRect(x: 120, y: 0, width: 100, height: 80),
            "c": CGRect(x: 0, y: 100, width: 100, height: 80),
        ]
        check(FileSelection.touched(CGRect(x: 90, y: 10, width: 40, height: 10), frames: frames) == ["a", "b"], "a marquee selects every card it touches")
        check(FileSelection.touched(CGRect(x: 130, y: 70, width: -40, height: 40), frames: frames) == ["a", "b", "c"], "a marquee drawn up and left works")
        check(FileSelection.touched(CGRect(x: 105, y: 85, width: 10, height: 10), frames: frames).isEmpty, "the gap between cards touches nothing")
        check(FileSelection.touched(CGRect(x: 10, y: 10, width: 0, height: 0), frames: frames).isEmpty, "a click is not a marquee")
        var s = FileSelection()
        s.click("c", order: order)
        let start = s
        s.marquee(CGRect(x: 0, y: 0, width: 150, height: 10), frames: frames, start: start, additive: false)
        check(s.ids == ["a", "b"], "a plain marquee replaces the selection")
        s.marquee(CGRect(x: 0, y: 0, width: 10, height: 10), frames: frames, start: start, additive: true)
        check(s.ids == ["a", "c"], "Shift or Command adds to the selection the drag began with")
        s.marquee(CGRect(x: 300, y: 300, width: 10, height: 10), frames: frames, start: start, additive: false)
        check(s.isEmpty, "a marquee over nothing selects nothing")
    }
}
