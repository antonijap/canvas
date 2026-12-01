// Which file cards are selected on Home and on a Cloud's page (FileCard.swift draws them, Home.swift and
// CloudFiles.swift own one each). Pure: ids in, ids out, so Tests/FileSelectionLogicTests.swift covers every rule.
//
// A click selects one card. Command-click adds or removes one. Shift-click selects the run from the last plain or
// Command click (the anchor) to the clicked card, in grid order, on top of what was selected when that anchor was set.
// A marquee selects every card it touches; with Shift or Command held it adds to the selection the drag began with.

import CoreGraphics
import Foundation

struct FileSelection: Equatable {
    /// Selected card ids.
    private(set) var ids: Set<String> = []
    /// Where a Shift-click run starts.
    private(set) var anchor: String?
    /// The selection a Shift-click run is added to.
    private var base: Set<String> = []

    var isEmpty: Bool { ids.isEmpty }
    func contains(_ id: String) -> Bool { ids.contains(id) }

    /// The selected ids in grid order.
    func ordered(_ order: [String]) -> [String] { order.filter(ids.contains) }

    mutating func click(_ id: String, order: [String], shift: Bool = false, command: Bool = false) {
        if shift, let anchor, let from = order.firstIndex(of: anchor), let to = order.firstIndex(of: id) {
            ids = base.union(order[min(from, to)...max(from, to)])
            return
        }
        if command {
            if ids.contains(id) { ids.remove(id) } else { ids.insert(id) }
            base = ids.subtracting([id])
        } else {
            ids = [id]
            base = []
        }
        anchor = id
    }

    /// A right-click on a card outside the selection selects that card alone; inside it keeps the selection.
    mutating func menu(on id: String) {
        guard !ids.contains(id) else { return }
        ids = [id]; base = []; anchor = id
    }

    /// The cards a menu or drag on `id` acts on: the whole selection in grid order when `id` is in it, else `id` alone.
    func targets(_ id: String, order: [String]) -> [String] {
        ids.contains(id) ? ordered(order) : [id]
    }

    mutating func selectAll(_ order: [String]) {
        ids = Set(order); base = []; anchor = order.first
    }

    mutating func clear() { ids = []; base = []; anchor = nil }

    /// Keep only cards that are still shown.
    mutating func prune(_ order: [String]) {
        let shown = Set(order)
        ids.formIntersection(shown)
        base.formIntersection(shown)
        if let anchor, !shown.contains(anchor) { self.anchor = nil }
    }

    /// Cards whose frames a marquee touches. A rectangle with no area (a click) touches nothing.
    static func touched(_ rect: CGRect, frames: [String: CGRect]) -> Set<String> {
        let r = rect.standardized
        guard r.width > 0 || r.height > 0 else { return [] }
        return Set(frames.compactMap { id, frame in r.intersects(frame) ? id : nil })
    }

    /// The selection while a marquee is drawn: `start` is the selection when the drag began.
    mutating func marquee(_ rect: CGRect, frames: [String: CGRect], start: FileSelection, additive: Bool) {
        let hit = Self.touched(rect, frames: frames)
        ids = additive ? start.ids.union(hit) : hit
        base = ids
        anchor = additive ? start.anchor : nil
    }

    /// A marquee drag starts only past this distance, so a click on empty space stays a click (and clears).
    static let marqueeThreshold: CGFloat = 3
}
