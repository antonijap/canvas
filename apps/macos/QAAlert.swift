import AppKit

@MainActor
enum QAAlert {
    /// An inactive app's event queue can discard a modal alert's key equivalent.
    static func press(_ event: NSEvent, in window: NSWindow) -> Bool {
        guard event.type == .keyDown,
              event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
              let key = event.charactersIgnoringModifiers, key == "\r" || key == "\u{1B}" else { return false }

        func button(in view: NSView) -> NSButton? {
            guard !view.isHidden else { return nil }
            if let button = view as? NSButton, button.isEnabled, button.keyEquivalent == key { return button }
            for child in view.subviews { if let match = button(in: child) { return match } }
            return nil
        }

        guard let content = window.contentView else { return false }
        let defaultButton = window.defaultButtonCell?.controlView as? NSButton
        let target = key == "\r" && defaultButton?.isEnabled == true && defaultButton?.isHiddenOrHasHiddenAncestor == false
            ? defaultButton : button(in: content)
        guard let target else { return false }
        target.performClick(nil)
        return true
    }

    /// Draw the native alert itself. A background alert can have an opaque but empty window-server image.
    static func capture(_ window: NSWindow) -> CGImage? {
        guard let content = window.contentView else { return nil }
        content.layoutSubtreeIfNeeded()
        guard let bitmap = content.bitmapImageRepForCachingDisplay(in: content.bounds) else { return nil }
        var background: CGColor?
        content.effectiveAppearance.performAsCurrentDrawingAppearance {
            background = NSColor.windowBackgroundColor.cgColor
            content.cacheDisplay(in: content.bounds, to: bitmap)
        }
        guard let image = bitmap.cgImage, let background,
              let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        // The alert's translucent material is absent when its views draw offscreen.
        let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.setFillColor(background)
        context.fill(bounds)
        context.draw(image, in: bounds)
        return context.makeImage()
    }
}
