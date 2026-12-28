#if os(iOS)
import XCTest

/// The iPhone's hardware keys reach the notebook in command mode, after a tap
/// on a cell, and not once its page waits behind the folder list or under a
/// sheet (ganymede#1273). `typeKey` on the simulator sends hardware keyboard events,
/// as a keyboard attached to an iPhone does.
@MainActor
final class IOSPhoneKeyDeliveryUITests: GanymedeUITestCase {
    private static let notebook = "phone-keys.ipynb"
    private static let prose = "Phone keys prose"
    private static let code = "phone-keys-code"

    /// The page's code cell editors: a cell A or B inserts is a code cell.
    private var editorCount: Int {
        selectedWebView(timeout: 2).textViews.count
    }

    private var list: XCUIElement { app.collectionViews["navigator-sidebar"] }

    private func openFromList() {
        let row = sidebarRow(Self.notebook, in: list)
        waitFor(row, timeout: 45)
        row.tap()
        waitForNotebookOpen(timeout: 40)
        waitFor(element("phone-bottom-bar"), timeout: 10)
        waitForTextInWebView(Self.prose, timeout: 30)
    }

    /// A tiny notebook, opened from the list, with its Markdown cell tapped:
    /// command mode, on that cell.
    private func openAndTapMarkdownCell(markdown: String? = nil) throws {
        try writeNotebook(
            relativePath: Self.notebook,
            cells: [markdownCell(markdown ?? Self.prose), codeCell("console.log('\(Self.code)');")])
        launchApp(extraArguments: ["--uitest-key-log"])
        openFromList()
        waitFor(webText(Self.prose), timeout: 10).tap()
        XCTAssertTrue(waitUntil(timeout: 10) { editorCount == 1 }, "one code cell's editor, not \(editorCount)")
    }

    /// Fails unless there are `count` editors, and still are once WebKit's
    /// late duplicate of a press (up to 2.2 s after it on CI, #1217) has had
    /// time to come.
    private func expectEditors(_ count: Int, _ message: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(
            waitUntil(timeout: 10) { editorCount == count },
            "\(message): \(editorCount) editors, not \(count)", file: file, line: line)
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        XCTAssertTrue(
            waitUntil(timeout: 5) { editorCount == count },
            "\(message), and only once: \(editorCount) editors, not \(count)", file: file, line: line)
    }

    /// B and A insert cells, X cuts one, K and J move between them, `?` and H
    /// open the shortcuts overlay, and ⌘. closes it as Esc does.
    func testPhoneCommandModeKeysReachThePage() throws {
        try XCTSkipIf(isPad, "iPhone-only keyboard test")
        try openAndTapMarkdownCell()

        app.typeKey("b", modifierFlags: [])
        expectEditors(2, "B inserts a cell below")
        app.typeKey("a", modifierFlags: [])
        expectEditors(3, "A inserts a cell above")
        app.typeKey("x", modifierFlags: [])
        expectEditors(2, "X cuts a cell")

        // Cells: the Markdown cell, B's (active), the code cell. K up to the
        // Markdown cell and X cuts it: its text goes.
        app.typeKey("k", modifierFlags: [])
        app.typeKey("x", modifierFlags: [])
        waitForDisappear(webText(Self.prose), timeout: 10)
        expectEditors(2, "X cut the Markdown cell K went to")
        // B's cell is active now; J down to the code cell, and X cuts it.
        app.typeKey("j", modifierFlags: [])
        app.typeKey("x", modifierFlags: [])
        waitForDisappear(webText(Self.code), timeout: 10)

        // Shift can be lost after a launch (#1218): a bare `/` does nothing
        // in command mode, so `?` is typed again until the overlay shows.
        let overlay = shortcutsOverlay
        XCTAssertFalse(overlay.exists)
        XCTAssertTrue(typeShortcut("?", modifierFlags: [], retries: 12) { overlay.exists })
        // ⌘. is Esc. ⌘ can be lost after a launch too: a bare `.` only goes
        // to the overlay's filter.
        XCTAssertTrue(typeShortcut(".", modifierFlags: .command, retries: 12) { !overlay.exists })
        app.typeKey("h", modifierFlags: [])
        waitFor(overlay, timeout: 10)
    }

    /// The page waits, running, behind the folder list: keys typed there
    /// leave its notebook alone.
    func testPhoneKeysOnTheFolderListLeaveTheNotebookAlone() throws {
        try XCTSkipIf(isPad, "iPhone-only folder list")
        try openAndTapMarkdownCell()
        // The tap gave the page the keyboard.
        app.typeKey("b", modifierFlags: [])
        expectEditors(2, "B inserts a cell below")
        // The Markdown cell active again, so an X that got through would cut it.
        waitFor(webText(Self.prose), timeout: 10).tap()
        RunLoop.current.run(until: Date().addingTimeInterval(1))

        app.navigationBars.buttons.element(boundBy: 0).tap()
        waitForDisappear(element("phone-bottom-bar"), timeout: 15)
        waitFor(sidebarRow(Self.notebook, in: list), timeout: 20)
        // X first: after B, it would only cut the cell B had inserted.
        app.typeKey("x", modifierFlags: [])
        app.typeKey("b", modifierFlags: [])
        RunLoop.current.run(until: Date().addingTimeInterval(4))

        openFromList()
        XCTAssertTrue(webText(Self.prose).exists, "X on the list cut the Markdown cell")
        expectEditors(2, "B on the list left the notebook alone")
    }

    /// The Outline sheet covers the notebook: keys typed over it leave the
    /// notebook alone.
    func testPhoneKeysOverTheOutlineSheetLeaveTheNotebookAlone() throws {
        try XCTSkipIf(isPad, "iPhone-only Outline sheet")
        try openAndTapMarkdownCell(markdown: "# \(Self.prose)")
        // The tap gave the page the keyboard.
        app.typeKey("b", modifierFlags: [])
        expectEditors(2, "B inserts a cell below")
        waitFor(webText(Self.prose), timeout: 10).tap()
        RunLoop.current.run(until: Date().addingTimeInterval(1))

        element("phone-outline-button").tap()
        let sheet = element("outline-sheet")
        waitFor(sheet, timeout: 10)
        let heading = sheet.buttons.containing(NSPredicate(format: "label CONTAINS %@", Self.prose)).firstMatch
        waitFor(heading, timeout: 10)
        app.typeKey("x", modifierFlags: [])
        app.typeKey("b", modifierFlags: [])
        RunLoop.current.run(until: Date().addingTimeInterval(4))

        // Goes to the heading, and closes the sheet.
        heading.tap()
        waitForDisappear(sheet, timeout: 10)
        waitFor(webText(Self.prose), timeout: 10)
        expectEditors(2, "X and B over the sheet left the notebook alone")
    }
}
#endif
