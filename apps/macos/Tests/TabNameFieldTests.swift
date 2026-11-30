// Run offscreen with a scratch server on QA_PORT (default 5199) and a writable folder in CANVAS_ROOTS.
// bash apps/macos/Tests/run-offscreen.sh TabNameFieldTests <scratch-root> <evidence-directory>
import AppKit
import SwiftUI
import WebKit

@main
struct TabNameFieldTests {
    @MainActor static func main() async throws {
        let args = Array(CommandLine.arguments.dropFirst())
        precondition(args.count == 2, "Pass the scratch root and evidence directory")
        guard let physicalRoot = realpath(args[0], nil) else { throw CocoaError(.fileNoSuchFile) }
        let root = URL(fileURLWithPath: String(cString: physicalRoot))
        free(physicalRoot)
        let out = URL(fileURLWithPath: args[1])
        let first = try document("Studio Draft", in: root)
        let second = try document("Shared Draft", in: root)
        let defaults = UserDefaults.standard
        let keys = [Recents.key, "canvas.openFiles", "canvas.cloudFileNames"]
        let previous = keys.map { defaults.object(forKey: $0) }
        defer {
            for (key, value) in zip(keys, previous) { defaults.set(value, forKey: key) }
            NSApp.appearance = nil
        }
        let port = ProcessInfo.processInfo.environment["QA_PORT"].flatMap(Int.init) ?? 5199
        let model = CanvasModel(configuration: WKWebViewConfiguration(), base: URL(string: "http://127.0.0.1:\(port)")!)
        model.openFiles = [first, second]
        Recents.save([RecentEntry(path: first, opened: 2), RecentEntry(path: second, opened: 1)])
        func rename(_ file: String, _ destination: String, _ gesture: Gesture) async throws {
            let committed = try await edit(from: model.name(of: file), to: destination, gesture: gesture, finish: { name in
                if let name { model.renameFile(file, to: name) }
            })
            if gesture == .escape {
                precondition(committed == nil && FileManager.default.fileExists(atPath: file), "Escape keeps the file name")
                print("PASS Escape cancels the tab rename")
                return
            }
            precondition(committed == destination, "Commit reads the live text exactly once")
            let renamed = root.appendingPathComponent(destination + ".canvas").path
            for _ in 0..<120 {
                if model.openFiles.contains(renamed), HomeStore.shared.cards.contains(where: { $0.path == renamed }) { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            precondition(FileManager.default.fileExists(atPath: renamed) && !FileManager.default.fileExists(atPath: file), "Rename moves the package on disk")
            precondition(model.openFiles.contains(renamed) && model.name(of: renamed) == destination, "The file tab uses its new name: \(model.openFiles.map { URL(fileURLWithPath: $0).lastPathComponent }), \(model.name(of: renamed))")
            precondition(Recents.load()?.contains(where: { $0.path == renamed }) == true, "Home's recents use the new path")
            precondition(HomeStore.shared.cards.contains(where: { $0.path == renamed }), "Home shows the renamed package")
            print("PASS \(gesture) renames on disk and updates the file tab and Home recents")
        }

        try await rename(first, "Studio Review", .returnKey)
        try await rename(second, "Shared Review", .outside)
        try await rename(root.appendingPathComponent("Shared Review.canvas").path, "Discard this", .escape)
        model.homeShown = true
        let size = NSSize(width: 720, height: 440)
        let host = NSHostingView(rootView: VStack(spacing: 0) {
            HStack(spacing: 4) {
                ForEach(model.openFiles, id: \.self) { file in
                    TabChip(title: model.name(of: file), symbol: "doc", width: 150, onClose: {}, action: {})
                }
                Spacer()
            }
            .padding(8)
            .background(Palette.canvasBg)
            Divider()
            HomeView(model: model, sidebarReserve: 0)
        }.frame(width: size.width, height: size.height))
        let window = NSWindow(contentViewController: NSViewController())
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.setContentSize(size)
        let png = try offscreenBitmap(host)
        try writeOffscreenPNG(png, to: out.appendingPathComponent("renamed-tabs-and-recents.png"))
        window.close()
    }

    enum Gesture { case returnKey, outside, escape }

    @MainActor static func edit(from old: String, to new: String, gesture: Gesture, finish: @escaping (String?) -> Void) async throws -> String? {
        var calls: [String?] = []
        let host = NSHostingView(rootView: TabNameField(text: .constant(old)) { name in
            calls.append(name)
            finish(name)
        }.frame(width: 220, height: 22).padding(24))
        let window = NSWindow(contentViewController: NSViewController())
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.setContentSize(host.fittingSize)
        host.layoutSubtreeIfNeeded()
        defer { window.close() }
        func find(_ v: NSView) -> TabNameField.Field? {
            v as? TabNameField.Field ?? v.subviews.lazy.compactMap(find).first
        }
        guard let field = find(host), let coordinator = field.delegate as? TabNameField.Coordinator else {
            preconditionFailure("The production tab rename field must be attached")
        }
        precondition(window.makeFirstResponder(field))
        guard let editor = field.currentEditor() as? NSTextView else { preconditionFailure("No field editor") }
        editor.selectAll(nil)
        editor.insertText(new, replacementRange: editor.selectedRange())
        precondition(editor.string == new)
        switch gesture {
        case .returnKey, .escape:
            let key = gesture == .returnKey ? "Return" : "Escape"
            let event = QAKey.events(key, windowNumber: window.windowNumber)[0]
            precondition(coordinator.handle(event) == nil, "The field consumes \(key) before AppKit can insert it")
        case .outside:
            let event = NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [],
                                           timestamp: 0, windowNumber: window.windowNumber, context: nil,
                                           eventNumber: 1, clickCount: 1, pressure: 1)!
            precondition(coordinator.handle(event) === event, "The click away still reaches its target")
        }
        _ = window.makeFirstResponder(nil)
        try await Task.sleep(for: .milliseconds(30))
        precondition(calls.count == 1, "The deferred blur cannot finish the session a second time")
        return calls[0]
    }

    static func document(_ name: String, in root: URL) throws -> String {
        let file = root.appendingPathComponent(name + ".canvas")
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: false)
        try Data(#"{"version":"2.21","children":[]}"#.utf8).write(to: file.appendingPathComponent("document.json"))
        return file.path
    }
}
