import Foundation

/// Finder and Place Image hand the page bytes and names, without local paths.
enum ImageFiles {
    static let fileLimit = 50 * 1024 * 1024
    private static let dropQueue = DispatchQueue(label: "canvas.image-drop", qos: .userInitiated)

    static func forDrop(_ urls: [URL], firstOnly: Bool) async -> [[String: String]] {
        await withCheckedContinuation { loaded in
            dropQueue.async { loaded.resume(returning: arguments(urls, firstOnly: firstOnly)) }
        }
    }

    static func arguments(_ urls: [URL], firstOnly: Bool = false, batchLimit: Int = fileLimit) -> [[String: String]] {
        let images = PasteImage.imageFiles(urls)
        var remaining = batchLimit
        var files: [[String: String]] = []
        for url in images.prefix(firstOnly ? 1 : images.count) {
            if remaining <= 0 { break }
            guard let data = read(url, limit: min(fileLimit, remaining)) else { continue }
            remaining -= data.count
            files.append(["name": url.lastPathComponent, "type": PasteImage.mime(url.pathExtension), "data": data.base64EncodedString()])
        }
        return files
    }

    private static func read(_ url: URL, limit: Int) -> Data? {
        // Check the open descriptor. A file can be replaced while the drop waits in the queue.
        let fd = url.withUnsafeFileSystemRepresentation { path in
            path.map { open($0, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC) } ?? -1
        }
        guard fd >= 0 else { return nil }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_size > 0, info.st_size <= limit,
              let data = try? file.read(upToCount: Int(info.st_size)), data.count == info.st_size else { return nil }
        return data
    }
}
