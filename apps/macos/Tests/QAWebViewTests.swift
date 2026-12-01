// swiftc -parse-as-library QAWebView.swift Tests/QAWebViewTests.swift -o /tmp/qa-webview-tests && /tmp/qa-webview-tests
import ObjectiveC
import WebKit

@main
struct QAWebViewTests {
    @MainActor static func main() {
        let view = WKWebView(frame: .zero)
        let getter = NSSelectorFromString("_windowOcclusionDetectionEnabled")
        let setter = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        guard let getMethod = class_getInstanceMethod(type(of: view), getter),
              let setMethod = class_getInstanceMethod(type(of: view), setter) else {
            print("FAIL WebKit occlusion accessors are unavailable")
            exit(EXIT_FAILURE)
        }
        typealias GetOcclusion = @convention(c) (AnyObject, Selector) -> ObjCBool
        typealias SetOcclusion = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        let isEnabled = unsafeBitCast(method_getImplementation(getMethod), to: GetOcclusion.self)
        let setEnabled = unsafeBitCast(method_getImplementation(setMethod), to: SetOcclusion.self)
        setEnabled(view, setter, true)
        precondition(isEnabled(view, getter).boolValue)
        QAWebView.keepAwake(view)
        precondition(!isEnabled(view, getter).boolValue)
        print("PASS a covered QA web view keeps occlusion detection disabled")
    }
}
