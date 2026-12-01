import ObjectiveC
import WebKit

@MainActor
enum QAWebView {
    /// Covered QA windows still need their WebKit pages to draw.
    static func keepAwake(_ view: WKWebView) {
        let selector = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        guard let method = class_getInstanceMethod(type(of: view), selector) else { return }
        // The setter takes an Objective-C BOOL. NSObject.perform(_:with:) would pass a boxed object.
        typealias SetOcclusion = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        let set = unsafeBitCast(method_getImplementation(method), to: SetOcclusion.self)
        set(view, selector, false)
    }
}
