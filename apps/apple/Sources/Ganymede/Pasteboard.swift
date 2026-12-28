import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Puts `text` on the pasteboard.
func copyToPasteboard(_ text: String) {
    #if os(macOS)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    #else
    UIPasteboard.general.string = text
    #endif
}
