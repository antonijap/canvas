import Foundation

enum NumberFieldStyle: Equatable {
    case expression
    case tracking(fontSize: Double?)
    case scale
    case integer(step: Int)

    var commitsOnBlur: Bool { self != .scale }
    /// Arrow keys step the value. Not for scale: each step would scale again on top of the last.
    var arrowSteps: Bool { self != .scale }
    var scrubs: Bool {
        switch self {
        case .expression, .tracking: true
        case .scale, .integer: false
        }
    }

    var scrubMultiplier: Double {
        if case .tracking = self { return 0.1 }
        return 1
    }

    func parse(_ text: String, current: Double?, locale: Locale = .current) -> Double? {
        switch self {
        case .expression:
            NumericExpr.evaluate(text, current: current)
        case .tracking(let fontSize):
            FieldMath.tracking(text, current: current, fontSize: fontSize)
        case .scale:
            NumericExpr.evaluate(text.replacingOccurrences(of: "%", with: ""), current: current)
        case .integer:
            Self.parseInteger(text, locale: locale).map(Double.init)
        }
    }

    func stepped(from value: Double, by multiplier: Double) -> Double {
        let delta: Double
        switch self {
        case .integer(let step):
            let magnitude = max(1, (abs(multiplier) * Double(step)).rounded())
            delta = multiplier < 0 ? -magnitude : magnitude
        default:
            delta = multiplier * scrubMultiplier
        }
        return NumericExpr.clean(value + delta)
    }

    func format(_ value: Double, locale: Locale = .current) -> String {
        guard value.isFinite else { return "" }
        if case .integer = self, let integer = Int(exactly: value) {
            return integer.formatted(.number.locale(locale))
        }
        if value.rounded() == value { return abs(value) < 1e15 ? String(Int(value)) : String(format: "%.0f", value) }
        return String(format: "%.2f", value).replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression)
    }

    func formatForPaste(_ value: Double) -> String {
        if case .integer = self { return format(value) }
        let text = String(value)
        return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
    }

    func parsePaste(_ text: String, suffix: String, locale: Locale = .current) -> Double? {
        var trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !suffix.isEmpty && trimmed.hasSuffix(suffix) {
            trimmed = String(trimmed.dropLast(suffix.count)).trimmingCharacters(in: .whitespaces)
        }
        if case .integer = self { return Self.parseInteger(trimmed, locale: locale).map(Double.init) }
        guard let number = Double(trimmed), number.isFinite else { return nil }
        return number
    }

    private static func parseInteger(_ text: String, locale: Locale) -> Int? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return try? Int(trimmed, format: .number.locale(locale), lenient: false)
    }
}
