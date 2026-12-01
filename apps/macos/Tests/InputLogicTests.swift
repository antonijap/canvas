// swiftc -parse-as-library ShellLogic.swift DesignSystem/NumberFieldLogic.swift Tests/InputLogicTests.swift -o /tmp/canvas-input-tests
import Foundation

@main
struct InputLogicTests {
    static func main() {
        let scale = NumberFieldStyle.scale
        precondition(scale.parse("125 %", current: 100) == 125)
        precondition(scale.parse("+10%", current: 100) == 110)
        precondition(scale.parse("bad%", current: 100) == nil)
        precondition(!scale.commitsOnBlur && !scale.scrubs)
        precondition(scale.stepped(from: 100, by: -1) == 99)
        precondition(!scale.arrowSteps, "arrow keys must not scale again on every press")
        precondition(NumberFieldStyle.tracking(fontSize: 40).arrowSteps && NumberFieldStyle.integer(step: 1).arrowSteps)

        let tracking = NumberFieldStyle.tracking(fontSize: 40)
        precondition(tracking.parse("-2%", current: 0) == -0.8)
        precondition(tracking.parse("1px", current: 0) == 1)
        precondition(tracking.parse("+1px", current: 0.4) == 1.4)
        precondition(tracking.stepped(from: 0.4, by: 1) == 0.5)
        precondition(tracking.stepped(from: 0.4, by: 0.1) == 0.41)

        let integer = NumberFieldStyle.integer(step: 16)
        let locale = Locale(identifier: "en_US")
        precondition(integer.parse("1,024", current: 128, locale: locale) == 1024)
        precondition(integer.parse("12.5", current: 128, locale: locale) == 12)
        precondition(integer.parse("16*2", current: 128, locale: locale) == 16)
        precondition(integer.parse("Studio", current: 128, locale: locale) == nil)
        precondition(integer.parsePaste("1,024 MB", suffix: "MB", locale: locale) == 1024)
        precondition(integer.format(1024, locale: locale) == "1,024")
        precondition(integer.stepped(from: 128, by: 1) == 144)
        precondition(integer.stepped(from: 128, by: 0.1) == 130)
        precondition(NumberFieldStyle.expression.formatForPaste(12.345) == "12.345")
        precondition(NumberFieldStyle.expression.parse("+8", current: nil) == nil)
        precondition(NumberFieldStyle.expression.parse("(8+4)/2", current: nil) == 6)

        var draft = FieldDraft()
        draft.show("Studio", for: "first")
        precondition(draft.pending(nil, target: "first") == nil)
        precondition(draft.pending("Studio", target: "first") == nil)
        precondition(draft.pending("Studio draft", target: "first") == "Studio draft")
        precondition(draft.pending("Studio draft", target: "second") == nil)
        draft.show("Studio draft", for: "first")
        precondition(draft.pending("Studio draft", target: "first") == nil)
        print("PASS input parsing, stepping and draft identity")
    }
}
