// The file's thumbnail board (src/thumbnail-frame.ts): which board it is, how big its picture is drawn for a card,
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
    /// How wide the board's picture is drawn: the widest card on a Retina screen, so it is sharp on every card.
    static let pixelWidth = 960.0

    /// The export scale that draws a board `width` wide at pixelWidth (2x when the width is unknown), within the
    /// export's 0.1 to 4.
    static func scale(width: Double?) -> Double {
        guard let w = width, w.isFinite, w > 0 else { return 2 }
        return min(4, max(0.1, pixelWidth / w))
    }

    /// What a drawn picture stands for: a file's board at one revision. The same key again draws nothing new.
    static func renderKey(file: String, board: ThumbnailBoard, revision: String) -> String {
        [file, board.id, board.width.map { String($0) } ?? "", revision].joined(separator: "\u{1F}")
    }

    /// The POST /api/export body that writes the board's PNG to `path`.
    static func exportBody(file: String, board: ThumbnailBoard, path: String) -> [String: Any] {
        ["file": file, "ids": [board.id], "format": "png", "scale": scale(width: board.width), "path": path]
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
