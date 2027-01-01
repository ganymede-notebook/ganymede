#if os(macOS)
import XCTest

/// The Mac Files sidebar's rows (#1200, from the by-hand checks of #787 and
/// #791): a click on a folder's name toggles it, the disclosure arrow still
/// does, a right-click opens the row's menu, and Up, Down, Right, Left and
/// Return act on the selected row without opening a file by accident.
///
/// The tree: `Alpha/` (holding `Beta/deep.ipynb` and `inner.ipynb`),
/// `top.ipynb` and `zeta.ipynb`. Folders list before files, so Down from
/// `Alpha` selects `Beta`, then `inner.ipynb`. The window opens `top.ipynb`;
/// `zeta.ipynb` stays closed until a key opens it.
@MainActor
final class MacFilesSidebarUITests: GanymedeUITestCase {
    /// `remoteURL` adds a machine, which needn't answer.
    private func openTree(remoteURL: String? = nil, top: String = "Top notebook prose") throws -> XCUIElement {
        try writeNotebook(relativePath: "top.ipynb", cells: [markdownCell(top)])
        try writeNotebook(relativePath: "zeta.ipynb", cells: [markdownCell("Zeta notebook prose")])
        try writeNotebook(relativePath: "Alpha/inner.ipynb", cells: [markdownCell("Inner notebook prose")])
        try writeNotebook(relativePath: "Alpha/Beta/deep.ipynb", cells: [markdownCell("Deep notebook prose")])
        launchApp(openPath: "top.ipynb", remoteURL: remoteURL, windowSize: "1000x700")
        waitForNotebookOpen(timeout: 30)
        waitForTextInWebView("Top notebook prose", timeout: 25)
        setSidebarVisible(true)
        let filesTab = element("sidebar-tab-files")
        if filesTab.exists { filesTab.click() }
        return waitFor(element("folder-sidebar"), timeout: 10)
    }

    /// Two clicks on one row closer together than the double-click interval
    /// would be a double click.
    private func pause() {
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
    }

    func testAFolderToggledByItsNameItsArrowAndItsMenu() throws {
        let sidebar = try openTree()
        let alpha = waitFor(sidebarRow("Alpha", in: sidebar), timeout: 10)
        let inner = sidebarRow("inner.ipynb", in: sidebar)
        XCTAssertFalse(inner.exists, "Alpha starts collapsed")

        // A click on the folder's name expands it; another collapses it.
        alpha.click()
        waitFor(inner, timeout: 5)
        pause()
        alpha.click()
        waitForDisappear(inner, timeout: 5)
        pause()

        // The disclosure arrow still toggles it. Alpha is the only folder at
        // the top, so the first arrow is its own.
        let arrow = waitFor(sidebar.disclosureTriangles.firstMatch, timeout: 5)
        arrow.click()
        waitFor(inner, timeout: 5)
        pause()
        sidebar.disclosureTriangles.firstMatch.click()
        waitForDisappear(inner, timeout: 5)
        pause()

        // A right-click opens the folder's menu, and a file's.
        alpha.rightClick()
        waitFor(app.menuItems["New Notebook Here"].firstMatch, timeout: 5)
        app.typeKey(.escape, modifierFlags: [])
        waitForDisappear(app.menuItems["New Notebook Here"].firstMatch, timeout: 5)
        XCTAssertFalse(inner.exists, "the right-click didn't toggle the folder")
        pause()
        let top = waitFor(sidebarRow("top.ipynb", in: sidebar), timeout: 5)
        top.rightClick()
        // Show in Finder is in no menu of the menu bar, so it is the row's.
        waitFor(app.menuItems["Show in Finder"].firstMatch, timeout: 5)
        app.typeKey(.escape, modifierFlags: [])
        waitForDisappear(app.menuItems["Show in Finder"].firstMatch, timeout: 5)
    }

