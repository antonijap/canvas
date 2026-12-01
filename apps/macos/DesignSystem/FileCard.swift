import AppKit
import SwiftUI

struct FileCard<Meta: View>: View {
    let title: String
    let thumbnail: NSImage?
    var thumbnailQAID: String? = nil
    let open: (() -> Void)?
    /// Shown with the app's grey selection.
    var selected = false
    /// A click selects (with the modifiers held) and a double-click opens. Without it, one click opens.
    var select: ((NSEvent.ModifierFlags) -> Void)? = nil
    @ViewBuilder let meta: () -> Meta
    @State private var hovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let thumbnailQAID {
                thumbnailButton.qaID(thumbnailQAID, label: title)
            } else {
                thumbnailButton
            }

            VStack(alignment: .leading, spacing: 7) {
                Text(title).font(Typography.body).fontWeight(.semibold).lineLimit(1).truncationMode(.middle)
                    .foregroundStyle(Palette.fg).qaText(title)
                meta().frame(height: open == nil ? nil : 16)
            }
        }
        .contentShape(Rectangle())
        .opacity(open == nil ? 0.55 : 1)
        .background {
            if selected {
                RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Palette.active)
                    .padding(-8)
                    .qaID("file-card-selected", label: title)
            }
        }
        .onHover { h in withAnimation(Motion.fast) { hovering = h } }
        .modifier(FileCardClicks(select: select, open: open))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder private var thumbnailButton: some View {
        if select == nil {
            Button {
                let event = NSApp.currentEvent?.type
                guard event != .rightMouseDown, event != .rightMouseUp else { return }
                open?()
            } label: { picture }
            .buttonStyle(.plain)
            .help(open == nil ? "\(title) was moved or deleted" : "Open \(title)")
            .accessibilityLabel(title)
        } else {
            picture
                .help(open == nil ? "\(title) was moved or deleted" : title)
                .accessibilityElement()
                .accessibilityLabel(title)
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { open?() }
        }
    }

    private var picture: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let lifted = hovering && open != nil
        return Color.clear.overlay {
            if let thumbnail {
                Image(nsImage: thumbnail).resizable().scaledToFill()
            } else {
                HomeFilePlaceholder(name: title)
            }
        }
        .clipped()
        .saturation(open == nil ? 0 : 1)
        .aspectRatio(1.6, contentMode: .fit)
        .clipShape(shape)
        .cardShadow(lifted: lifted)
        .contentShape(shape)
    }
}

/// One click selects, a second click of a double-click opens. Both read the mouse-up the tap ends on.
private struct FileCardClicks: ViewModifier {
    let select: ((NSEvent.ModifierFlags) -> Void)?
    let open: (() -> Void)?

    func body(content: Content) -> some View {
        if let select {
            content.onTapGesture {
                let event = NSApp.currentEvent
                // A right-click (or Control-click) opens the menu; it neither selects nor opens.
                if let type = event?.type, type == .rightMouseDown || type == .rightMouseUp { return }
                if event?.modifierFlags.contains(.control) == true { return }
                // The grid takes the keys from a search field (Esc, Return, Command A).
                if let window = event?.window, window.firstResponder is NSText { window.makeFirstResponder(nil) }
                let mods = (event?.modifierFlags ?? NSEvent.modifierFlags).intersection(.deviceIndependentFlagsMask)
                if (event?.clickCount ?? 1) >= 2, !mods.addsToSelection { open?() }
                else { select(mods) }
            }
        } else { content }
    }
}

private struct HomeFilePlaceholder: View {
    let name: String

    var body: some View {
        Palette.muted.overlay {
            Text(HomeLogic.initial(name + ".canvas")).font(.system(size: 34, weight: .semibold)).foregroundStyle(Palette.mutedFg.opacity(0.7))
        }
    }
}
