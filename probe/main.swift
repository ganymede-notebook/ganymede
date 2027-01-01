import AppKit
class Field: NSTextField {
    var overrides: Bool { true }
    var ended = false
    override func textDidEndEditing(_ n: Notification) { ended = true; print("  textDidEndEditing"); super.textDidEndEditing(n) }
    override func becomeFirstResponder() -> Bool {
        print("  becomeFirstResponder"); let b = super.becomeFirstResponder(); if b { stem() }; return b
    }
    override func selectText(_ s: Any?) { print("  selectText"); super.selectText(s); if overrides { stem() } }
    func stem() { guard !ended, let e = currentEditor() else { return }; e.selectedRange = NSRange(location: 0, length: 8) }
}
final class Without: Field { override var overrides: Bool { false } }
_ = NSApplication.shared
for f in [Field(string: "untitled.txt"), Without(string: "untitled.txt")] {
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200), styleMask: [.titled], backing: .buffered, defer: false)
    f.frame = NSRect(x: 10, y: 150, width: 260, height: 24)
    w.contentView!.addSubview(f)
    print(type(of: f), "focus:", w.makeFirstResponder(f), f.currentEditor()!.selectedRange)
    f.selectText(nil)
    print(type(of: f), "after selectText:", f.currentEditor()?.selectedRange as Any, "ended:", f.ended)
}
