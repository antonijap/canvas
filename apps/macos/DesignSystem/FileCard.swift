import AppKit
import SwiftUI

struct FileCard<Meta: View>: View {
    let title: String
    let thumbnail: NSImage?
    var thumbnailQAID: String? = nil
    let open: (() -> Void)?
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
        .onHover { h in withAnimation(Motion.fast) { hovering = h } }
    }

    private var thumbnailButton: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let lifted = hovering && open != nil
        return Button {
            let event = NSApp.currentEvent?.type
            guard event != .rightMouseDown, event != .rightMouseUp else { return }
            open?()
        } label: {
            Color.clear.overlay {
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
            .shadow(color: .black.opacity(0.05), radius: 0.5, y: 0.5)
            .shadow(color: .black.opacity(lifted ? 0.10 : 0.06), radius: lifted ? 5 : 3, y: lifted ? 2 : 1)
            .shadow(color: .black.opacity(lifted ? 0.10 : 0.05), radius: lifted ? 18 : 12, y: lifted ? 8 : 6)
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .help(open == nil ? "\(title) was moved or deleted" : "Open \(title)")
        .accessibilityLabel(title)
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
