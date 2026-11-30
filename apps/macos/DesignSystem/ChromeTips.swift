// Tooltips for the controls in the window's titlebar strip.
//
// The window has a full-size content view under a transparent titlebar, and the top bar is drawn in that strip.
// AppKit's tooltip manager never shows a tooltip for a point inside the titlebar container (NSTitlebarContainerView
// sits above the content there), so `.help` on those controls stays silent however long the pointer rests, while
// the same `.help` on the left rail (below the strip) works. Hover itself still reaches the controls, so these
// views draw their own tip: after the system's delay, a small borderless panel 6 pt under the control, centred on
// it and kept inside the window, that never takes the mouse or the keyboard. Everywhere else `.chromeHelp` is plain `.help`.

import AppKit
import SwiftUI

private struct TitlebarTipsKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    /// True inside the titlebar strip: `.chromeHelp` draws its own tip there instead of `.help`.
    var titlebarTips: Bool {
        get { self[TitlebarTipsKey.self] }
        set { self[TitlebarTipsKey.self] = newValue }
    }
}

extension View {
    /// `.help(text)`, except in the titlebar strip, where AppKit shows no tooltips: there, the same text in a tip of ours.
    func chromeHelp(_ text: String, shortcut: String? = nil) -> some View { modifier(ChromeHelp(text: text, shortcut: shortcut)) }
}

private struct ChromeHelp: ViewModifier {
    let text: String
    let shortcut: String?
    private var hint: String { shortcut.map { "\(text)  \($0)" } ?? text }
    @Environment(\.titlebarTips) private var own
    @State private var token = UUID()
    @State private var anchor = TipAnchorBox()

    func body(content: Content) -> some View {
        if own && !text.isEmpty {
            content
                .accessibilityHint(hint)
                .background(TipAnchor(box: anchor))
                .onHover { inside in
                    if inside { ChromeTip.shared.hover(text, shortcut: shortcut, owner: token, anchor: anchor) } else { ChromeTip.shared.leave(owner: token) }
                }
                .onDisappear { ChromeTip.shared.leave(owner: token) }
        } else {
            content.help(hint)
        }
    }
}

/// The control's own AppKit view, so the tip can hang under it rather than at the pointer.
final class TipAnchorBox {
    weak var view: NSView?
    /// The control in screen coordinates, and its window's frame on its screen.
    var placement: (control: CGRect, bounds: CGRect)? {
        guard let view, let window = view.window else { return nil }
        let control = window.convertToScreen(view.convert(view.bounds, to: nil))
        let screen = window.screen?.visibleFrame ?? window.frame
        let bounds = window.frame.intersection(screen)
        return (control, bounds.isNull ? window.frame : bounds)
    }
}

private struct TipAnchor: NSViewRepresentable {
    let box: TipAnchorBox
    final class Probe: NSView { override func hitTest(_ point: NSPoint) -> NSView? { nil } }
    func makeNSView(context: Context) -> Probe { let v = Probe(); box.view = v; return v }
    func updateNSView(_ v: Probe, context: Context) { box.view = v }
}

/// The one tip panel. Rest on a control for the system's tooltip delay and it shows; moving straight on to the
/// next control (within half a second) shows that one at once, as AppKit's own tooltips do. Any click, key,
/// scroll or the app going to the background hides it.
@MainActor final class ChromeTip {
    static let shared = ChromeTip()

    private var panel: NSPanel?
    private var host: NSHostingView<TipLabel>?
    private var owner: UUID?
    private var pending: DispatchWorkItem?
    private var hiddenAt = Date.distantPast
    private var monitor: Any?

    private var delay: TimeInterval {
        let ms = UserDefaults.standard.integer(forKey: "NSInitialToolTipDelay")
        return ms > 0 ? Double(ms) / 1000 : 0.75
    }

