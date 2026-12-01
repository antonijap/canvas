// The file grids on Home and on a Cloud's page: each card reports its frame, a drag on empty space draws a marquee,
// a click on empty space clears the selection, and the window's keys (Esc, Return, Command A) reach the grid that
// shows. The rules for what gets selected are in FileSelectionLogic.swift.

import AppKit
import SwiftUI

enum FileGridSpace { static let name = "file-grid" }

struct FileCardFrames: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue()) { $1 }
    }
}

enum FileGridKey { case selectAll, clear, open }

/// The grid on screen answers the window's keys (main.swift). Home and a Cloud's page never show at once; the newest
/// grid to appear wins.
@MainActor
final class FileGridKeys {
    static let shared = FileGridKeys()
    private var handlers: [(id: UUID, handle: (FileGridKey) -> Bool)] = []

    func add(_ id: UUID, _ handle: @escaping (FileGridKey) -> Bool) {
        handlers.removeAll { $0.id == id }
        handlers.append((id, handle))
    }

    func remove(_ id: UUID) { handlers.removeAll { $0.id == id } }

    /// True when a grid used the key.
    func handle(_ key: FileGridKey) -> Bool { handlers.last?.handle(key) ?? false }
}

extension NSEvent.ModifierFlags {
    /// Shift or Command: a click or marquee adds to the selection.
    var addsToSelection: Bool { contains(.shift) || contains(.command) }
}

extension View {
    /// A card in a file grid: reports its frame for the marquee.
    func fileGridItem(_ id: String) -> some View {
        background(GeometryReader { g in
            Color.clear.preference(key: FileCardFrames.self, value: [id: g.frame(in: .named(FileGridSpace.name))])
        })
    }

    /// The grid's content: the marquee, a click on empty space, and the keys.
    func fileGrid(selection: Binding<FileSelection>, order: [String], keys: @escaping (FileGridKey) -> Bool) -> some View {
        modifier(FileGridModifier(selection: selection, order: order, keys: keys))
    }
}

private struct FileGridModifier: ViewModifier {
    @Binding var selection: FileSelection
    let order: [String]
    let keys: (FileGridKey) -> Bool
    @State private var frames: [String: CGRect] = [:]
    @State private var start: FileSelection?
    @State private var rect: CGRect?
    @State private var keyID = UUID()

    func body(content: Content) -> some View {
        content
            // Behind the cards: a press there is on empty space. A click clears, a drag draws the marquee.
            .background(FileGridSpaceView(
                rightDown: { p in
                    // A right-click on a card outside the selection selects that card, so the menu and the grey match.
                    if let id = frames.first(where: { $0.value.contains(p) })?.key { selection.menu(on: id) }
                },
                began: { start = selection },
                moved: { from, to, mods in
                    guard let start else { return }
                    let r = CGRect(x: min(from.x, to.x), y: min(from.y, to.y), width: abs(to.x - from.x), height: abs(to.y - from.y))
                    rect = r
                    selection.marquee(r, frames: frames, start: start, additive: mods.addsToSelection)
                },
                ended: { dragged in
                    if !dragged { selection.clear() }
                    start = nil; rect = nil
                }))
            .overlay(alignment: .topLeading) {
                if let rect {
                    RoundedRectangle(cornerRadius: 3, style: .continuous).fill(Palette.hover)
                        .overlay(RoundedRectangle(cornerRadius: 3, style: .continuous).strokeBorder(Palette.fg.opacity(0.2)))
                        .frame(width: rect.width, height: rect.height)
                        .offset(x: rect.minX, y: rect.minY)
                        .allowsHitTesting(false)
                        .qaID("file-marquee")
                }
            }
            .coordinateSpace(name: FileGridSpace.name)
            .onPreferenceChange(FileCardFrames.self) { frames = $0 }
            .onChange(of: order, initial: true) { _, order in selection.prune(order) }
            .onAppear { FileGridKeys.shared.add(keyID, keys) }
            .onChange(of: order) { _, _ in FileGridKeys.shared.add(keyID, keys) }
            .onDisappear { FileGridKeys.shared.remove(keyID) }
    }
}

/// The grid's empty space, in the grid's own top-left coordinates (it fills the grid's content).
private struct FileGridSpaceView: NSViewRepresentable {
    let rightDown: (CGPoint) -> Void
    let began: () -> Void
    let moved: (CGPoint, CGPoint, NSEvent.ModifierFlags) -> Void
    let ended: (Bool) -> Void

    func makeNSView(context: Context) -> SpaceView { SpaceView() }

    func updateNSView(_ view: SpaceView, context: Context) {
        view.rightDown = rightDown; view.began = began; view.moved = moved; view.ended = ended
    }

    final class SpaceView: NSView {
        var rightDown: (CGPoint) -> Void = { _ in }
        var began: () -> Void = {}
        private var monitor: Any?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
            guard window != nil else { return }
            // Cards sit in front of this view, so their right-clicks never reach it: watch for them instead.
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.rightMouseDown, .leftMouseDown]) { [weak self] e in
                guard let self, e.window === self.window, !self.isHiddenOrHasHiddenAncestor,
                      e.type == .rightMouseDown || e.modifierFlags.contains(.control) else { return e }
                let p = self.convert(e.locationInWindow, from: nil)
                if self.visibleRect.contains(p) { self.rightDown(p) }
                return e
            }
        }
        var moved: (CGPoint, CGPoint, NSEvent.ModifierFlags) -> Void = { _, _, _ in }
        var ended: (Bool) -> Void = { _ in }
        private var from: CGPoint?
        private var dragged = false

        override var isFlipped: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        override func mouseDown(with event: NSEvent) {
            from = convert(event.locationInWindow, from: nil)
            dragged = false
            window?.makeFirstResponder(nil)
            began()
        }

        override func mouseDragged(with event: NSEvent) {
            guard let from else { return }
            let p = convert(event.locationInWindow, from: nil)
            if !dragged, hypot(p.x - from.x, p.y - from.y) < FileSelection.marqueeThreshold { return }
            dragged = true
            moved(from, p, event.modifierFlags.intersection(.deviceIndependentFlagsMask))
            autoscroll(with: event)
        }

        override func mouseUp(with event: NSEvent) {
            guard from != nil else { return }
            from = nil
            ended(dragged)
        }
    }
}
