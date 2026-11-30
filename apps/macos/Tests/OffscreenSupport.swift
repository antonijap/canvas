// Symbols supplied by main.swift. Drawing tests never run the app's entry point.
import AppKit

let appVersion = "0"
let appCommit: String? = nil
let isQABuild = false
let serverScript = ""
let webHasFocus = false
func menuTarget(_ command: String) -> (target: AnyObject?, action: Selector, op: String?)? { nil }
func syncDragCommand() { preconditionFailure("An offscreen view cannot start a drag") }
func endDragCommand() { preconditionFailure("An offscreen view cannot end a drag") }
func resumeServerRestarts() { preconditionFailure("An offscreen view cannot restart a server") }

extension NSPasteboard.PasteboardType {
    static let canvasClipboard = Self("cc.getcanvas.canvas.clipboard")
}

@MainActor
func offscreenBitmap(_ view: NSView) throws -> NSBitmapImageRep {
    view.layoutSubtreeIfNeeded()
    guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
        throw CocoaError(.fileWriteUnknown)
    }
    view.cacheDisplay(in: view.bounds, to: bitmap)
    guard let image = bitmap.cgImage,
          let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw CocoaError(.fileWriteUnknown)
    }
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    guard let srgb = context.makeImage() else { throw CocoaError(.fileWriteUnknown) }
    return NSBitmapImageRep(cgImage: srgb)
}

func writeOffscreenPNG(_ bitmap: NSBitmapImageRep, to url: URL) throws {
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CocoaError(.fileWriteUnknown)
    }
    try png.write(to: url)
}

let port = 5199
func stopServerForQuit() -> Bool { preconditionFailure("An offscreen view cannot stop a server") }
func serverUp() -> Bool { preconditionFailure("An offscreen view cannot probe a server") }