    /// #1599: New Text File Here… selects `untitled`, so typing keeps
    /// `.txt`; the empty file opens in a tab of its own.
    func testNewTextFileHereMakesTheFileAndOpensIt() throws {
        let sidebar = try openTree()
        let alpha = waitFor(sidebarRow("Alpha", in: sidebar), timeout: 10)
        let tabs = elements("workspace-tab").count

        alpha.rightClick()
        waitFor(app.menuItems["New Text File Here…"].firstMatch, timeout: 5).click()
        let field = app.dialogs.textFields.firstMatch.exists
            ? app.dialogs.textFields.firstMatch : app.sheets.textFields.firstMatch
        waitFor(field, timeout: 5)
        app.typeText("notes")
        app.buttons["Create"].firstMatch.click()

        let made = rootDir.appendingPathComponent("Alpha/notes.txt")
        XCTAssertTrue(waitUntil(timeout: 15) { FileManager.default.fileExists(atPath: made.path) },
                      "Alpha/notes.txt is made")
        XCTAssertEqual(try Data(contentsOf: made), Data())
        XCTAssertTrue(waitUntil(timeout: 15) { self.elements("workspace-tab").count == tabs + 1 },
                      "it opens in a tab")
    }

    /// #1599: File > New Text File… makes the file in the sidebar's folder,
    /// and a data file opens in the text editor, not the data view: what is
    /// typed there saves to it.
    func testFileMenuNewTextFileOpensADataFileInTheEditor() throws {
        _ = try openTree()
        let tabs = elements("workspace-tab").count

        app.menuBars.menuBarItems["File"].click()
        let item = app.menuBars.menuBarItems["File"].menuItems["New Text File…"].firstMatch
        waitFor(item, timeout: 5)
        waitForEnabled(item, timeout: 5)
        item.click()
        let field = app.dialogs.textFields.firstMatch.exists
            ? app.dialogs.textFields.firstMatch : app.sheets.textFields.firstMatch
        waitFor(field, timeout: 5)
        field.typeKey("a", modifierFlags: .command)
        field.typeText("rows.csv")
        app.buttons["Create"].firstMatch.click()

        let made = rootDir.appendingPathComponent("rows.csv")
        XCTAssertTrue(waitUntil(timeout: 15) { FileManager.default.fileExists(atPath: made.path) },
                      "rows.csv is made")
        XCTAssertTrue(waitUntil(timeout: 15) { self.elements("workspace-tab").count == tabs + 1 },
                      "it opens in a tab")
        let editor = editorText
        waitFor(editor, timeout: 20)
        editor.click()
        app.typeText("moon,radius")
        app.typeKey("s", modifierFlags: .command)
        XCTAssertTrue(waitUntil(timeout: 15) { (try? String(contentsOf: made, encoding: .utf8)) == "moon,radius" },
                      "the editor saves the file")
    }

