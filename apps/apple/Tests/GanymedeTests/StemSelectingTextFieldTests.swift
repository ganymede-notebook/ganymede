#if os(macOS)
import AppKit
import XCTest

/// What the Mac's New Text File field selects (`StemSelectingTextField`, #1599).
final class StemSelectingTextFieldTests: XCTestCase {
    @MainActor
    private func field(_ text: String, stemLength: Int) -> (NSWindow, StemSelectingTextField) {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 200),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 400, height: 200))
        let field = StemSelectingTextField(string: text)
        field.frame = NSRect(x: 10, y: 150, width: 260, height: 24)
        field.stemLength = stemLength
        content.addSubview(field)
        window.contentView = content
        return (window, field)
    }

    @MainActor
    func testTheFirstFocusSelectsTheStem() throws {
        let (window, field) = field("untitled.txt", stemLength: 8)
        XCTAssertTrue(window.makeFirstResponder(field))
        let editor = try XCTUnwrap(field.currentEditor())
        XCTAssertEqual(editor.selectedRange, NSRange(location: 0, length: 8))
    }

    /// `selectText` with no focus change, so only the override selects.
    @MainActor
    func testSelectingTheTextBeforeAnyEditKeepsTheStem() throws {
        let (window, field) = field("untitled.txt", stemLength: 8)
        XCTAssertTrue(window.makeFirstResponder(field))
        field.selectText(nil)
        XCTAssertEqual(field.currentEditor()?.selectedRange, NSRange(location: 0, length: 8))
    }

    @MainActor
    func testAfterAnEditEndsTheWholeTextIsSelected() throws {
        let (window, field) = field("untitled.txt", stemLength: 8)
        XCTAssertTrue(window.makeFirstResponder(field))
        let editor = try XCTUnwrap(field.currentEditor() as? NSTextView)
        editor.insertText("meeting-notes.md", replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
        XCTAssertTrue(window.makeFirstResponder(nil))
        XCTAssertEqual(field.stringValue, "meeting-notes.md")

        XCTAssertTrue(window.makeFirstResponder(field))
        field.selectText(nil)
        XCTAssertEqual(field.currentEditor()?.selectedRange, NSRange(location: 0, length: 16))
    }

    @MainActor
    func testTheSelectionStopsAtTheEndOfAShorterText() throws {
        let (window, field) = field("a.md", stemLength: 8)
        XCTAssertTrue(window.makeFirstResponder(field))
        let editor = try XCTUnwrap(field.currentEditor())
        XCTAssertEqual(editor.selectedRange, NSRange(location: 0, length: 4))
    }
}
#endif
