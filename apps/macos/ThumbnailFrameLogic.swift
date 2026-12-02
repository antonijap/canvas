// The file's card picture (src/thumbnail-frame.ts): which board is its thumbnail, what a drawn picture stands for,
// and when it must be drawn again. Pure, so Tests/ThumbnailFrameLogicTests.swift runs it without the app.

import Foundation

/// The board marked as the file's thumbnail, as the page reports it (doc.thumbnail).
struct ThumbnailBoard: Equatable {
    let id: String
    let width: Double?
    let height: Double?

    init(id: String, width: Double? = nil, height: Double? = nil) {
        self.id = id; self.width = width; self.height = height
    }

    /// From the page's message: {id, width, height}, or nil (null, missing, no id).
    init?(_ any: Any?) {
        guard let d = any as? [String: Any], let id = d["id"] as? String, !id.isEmpty else { return nil }
        self.init(id: id, width: (d["width"] as? NSNumber)?.doubleValue, height: (d["height"] as? NSNumber)?.doubleValue)
    }
}

enum ThumbnailFrame {
    /// The card's picture (DesignSystem/FileCard.swift): 1.6:1, 220 to 340 pt wide, 12 pt corners.
    static let ratio = 1.6
    /// A ready-made thumbnail board: the card at 480 x 300, guides 28 px in (src/thumbnail-frame.ts CARD).
    static let boardWidth = 480.0
    static let boardHeight = 300.0
    static let inset = 28.0
    /// What a drawn picture stands for: the file at one revision, from its thumbnail board or else from one page's
    /// boards. The same key again draws nothing new.
    static func renderKey(file: String, board: ThumbnailBoard?, page: String?, revision: String) -> String {
        [file, board.map { "board:" + $0.id } ?? "page:" + (page ?? ""), revision].joined(separator: "\u{1F}")
    }

    /// The POST /api/thumbnail-frame body that draws the card's picture into `path` (src/thumbnail-frame.ts).
    static func renderBody(file: String, path: String, page: String?) -> [String: Any] {
        var b: [String: Any] = ["file": file, "render": path]
        if let page { b["page"] = page }
        return b
    }

    /// Whether the card must be drawn again now: the mark moved to another board, or went away, in the same file.
    /// A file that just loaded is drawn when its tab is hidden or Home shows, like any other.
    static func changed(old: (file: String, board: ThumbnailBoard?)?, file: String, board: ThumbnailBoard?) -> Bool {
        guard let old, old.file == file else { return false }
        return old.board?.id != board?.id
    }

    static func menuTitle(isThumbnail: Bool) -> String {
        isThumbnail ? "Stop Using as File Thumbnail" : "Use as File Thumbnail"
    }

    static func toast(set: Bool) -> String {
        set ? "Home shows this board as the file's picture" : "Home shows a snapshot of the canvas again"
    }
}
