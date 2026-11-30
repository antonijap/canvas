// swiftc -parse-as-library ShellLogic.swift ImageFiles.swift Tests/ImageFilesTests.swift -o /tmp/image-files-tests
import Foundation

@main
struct ImageFilesTests {
    static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let first = root.appendingPathComponent("First.png")
        let second = root.appendingPathComponent("Second.jpg")
        let folder = root.appendingPathComponent("Folder.png")
        let pipe = root.appendingPathComponent("Pipe.png")
        let empty = root.appendingPathComponent("Empty.png")
        let replacement = root.appendingPathComponent("Replacement.png")
        try Data([1, 2, 3]).write(to: first)
        try Data([4, 5, 6]).write(to: second)
        try Data().write(to: empty)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        precondition(mkfifo(pipe.path, 0o600) == 0)
        try FileManager.default.createSymbolicLink(at: replacement, withDestinationURL: second)

        let batch = ImageFiles.arguments([folder, pipe, empty, replacement, first, second], batchLimit: 4)
        guard batch.map({ $0["name"] }) == ["First.png"], batch.first?["data"] == "AQID" else {
            print("FAIL: Finder reads must reject non-regular or empty files and cap the total bytes")
            exit(1)
        }
        print("PASS Finder reads reject invalid files and cap the total bytes")

        let cmd = await ImageFiles.forDrop([root.appendingPathComponent("Notes.txt"), first, second], firstOnly: true)
        precondition(cmd.map { $0["name"] } == ["First.png"] && cmd.first?["type"] == "image/png")
        precondition(ImageFiles.arguments([empty, second], firstOnly: true).isEmpty)
        print("PASS Cmd-drop reads only the first image")
    }
}