    func hover(_ text: String, shortcut: String?, owner id: UUID, anchor: TipAnchorBox? = nil) {
        installMonitor()
        owner = id
        pending?.cancel()
        let quick = panel?.isVisible == true || Date().timeIntervalSince(hiddenAt) < 0.5
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.owner == id, NSApp.isActive else { return }
            self.show(text, shortcut: shortcut, anchor: anchor)
        }
        pending = work
        DispatchQueue.main.asyncAfter(deadline: .now() + (quick ? 0.05 : delay), execute: work)
    }

    func leave(owner id: UUID) {
        guard owner == id else { return }
        owner = nil
        hide()
    }

    func hide() {
        pending?.cancel()
        pending = nil
        if panel?.isVisible == true { hiddenAt = Date(); panel?.orderOut(nil) }
    }

    private func show(_ text: String, shortcut: String?, anchor: TipAnchorBox?) {
        let panel = self.panel ?? makePanel()
        host?.rootView = TipLabel(text: text, shortcut: shortcut)
        guard let host else { return }
        let size = host.fittingSize
        let origin: CGPoint
        if let at = anchor?.placement {
            // The panel has clear shadow room around the bubble: place the bubble, not the panel, under the control.
            let room = TipLabel.shadowRoom
            let bubble = TipPlacement.below(control: at.control, size: CGSize(width: size.width - 2 * room, height: size.height - 2 * room), bounds: at.bounds)
            origin = CGPoint(x: bubble.x - room, y: bubble.y - room)
        } else {
            let mouse = NSEvent.mouseLocation
            let screen = NSScreen.screens.first { $0.frame.contains(mouse) }?.visibleFrame ?? NSScreen.main?.visibleFrame ?? .zero
            origin = TipPlacement.origin(mouse: mouse, size: size, screen: screen)
        }
        panel.setFrame(NSRect(origin: origin, size: size), display: true)
        panel.orderFrontRegardless()
    }

    private func makePanel() -> NSPanel {
        let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.ignoresMouseEvents = true
        p.level = .popUpMenu
        p.isReleasedWhenClosed = false
        p.hidesOnDeactivate = true
        p.collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary, .canJoinAllSpaces]
        let h = NSHostingView(rootView: TipLabel(text: ""))
        p.contentView = h
        panel = p
        host = h
        return p
    }

    private func installMonitor() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]) { e in
            MainActor.assumeIsolated { ChromeTip.shared.hide() }
            return e
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { ChromeTip.shared.hide() }
        }
    }
}

/// The tip itself: AppKit's tooltip look, in the shell's palette.
struct TipLabel: View {
    private static let base: CGFloat = 7
    /// Clear space around the bubble inside the panel, so its shadow is not clipped.
    static let shadowRoom: CGFloat = 16
    private static let labelGap = PillPadding.gap(vertical: TooltipInsets.vertical, horizontal: base, font: Typography.microFont)
    let text: String
    var shortcut: String? = nil

    var body: some View {
        TooltipInsets(radius: 5, base: Self.base, trailingIcon: shortcut == nil ? nil : Keycaps.height) {
            HStack(spacing: Self.labelGap) {
                Text(text)
                    .font(Typography.micro)
                    .foregroundStyle(Palette.fg)
                    .lineLimit(4)
                if let shortcut { Keycaps(keys: [shortcut]).fixedSize() }
            }
            .frame(maxWidth: 280, alignment: .leading)
        }
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(Palette.popover))
        // Our own layered shadow: the window's shadow drew a light rim around the bubble in dark mode, which read as a border.
        .shadow(color: .black.opacity(0.08), radius: 1.5, y: 1)
        .shadow(color: .black.opacity(0.18), radius: 8, y: 4)
        .padding(Self.shadowRoom)
        .frame(maxHeight: .infinity, alignment: .top)
    }
}

/// Measure the content first so a wrapped tooltip uses its actual height for the end insets.
struct TooltipInsets: Layout {
    let radius: CGFloat
    let base: CGFloat
    var trailingIcon: CGFloat? = nil
    static let vertical: CGFloat = 4

    private func insets(height: CGFloat) -> (leading: CGFloat, trailing: CGFloat) {
        let text = PillPadding.text(height: height, radius: radius, base: base)
        return (text, trailingIcon.map { PillPadding.icon(height: height, icon: $0) } ?? text)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let natural = subviews[0].sizeThatFits(.unspecified)
        let content = subviews[0].sizeThatFits(ProposedViewSize(width: natural.width, height: nil))
        let height = content.height + 2 * Self.vertical
        let (leading, trailing) = insets(height: height)
        return CGSize(width: content.width + leading + trailing, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (leading, trailing) = insets(height: bounds.height)
        subviews[0].place(at: CGPoint(x: bounds.minX + leading, y: bounds.minY + Self.vertical), anchor: .topLeading,
                          proposal: ProposedViewSize(width: bounds.width - leading - trailing, height: nil))
    }
}
