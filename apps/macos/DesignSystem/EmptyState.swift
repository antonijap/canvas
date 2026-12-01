import SwiftUI

struct EmptyState<Actions: View>: View {
    var title: String? = nil
    let line: String
    var symbol: String? = nil
    var titleID: String? = nil
    var alignment: Alignment = .center
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        VStack(spacing: 14) {
            if let symbol {
                Image(systemName: symbol).font(.system(size: 28))
                    .foregroundStyle(Palette.mutedFg)
                    .accessibilityHidden(true)
            }
            if let title {
                let heading = Text(title).font(Typography.display).foregroundStyle(Palette.fg)
                    .lineLimit(1).frame(height: 22)
                if let titleID { heading.qaID(titleID, label: title) } else { heading }
            }
            Text(line).font(Typography.body).foregroundStyle(Palette.mutedFg)
                .lineLimit(1).truncationMode(.middle).qaText(line)
            if title != nil { actions().padding(.top, 6) }
        }
        .padding(12)
        .frame(maxWidth: .infinity, maxHeight: title == nil ? nil : .infinity, alignment: alignment)
    }
}

extension EmptyState where Actions == EmptyView {
    init(_ line: String, alignment: Alignment = .leading) {
        self.init(line: line, alignment: alignment, actions: { EmptyView() })
    }
}
