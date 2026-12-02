// The file's thumbnail board in the app: mark or clear it (right-click on a board, the inspector), add a ready-made
// one (right-click on the canvas), and draw the card on Home from it. The server keeps the mark on the board
// (src/thumbnail-frame.ts), so it syncs through a Cloud; the logic is ThumbnailFrameLogic.swift.
//
// The card's picture (Thumbnails.url, Home.swift) is drawn by the server with the PNG export's renderer: the thumbnail
// board, or without one every board of the page fitted and centred, never a crop of the window. It is drawn when the
// tab hides, Home shows or the app quits, and at once when the mark moves.

import AppKit
import SwiftUI

extension CanvasModel {
    /// Mark a board as the file's thumbnail, or clear it (nil). One undo step.
    func setThumbnailFrame(_ id: String?) {
        guard let file = currentFile else { return }
        postThumbnailFrame(["file": file, "id": id ?? NSNull()]) { _ in
            self.flash(ThumbnailFrame.toast(set: id != nil), level: "success")
        }
    }

    /// A new board the card's size, with its safe area marked, on the page shown; it becomes the thumbnail.
    func addThumbnailBoard() {
        guard let file = currentFile else { return }
        var body: [String: Any] = ["file": file, "add": true]
        if let page = activePage { body["page"] = page }
        postThumbnailFrame(body) { json in
            guard let id = json["id"] as? String else { return }
            // The page draws the new board when its document message lands: then select it and bring it into view.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                self.run("{cmd:'select',id:\(jsString(id))}")
                self.run("{cmd:'fly',id:\(jsString(id))}")
            }
            self.flash("Added a thumbnail board: keep what matters inside the guides", level: "success")
        }
    }

    private func postThumbnailFrame(_ body: [String: Any], then done: @escaping ([String: Any]) -> Void) {
        var req = URLRequest(url: base.appendingPathComponent("api/thumbnail-frame"))
        req.httpMethod = "POST"
        req.timeoutInterval = 30
        req.setValue("1", forHTTPHeaderField: "X-Canvas")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: req) { data, response, _ in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            DispatchQueue.main.async {
                guard (200..<300).contains(status) else { self.flash(json["error"] as? String ?? "Could not change the file's thumbnail"); return }
                done(json)
            }
        }.resume()
    }

    /// The page's document message named the thumbnail board (or none): draw the card again when the mark moved.
    func applyThumbnailBoard(_ any: Any?) {
        guard let file = currentFile else { return }
        let board = ThumbnailBoard(any)
        let old = thumbnailBoard
        thumbnailBoard = (file, board)
        guard ThumbnailFrame.changed(old: old, file: file, board: board) else { return }
        renderCard(file: file)
    }

    /// Draws the file's card picture on the server (its thumbnail board, else every board of the page shown, fitted)
    /// into the PNG Home reads. `ok` is false when nothing could be drawn (no renderer); the caller may fall back.
    /// Nothing is drawn again for the same board or page at the same revision.
    func renderCard(file: String, then done: ((Bool) -> Void)? = nil) {
        let url = Thumbnails.url(state: StateFolder.path, path: file)
        // The document state (mark, page, revision) is this file's while the last document message was for it; the
        // tab going away still holds it. Without it the server picks, and nothing is cached.
        let mine = thumbnailBoard?.file == file && !revision.isEmpty
        let page = mine ? activePage : nil
        let key = mine ? ThumbnailFrame.renderKey(file: file, board: thumbnailBoard?.board, page: page, revision: revision) : nil
        if let key, thumbnailRendered[file] == key, FileManager.default.fileExists(atPath: url.path) { done?(true); return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        var req = URLRequest(url: base.appendingPathComponent("api/thumbnail-frame"))
        req.httpMethod = "POST"
        // Quitting waits for this: a slow render keeps the card it had.
        req.timeoutInterval = 10
        req.setValue("1", forHTTPHeaderField: "X-Canvas")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ThumbnailFrame.renderBody(file: file, path: url.path, page: page))
        URLSession.shared.dataTask(with: req) { _, response, _ in
            let ok = (200..<300).contains((response as? HTTPURLResponse)?.statusCode ?? 0)
            DispatchQueue.main.async {
                if ok {
                    self.thumbnailRendered[file] = key
                    HomeStore.shared.thumbnailWritten()
                }
                done?(ok)
            }
        }.resume()
    }

    /// Whether this board is the file's thumbnail.
    func isThumbnailBoard(_ id: String) -> Bool {
        guard let mark = thumbnailBoard, mark.file == currentFile else { return false }
        return mark.board?.id == id
    }
}

extension InspectorBody {
    /// One board selected: make it the file's picture on Home and Cloud cards, or stop.
    @ViewBuilder var thumbnailSection: some View {
        if s.ids.count <= 1, !s.isPath, model.boards.contains(where: { $0.id == s.id }) {
            let on = model.isThumbnailBoard(s.id)
            InspectorSection(title: "File thumbnail") {
                if on {
                    Text("Home and Cloud cards show this board.").font(Typography.label).foregroundStyle(Palette.mutedFg)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                FieldButton(title: on ? "Stop using as thumbnail" : "Use as file thumbnail", symbol: nil) {
                    model.setThumbnailFrame(on ? nil : s.id)
                }
                .disabled(!editable || model.cloudReadOnly)
                .modifier(QAFrame(id: "thumbnail.toggle"))
            }
        }
    }
}
