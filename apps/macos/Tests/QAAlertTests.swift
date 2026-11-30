// swiftc -parse-as-library QAAlert.swift QAKey.swift Tests/QAAlertTests.swift -o /tmp/qa-alert-tests && /tmp/qa-alert-tests
import AppKit

@main
struct QAAlertTests {
    @MainActor static func main() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let alert = NSAlert()
        alert.messageText = "Remove Acme?"
        alert.informativeText = "Canvas stops syncing with Acme."
        let remove = alert.addButton(withTitle: "Remove")
        let cancel = alert.addButton(withTitle: "Cancel")
        alert.layout()

        let actions = Actions()
        remove.target = actions
        remove.action = #selector(Actions.remove)
        cancel.target = actions
        cancel.action = #selector(Actions.cancel)

        func press(_ key: String, _ modifiers: NSEvent.ModifierFlags = [], index: Int = 0) -> Bool {
            let event = QAKey.events(key, modifiers, windowNumber: alert.window.windowNumber)[index]
            return QAAlert.press(event, in: alert.window)
        }

        precondition(press("Return") && actions.chosen == "Remove")
        precondition(press("Escape") && actions.chosen == "Cancel")
        precondition(press("Enter") && actions.chosen == "Remove")
        precondition(!press("Return", [.command]) && !press("Return", index: 1) && !press("a"))
        remove.isEnabled = false
        precondition(!press("Return") && actions.chosen == "Remove")
        cancel.isHidden = true
        precondition(!press("Escape"))
        remove.isEnabled = true
        cancel.isHidden = false
        print("ok: offscreen alert Return and Enter confirm, Escape cancels, unrelated keys do not act")

        let image = QAAlert.capture(alert.window)!
        let rep = NSBitmapImageRep(cgImage: image)
        let colors = Set(stride(from: 0, to: rep.pixelsHigh, by: 2).flatMap { y in
            stride(from: 0, to: rep.pixelsWide, by: 2).compactMap { x in rep.colorAt(x: x, y: y) }
        })
        guard colors.count > 16, rep.colorAt(x: 0, y: 0)?.alphaComponent == 1 else {
            print("FAIL: alert capture needs visible controls and an opaque background")
            exit(1)
        }
        precondition(!alert.window.isVisible, "rendered without showing the alert")
        if CommandLine.arguments.count > 1 {
            try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
        }
        print("ok: offscreen alert capture contains drawn text and controls")
    }

    private final class Actions: NSObject {
        var chosen = ""
        @objc func remove() { chosen = "Remove" }
        @objc func cancel() { chosen = "Cancel" }
    }
}
