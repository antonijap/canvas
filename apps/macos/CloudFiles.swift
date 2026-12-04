// The host lists every live file, including files this Mac has never opened.
import AppKit
import SwiftUI
import UniformTypeIdentifiers

private struct CloudFileItem: Identifiable {
    let id: String
    let name: String
    let updated: String?
    let canDelete: Bool?
}

struct CloudFilesView: View {
    /// Room above the grid for the cards' selection and shadows, inside the scroll view's clip.
    private static let bleed: CGFloat = 20
    @ObservedObject var model: CanvasModel
    let entry: CloudEntry
    @ObservedObject private var account = CloudAccount.shared
    @State private var files: [CloudFileItem] = []
    @ObservedObject private var home = HomeStore.shared
    @State private var key = ""
    @State private var renameItem: CloudFileItem?
    @State private var renameDraft = ""
    @State private var deleteItems: [CloudFileItem] = []
    @State private var selection = FileSelection()
    @State private var refreshVersion = 0
    @State private var role = "viewer"
    @State private var warning: String?
    @State private var loaded = false
    @State private var offline = false
    @State private var query = ""
    @State private var opening = false
    @State private var targeted = false

    private var canEdit: Bool { loaded && !offline && CloudFilesText.canEdit(role) }
    private func canDelete(_ item: CloudFileItem) -> Bool {
        canEdit && (item.canDelete ?? (role == "owner"))
    }
    private var busy: Bool { opening || account.busy.contains(entry.url) }
    private var visible: [CloudFileItem] {
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init)
        return files.filter { item in words.allSatisfy { item.name.localizedCaseInsensitiveContains($0) } }
    }

    static func read(_ model: CanvasModel, entry: CloudEntry, path: String) async -> [String: Any] {
        #if CANVAS_QA
        if path == "api/cloud/usage", let meter = QA.cloudUsage { return meter }
        #endif
        return await CloudAccount.get(model, path, query: [URLQueryItem(name: "cloud", value: entry.url)])
    }

    private func refresh() async {
        refreshVersion += 1
        let version = refreshVersion
        let j = await Self.read(model, entry: entry, path: "api/cloud/files")
        guard !Task.isCancelled, version == refreshVersion else { return }
        offline = j["files"] == nil
        if let rows = j["files"] as? [[String: Any]] {
            files = rows.compactMap { r in
                guard let id = r["id"] as? String, let name = r["name"] as? String else { return nil }
                return CloudFileItem(id: id, name: name, updated: r["updated_at"] as? String, canDelete: r["can_delete"] as? Bool)
            }
            role = j["role"] as? String ?? "viewer"
            key = j["key"] as? String ?? ""
        }
        loaded = true
        let usage = role == "owner" && !offline ? await Self.read(model, entry: entry, path: "api/cloud/usage") : [:]
        guard !Task.isCancelled, version == refreshVersion else { return }
        warning = CloudFilesText.warning(offline: offline, usage: usage)
    }

    private func settings() {
        account.selected = entry.id
        SettingsWindow.shared.show(model, tab: .cloud)
    }

    private func open(_ item: CloudFileItem) {
        opening = true
        Task {
            let (status, j) = await CloudAccount.post(model, "api/cloud/files/open", ["cloud": entry.url, "id": item.id])
            opening = false
            if status == 200, let file = j["file"] as? String {
                model.setCloudFileName(j["name"] as? String, for: file)
                model.open(file)
            } else { model.flash(CloudFilesText.problem(code: j["code"] as? String, fallback: "Could not open the Cloud file. Try again.")) }
        }
    }

    private func perform(_ action: String, item: CloudFileItem, with values: [String: Any] = [:]) {
        performAll(action, items: [item], with: values)
    }

    /// Runs one action on each file in turn, then lists the files again. Stops at the first failure.
    private func performAll(_ action: String, items: [CloudFileItem], with values: [String: Any] = [:]) {
        guard !busy, !offline, action == "download" || canEdit else { return }
        var items = items
        if action == "delete" {
            // Files someone else removed meanwhile drop out; the rest are still deleted.
            items = items.filter { item in files.first(where: { $0.id == item.id }).map(canDelete) ?? false }
            if items.isEmpty { model.flash("These files are no longer in this Cloud."); return }
        }
        guard !items.isEmpty else { return }
        opening = true
        Task {
            defer { opening = false }
            for item in items {
                var body = values
                body["cloud"] = entry.url
                body["id"] = item.id
                let (status, j) = await CloudAccount.post(model, "api/cloud/files/" + action, body)
                guard (200..<300).contains(status) else {
                    model.flash(CloudFilesText.problem(code: j["code"] as? String, fallback: "Could not complete the Cloud file action. Try again."))
                    if action != "download" { await refresh() }
                    return
                }
                if action == "download" {
                    model.flash("Local copy saved", level: "success")
                    return
                }
                let cached = (model.openFiles + home.recents.map(\.path)).filter {
                    guard let location = CloudFilePath($0) else { return false }
                    return location.key == key && location.id == item.id
                }
                if action == "delete" {
                    for file in Set(cached) { model.close(file); home.remove(file) }
                } else if action == "rename", let name = j["name"] as? String {
                    for file in Set(cached) { model.setCloudFileName(name, for: file) }
                }
            }
            await refresh()
        }
    }

    private func deleteAll(_ items: [CloudFileItem]) { performAll("delete", items: items) }

    /// What the menu and a drag act on: the whole selection when this card is in it, else this card.
    private func targets(_ item: CloudFileItem) -> [CloudFileItem] {
        let ids = selection.targets(item.id, order: visible.map(\.id))
        return ids.compactMap { id in files.first { $0.id == id } }
    }

    /// Esc, Return and Command A on the grid (main.swift).
    private func gridKey(_ key: FileGridKey) -> Bool {
        let order = visible.map(\.id)
        switch key {
        case .selectAll: selection.selectAll(order); return true
        case .clear:
            guard !selection.isEmpty else { return false }
            selection.clear()
            return true
        case .open:
            let items = selection.ordered(order).compactMap { id in files.first { $0.id == id } }
            guard let item = items.first, !busy, !offline else { return false }
            // A Cloud file opens through the host one at a time: the first, as a double-click would.
            open(item)
            return true
        }
    }

    @ViewBuilder private func fileMenu(_ item: CloudFileItem) -> some View {
        let targets = targets(item)
        let several = targets.count > 1
        let deletable = targets.filter(canDelete)
        Button("Open") { open(item) }.disabled(busy || offline || several)
        Button("Duplicate") { performAll("duplicate", items: targets) }.disabled(busy || !canEdit)
        Button("Rename") {
            renameDraft = item.name
            renameItem = item
        }.disabled(busy || !canEdit || several)
        Button("Copy Link") { model.copyDocumentLink(CanvasLink.cloudURL(key: key, id: item.id)) }.disabled(key.isEmpty || several)
        Button("Download a Local Copy") {
            let name = TabRename.name(item.name) ?? "Download.canvas"
            if let url = model.savePanel(title: "Download a Local Copy", name: name) {
                perform("download", item: item, with: ["target": url.path])
            }
        }.disabled(busy || offline || several)
        Button("Move to Local Files") { account.moveFilesToLocal(model, deletable.map(dragFile)) }
            .disabled(busy || deletable.isEmpty)
        Divider()
        Button("Delete", role: .destructive) { deleteItems = deletable }.disabled(busy || deletable.isEmpty)
    }

    private func dragFile(_ item: CloudFileItem) -> CloudFileDrag {
        CloudFileDrag(cloud: entry.url, id: item.id, name: item.name)
    }

    /// The picture Home took when this file was last open on this Mac (same store as Recents), if any.
    private func thumbnail(_ item: CloudFileItem) -> NSImage? {
        let cloud = key.isEmpty ? CloudFilePath.key(for: entry.url) : key
        let realHome = URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path
        guard home.thumbVersion >= 0 else { return nil }
        return home.thumbnail(CloudFilePath.cached(home: realHome, key: cloud, id: item.id))
    }

    private var revealedID: String? {
        guard let path = home.revealPath, let location = CloudFilePath(path),
              location.key == key, visible.contains(where: { $0.id == location.id }) else { return nil }
        return location.id
    }

    private func move(_ urls: [URL]) {
        guard !busy else { return }
        account.moveFiles(model, files: urls.map(\.path), to: entry)
    }

    private func pickFile() {
        let panel = NSOpenPanel()
        panel.title = "Move a file here"
        panel.prompt = "Move"
        panel.allowedContentTypes = [CanvasModel.canvasType]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.treatsFilePackagesAsDirectories = false
        if panel.runModal() == .OK, let url = panel.url { move([url]) }
    }

    private func drop(_ providers: [NSItemProvider]) -> Bool {
        guard !busy, !loaded || canEdit else { return false }
        return CanvasFileDrag.loadLocal(providers, then: move)
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text(HomeLogic.cloudName(entry)).font(Typography.display).lineLimit(1).frame(height: 22).foregroundStyle(Palette.fg).qaText(HomeLogic.cloudName(entry))
            Spacer(minLength: 8)
            if !files.isEmpty {
                SearchField(prompt: "Search files", text: $query, size: .header, font: Typography.label,
                            fill: Palette.field, accessibilityTitle: "Search Cloud files")
                    .frame(width: 180).qaID("cloud-files-search", label: "Search files")
            }
            if canEdit {
                FieldButton(title: "New file", symbol: "plus", style: .prominent) { account.newFile(model, in: entry) }
                    .disabled(busy).qaID("cloud-files-new", label: "New file")
            }
        }.frame(height: Metric.field)
    }

    private var empty: some View {
        let title = CloudFilesText.canEdit(role) ? "No files in \(HomeLogic.cloudName(entry)) yet" : "No files yet"
        let line = CloudFilesText.canEdit(role) ? "Files here open for everyone in this Cloud." : "Files show up here when an editor adds them."
        return EmptyState(title: title, line: line, titleID: "cloud-files-empty") {
            if canEdit {
                HStack(spacing: 8) {
                    FieldButton(title: "New file", symbol: "plus", style: .prominent) { account.newFile(model, in: entry) }
                        .disabled(busy).qaID("cloud-files-empty-new", label: "New file")
                    FieldButton(title: "Move a file here\u{2026}", symbol: "folder") { pickFile() }
                        .disabled(busy).qaID("cloud-files-move", label: "Move a file here")
                }
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            header
            if let warning {
                HStack(spacing: 12) {
                    Text(warning).font(Typography.label).foregroundStyle(CloudInk.warn).lineLimit(1).frame(height: 12)
                        .qaID("cloud-files-warning", label: warning)
                    Spacer(minLength: 0)
                    FieldButton(title: "Open Settings", symbol: nil) { settings() }
                        .qaID("cloud-files-settings", label: "Open Settings")
                }
            }
            if !loaded {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if files.isEmpty && !offline {
                empty
            } else if !files.isEmpty {
                ScrollViewReader { scroll in
                    let order = visible.map(\.id)
                    GeometryReader { viewport in
                    ScrollView {
                        VStack(spacing: 0) {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: HomeMetric.cardMin, maximum: HomeMetric.cardMax), spacing: HomeMetric.gap, alignment: .top)], alignment: .leading, spacing: 24) {
                            ForEach(visible) { item in
                                FileCard(title: item.name, thumbnail: thumbnail(item), open: { open(item) },
                                         selected: selection.contains(item.id),
                                         select: { mods in selection.click(item.id, order: order, shift: mods.contains(.shift), command: mods.contains(.command)) }) {
                                    let subtitle = CloudFilesText.edited(item.updated)
                                    Text(subtitle).font(Typography.label).fontWeight(.regular).foregroundStyle(Palette.mutedFg)
                                        .lineLimit(1).qaText(subtitle)
                                }
                                .modifier(FileCardDrag(provider: canDelete(item) && !busy ? {
                                    // A selected card drags every selected file this person may move.
                                    let moving = targets(item).filter(canDelete)
                                    return CanvasFileDrag.provider((moving.isEmpty ? [item] : moving).map(dragFile))
                                } : nil))
                                .disabled(busy).qaID("cloud-file", label: item.name)
                                .fileGridItem(item.id)
                                .contextMenu { fileMenu(item) }
                                .id(item.id)
                            }
                        }.padding(.bottom, HomeMetric.gutter)
                        if visible.isEmpty { EmptyState("No files match your search.", alignment: .center) }
                        }
                        // The scroll view reaches past the page's gutter so it does not cut the cards' shadows and
                        // selection at their sides and top; the grid keeps its place.
                        .padding(.horizontal, HomeMetric.gutter).padding(.top, Self.bleed)
                        .frame(maxWidth: .infinity, minHeight: viewport.size.height, alignment: .topLeading)
                        .fileGrid(selection: $selection, order: order, keys: gridKey)
                    }.scrollIndicators(.never)
                    }
                    .padding(.horizontal, -HomeMetric.gutter).padding(.top, -Self.bleed)
                    .task(id: revealedID) {
                        guard let id = revealedID else { return }
                        scroll.scrollTo(id, anchor: .center)
                        home.revealPath = nil
                    }
                }
            }
            if offline { Spacer(minLength: 0) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(targeted && !busy && (!loaded || canEdit) ? Palette.hover : Color.clear)
        .contentShape(Rectangle())
        .onDrop(of: [UTType.fileURL.identifier], isTargeted: $targeted, perform: drop)
        .alert("Rename File", isPresented: Binding(get: { renameItem != nil }, set: { if !$0 { renameItem = nil } }), presenting: renameItem) { item in
            TextField("Name", text: $renameDraft, prompt: Text("Name").foregroundStyle(Palette.placeholder))
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                let name = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                perform("rename", item: item, with: ["name": name])
            }
        }
        .alert(deleteItems.count > 1 ? "Delete Cloud Files" : "Delete Cloud File",
               isPresented: Binding(get: { !deleteItems.isEmpty }, set: { if !$0 { deleteItems = [] } }), presenting: deleteItems) { items in
            Button("Cancel", role: .cancel) {}
            Button("Delete", role: .destructive) { deleteAll(items) }
        } message: { items in
            Text(items.count == 1 ? "Delete \(items[0].name) from this Cloud for everyone?" : "Delete \(items.count) files from this Cloud for everyone?")
        }
        .task(id: entry.url) {
            loaded = false; files = []; role = "viewer"; warning = nil; query = ""; selection.clear()
            guard await account.waitListed(model, entry.url) else { loaded = true; offline = true; warning = "This Cloud is offline."; return }
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }
}
