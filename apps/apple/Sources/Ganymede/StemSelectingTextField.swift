#if os(macOS)
import AppKit

/// A field that selects only its first `stemLength` UTF-16 units the first
/// time it has the keyboard; after that it selects as a text field does.
final class StemSelectingTextField: NSTextField {
    var stemLength = 0
    /// The keyboard has left the field once, as it does on Tab.
    private var hasEndedEditing = false

    override func textDidEndEditing(_ notification: Notification) {
        // Before `super`, which gives a Tab's focus back to this field.
        hasEndedEditing = true
        super.textDidEndEditing(notification)
    }

    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became { selectStem() }
        return became
    }

    override func selectText(_ sender: Any?) {
        super.selectText(sender)
        selectStem()
    }

    private func selectStem() {
        guard !hasEndedEditing, let editor = currentEditor() else { return }
        editor.selectedRange = NSRange(location: 0, length: min(stemLength, editor.string.utf16.count))
    }
}
#endif