    /// #1599: a file made from the command palette, and one from the
    /// sidebar's background menu, show in the sidebar. With no notebook
    /// open, only the page's open message lists the folder again for the
    /// palette's.
    func testNewTextFileFromThePaletteAndTheSidebarsMenu() throws {
        launchApp(windowSize: "1000x700")
        if !element("navigator-sidebar").waitForExistence(timeout: 20) { setSidebarVisible(true) }
        let sidebar = waitFor(element("folder-sidebar"), timeout: 10)
        let web = app.webViews.descendants(matching: .any)
        let field = web.matching(
            NSPredicate(format: "label == 'Command' OR placeholderValue == 'Type a command'")
        ).firstMatch
        XCTAssertTrue(typeShortcut("p", modifierFlags: [.command, .shift], retries: 10) { field.exists },
                      "the palette's field")
        app.typeText("New Text File")
        waitFor(web.matching(NSPredicate(format: "title BEGINSWITH 'New Text File'")).firstMatch, timeout: 15)
        app.typeKey(XCUIKeyboardKey.return.rawValue, modifierFlags: [])
        waitFor(web.matching(NSPredicate(format: "value == 'untitled.txt'")).firstMatch, timeout: 10)
        app.typeText("palette-made\r")
        waitFor(sidebarRow("palette-made.txt", in: sidebar), timeout: 20)

        // Below the rows.
        sidebar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).rightClick()
        let items = app.menuItems.matching(NSPredicate(format: "title == 'New Text File…'"))
        XCTAssertTrue(waitUntil(timeout: 5) { items.allElementsBoundByIndex.contains { $0.isHittable } },
                      "the sidebar's menu has New Text File…")
        items.allElementsBoundByIndex.first { $0.isHittable }?.click()
        let name = app.dialogs.textFields.firstMatch.exists
            ? app.dialogs.textFields.firstMatch : app.sheets.textFields.firstMatch
        waitFor(name, timeout: 5)
        app.typeText("menu-made")
        app.buttons["Create"].firstMatch.click()
        waitFor(sidebarRow("menu-made.txt", in: sidebar), timeout: 20)
    }

    func testArrowKeysAndReturnActOnTheSelectedRow() throws {
        let sidebar = try openTree()
        let alpha = waitFor(sidebarRow("Alpha", in: sidebar), timeout: 10)
        let inner = sidebarRow("inner.ipynb", in: sidebar)
        let deep = sidebarRow("deep.ipynb", in: sidebar)
        let tabs = elements("workspace-tab").count

        // A click selects the folder and expands it; the list has the keys.
        alpha.click()
        waitFor(inner, timeout: 5)

        // ← collapses the selected folder, → expands it, → again changes
        // nothing (#787 step 2).
        app.typeKey(.leftArrow, modifierFlags: [])
        waitForDisappear(inner, timeout: 5)
        app.typeKey(.rightArrow, modifierFlags: [])
        waitFor(inner, timeout: 5)
        app.typeKey(.rightArrow, modifierFlags: [])
        pause()
        XCTAssertTrue(inner.exists, "→ on an expanded folder changes nothing")
        XCTAssertFalse(deep.exists, "→ on Alpha didn't expand Beta")

        // ↓ moves the selection to Beta: → expands Beta, not Alpha (#787
        // step 1), and ← collapses it again.
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.rightArrow, modifierFlags: [])
        waitFor(deep, timeout: 5)
        app.typeKey(.leftArrow, modifierFlags: [])
        waitForDisappear(deep, timeout: 5)

        // ↓ to inner.ipynb opens nothing (#787 step 1).
        app.typeKey(.downArrow, modifierFlags: [])
        pause()
        XCTAssertEqual(elements("workspace-tab").count, tabs, "↓ opened no tab")
        XCTAssertFalse(webText("Inner notebook prose").exists, "↓ opened no notebook")

        // ← on a notebook in a folder selects the folder; ← again collapses
        // it (#791 step 1).
        app.typeKey(.leftArrow, modifierFlags: [])
        pause()
        XCTAssertTrue(inner.exists, "the first ← only selected Alpha")
        app.typeKey(.leftArrow, modifierFlags: [])
        waitForDisappear(inner, timeout: 5)

        // ← on a collapsed folder at the top does nothing (#791 step 1).
        app.typeKey(.leftArrow, modifierFlags: [])
        pause()
        XCTAssertTrue(alpha.exists)
        XCTAssertFalse(inner.exists)

        // Return on a folder expands it, and again collapses it (#787 step 3).
        app.typeKey(.return, modifierFlags: [])
        waitFor(inner, timeout: 5)
        app.typeKey(.return, modifierFlags: [])
        waitForDisappear(inner, timeout: 5)

        // ↓ past Alpha selects top.ipynb, ↓ again zeta.ipynb; neither opens
        // (#787 step 1).
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.downArrow, modifierFlags: [])
        pause()
        XCTAssertEqual(elements("workspace-tab").count, tabs, "↓ opened no tab")
        XCTAssertFalse(webText("Zeta notebook prose").exists, "↓ opened no notebook")

        // ↑ moves the selection without opening a file either (#787 step
        // 1): up to Alpha, expand it, down to top.ipynb, then ↑ onto
        // inner.ipynb.
        app.typeKey(.upArrow, modifierFlags: [])
        app.typeKey(.upArrow, modifierFlags: [])
        app.typeKey(.rightArrow, modifierFlags: [])
        waitFor(inner, timeout: 5)
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.upArrow, modifierFlags: [])
        pause()
        XCTAssertEqual(elements("workspace-tab").count, tabs, "↑ opened no tab")
        XCTAssertFalse(webText("Inner notebook prose").exists, "↑ opened no notebook")

        // ← on a top-level notebook changes nothing (#791 step 2): Alpha
        // stays expanded, and the selection stays on zeta.ipynb, so Return
        // opens it (#787 step 3). Had ← moved the selection to Alpha,
        // Return would collapse Alpha; to top.ipynb, it would show the
        // notebook already open.
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.leftArrow, modifierFlags: [])
        pause()
        XCTAssertTrue(inner.exists, "← on zeta.ipynb didn't collapse Alpha")
        XCTAssertEqual(elements("workspace-tab").count, tabs)
        app.typeKey(.return, modifierFlags: [])
        waitForTextInWebView("Zeta notebook prose", timeout: 25)
    }

    /// The interface's text size in Settings › Appearance (#1451) reaches the
    /// open window's sidebar. At the largest size the texts in its tabs, the
    /// fields and the place menu are larger, everything stays inside it, and
    /// the row of tabs stops growing early. The tab strip follows it too. Use
    /// Default Size brings the first sizes back.
    func testTheSidebarFollowsItsTextSize() throws {
        try writeNotebook(relativePath: "A notebook with a very long name.ipynb", cells: [markdownCell("Long name")])
        // The place menu shows only beside another place, and the Find tab
        // lists the notebook's headings.
        let folder = try openTree(remoteURL: "http://127.0.0.1:9", top: "# A heading\n\nTop notebook prose")
        let row = { self.waitFor(self.sidebarRow("top.ipynb", in: folder), timeout: 5).frame.height }
        let rowHeight = row()
        let place = waitFor(element("place-menu"), timeout: 5).frame.height
        let tabs = element("sidebar-tab-running").frame.height
        XCTAssertGreaterThan(rowHeight, 0)
        let strip = { self.element("workspace-tab-strip").frame }
        let stripHeight = strip().height
        let plus = element("workspace-tab-new").frame.size
        let standard = try sidebarHeights()
        XCTAssertEqual(
            Set(standard.keys), ["files", "find", "results", "running", "journals", "recents", "reference"])
        XCTAssertTrue(
            standard["find"]?.keys.contains { $0.hasPrefix("A heading") } == true, "\(standard["find"] ?? [:])")
        // It ends on the Find tab; the row is in Files.
        waitFor(element("sidebar-tab-files"), timeout: 5).click()
        waitFor(folder, timeout: 10)

        let step = sizeStepper()
        // From 13 points to the largest, 32.
        for _ in 0..<19 { step.incrementArrows.firstMatch.click() }
        XCTAssertTrue(waitUntil(timeout: 5) { row() > rowHeight * 1.5 }, "rows kept their height, \(row())")
        app.typeKey("w", modifierFlags: .command)

        XCTAssertGreaterThan(element("place-menu").frame.height, place * 1.3, "the place menu")
        let tabsNow = element("sidebar-tab-running").frame.height
        XCTAssertGreaterThan(tabsNow, tabs, "the row of tabs")
        XCTAssertLessThan(tabsNow, tabs * 1.3, "the row of tabs grew past its limit")

        XCTAssertGreaterThan(strip().height, stripHeight * 1.2, "the tab strip grew")
        let largePlus = element("workspace-tab-new").frame.size
        XCTAssertGreaterThan(largePlus.width, plus.width * 1.2, "the + button grew")
        XCTAssertGreaterThan(largePlus.height, plus.height * 1.2, "the + button grew")
        for id in ["workspace-tab", "workspace-tab-new"] {
            let frame = element(id).frame
            XCTAssertGreaterThanOrEqual(frame.minY, strip().minY - 1, id)
            XCTAssertLessThanOrEqual(frame.maxY, strip().maxY + 1, id)
            XCTAssertLessThanOrEqual(frame.maxX, strip().maxX + 1, id)
        }

        let large = try sidebarHeights()
        for (tab, before) in standard {
            let after = try XCTUnwrap(large[tab])
            let shared = before.keys.filter { after[$0] != nil }
            XCTAssertFalse(shared.isEmpty, "\(tab): nothing to compare")
            for text in shared {
                XCTAssertGreaterThan(after[text] ?? 0, (before[text] ?? 0) * 1.2, "\(tab): \(text) kept its size")
            }
        }
        for header in ["Kernels", "Terminals"] {
            XCTAssertNotNil(
                large["running"]?.keys.first { $0.caseInsensitiveCompare(header) == .orderedSame },
                "\(header) in \(large["running"] ?? [:])")
        }

        waitFor(element("sidebar-tab-files"), timeout: 5).click()
        _ = sizeStepper()
        element("interface-text-size-default").click()
        XCTAssertTrue(waitUntil(timeout: 5) { abs(row() - rowHeight) < 1 }, "rows stayed large, \(row())")
        XCTAssertEqual(strip().height, stripHeight, accuracy: 1)
    }

    /// The heights of what each tab shows, by text: its list's texts, and the
    /// Find and Filter fields. Checks that every text in the sidebar is inside
    /// it. One snapshot a tab: the reference's list is long.
    private func sidebarHeights() throws -> [String: [String: CGFloat]] {
        var heights: [String: [String: CGFloat]] = [:]
        let lists = [
            "files": "folder-sidebar", "find": "outline-navigator", "running": "running-list",
            "recents": "recents-navigator", "reference": "reference-pages",
        ]
        for tab in ["files", "find", "running", "journals", "recents", "reference"] {
            waitFor(element("sidebar-tab-\(tab)"), timeout: 5).click()
            if let list = lists[tab] { waitFor(element(list), timeout: 15) }
            pause()
            let sidebar = try element("navigator-sidebar").snapshot()
            for text in Self.all(in: sidebar) where text.elementType == .staticText && text.frame.width > 0 {
                XCTAssertGreaterThanOrEqual(text.frame.minX, sidebar.frame.minX - 1, "\(tab): \(Self.name(text))")
                XCTAssertLessThanOrEqual(text.frame.maxX, sidebar.frame.maxX + 1, "\(tab): \(Self.name(text))")
            }
            if let list = lists[tab] {
                // A heading and a recent notebook are buttons, whose words
                // are the button's own.
                let types: [XCUIElement.ElementType] =
                    ["find", "recents"].contains(tab) ? [.staticText, .button] : [.staticText]
                for text in Self.all(in: try element(list).snapshot())
                where types.contains(text.elementType) && text.frame.height > 0 && !Self.name(text).isEmpty {
                    heights[tab, default: [:]][Self.name(text)] = text.frame.height
                }
            }
            if tab == "journals" {
                // None here: what it says instead, not the tab's own name.
                for text in Self.all(in: sidebar)
                where text.elementType == .staticText && Self.name(text) != "Journals"
                    && Self.name(text).localizedCaseInsensitiveContains("journals") {
                    heights[tab, default: [:]][Self.name(text)] = text.frame.height
                }
            }
            if let field = ["find": "find-field", "reference": "reference-filter"][tab] {
                heights[tab, default: [:]][field] = waitFor(element(field), timeout: 5).frame.height
            }
        }
        // The files Find lists, over the headings.
        element("sidebar-tab-find").click()
        let find = waitFor(element("find-field"), timeout: 5)
        find.click()
        find.typeText("top")
        let results = waitFor(element("find-results"), timeout: 10)
        XCTAssertTrue(waitUntil(timeout: 10) { self.sidebarRow("top.ipynb", in: results).exists }, "Find lists the file")
        for text in Self.all(in: try results.snapshot())
        where text.elementType == .staticText && text.frame.height > 0 && !Self.name(text).isEmpty {
            heights["results", default: [:]][Self.name(text)] = text.frame.height
        }
        find.typeKey("a", modifierFlags: .command)
        find.typeKey(.delete, modifierFlags: [])
        waitFor(element("outline-navigator"), timeout: 5)
        return heights
    }

    private static func all(in element: any XCUIElementSnapshot) -> [any XCUIElementSnapshot] {
        element.children.flatMap { [$0] + all(in: $0) }
    }

    /// A text's words: a Mac's static text has them as its value.
    private static func name(_ element: any XCUIElementSnapshot) -> String {
        element.label.isEmpty ? element.value as? String ?? "" : element.label
    }

    /// Settings › Appearance, scrolled to the interface's text size.
    private func sizeStepper() -> XCUIElement {
        app.typeKey(",", modifierFlags: .command)
        let window = app.windows.containing(.any, identifier: "interface-text-size").firstMatch
        let appearance = app.toolbars.buttons["Appearance"].firstMatch
        waitFor(appearance, timeout: 10).click()
        waitFor(window, timeout: 10)
        let stepper = window.steppers.matching(identifier: "interface-text-size").firstMatch
        waitFor(stepper, timeout: 5)
        for _ in 0..<20 where !isHittableNow(stepper) {
            window.scrollViews.firstMatch.scroll(byDeltaX: 0, deltaY: -120)
        }
        return stepper
    }
}
#endif
