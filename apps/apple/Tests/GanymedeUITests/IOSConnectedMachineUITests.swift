#if os(iOS)
import XCTest

/// Connected-machine UI tests on iPad and iPhone Simulator (#855, #858, #868, #877)
/// backed by an external `ganymede serve` configured via UITEST_REMOTE_URL/TOKEN.
@MainActor
final class IOSConnectedMachineUITests: GanymedeUITestCase {
    /// For waits on a machine's notebook: a busy runner can take over 10 s for
    /// one accessibility lookup, so 30 s can leave room for only two checks (#1648).
    private let slow: TimeInterval = 90

    /// Set while the machine's server is stopped, so a failed test starts it again.
    private var stopped = false

    override func tearDownWithError() throws {
        if stopped { _ = try? RemoteTestConfig.controlServer("start") }
        try super.tearDownWithError()
    }

    func testConnectedMachineFilesTerminalsLinksAndDevicePrompts() throws {
        let remote = try RemoteTestConfig.fromEnvironment()
        let serveRoot = try XCTUnwrap(remote.rootDir, "UITEST_REMOTE_ROOT is required for fixture setup")

        try writeNotebook(
            relativePath: "sub/next.ipynb",
            in: serveRoot,
            cells: [codeCell("console.log('ios-machine-next');")],
            kernelName: "cdp-node",
            kernelDisplayName: "TypeScript (cdp-kernel, node)"
        )
        try writeNotebook(
            relativePath: "ios-links.ipynb",
            in: serveRoot,
            cells: [
                codeCell("""
                await jupyter.display(
                  jupyter.html`<p><a href="ganymede://open?path=sub/next.ipynb">OpenNext</a></p><p><a href="ganymede://run?path=sub/next.ipynb">RefusedRun</a></p>`
                );
                """),
            ],
            kernelName: "cdp-node",
            kernelDisplayName: "TypeScript (cdp-kernel, node)"
        )
        try writeTextFile(relativePath: "machine-note.txt", in: serveRoot, contents: "from remote machine")
        try writeNotebook(
            relativePath: "ios-device.ipynb",
            in: serveRoot,
            cells: [
                codeCell(Self.remoteDeviceCellHelper + "\n" + """
                try {
                  await invokeRemoteDevice("ui.alert", { message: "ios-remote-alert" });
                  console.log("IOS_DEVICE_OK");
                } catch (err) {
                  console.log("IOS_DEVICE_ERR:" + (err?.message || String(err)));
                }
                """),
            ],
            kernelName: "cdp-node",
            kernelDisplayName: "TypeScript (cdp-kernel, node)"
        )
        // The two notebooks the test runs (#1648).
        try remote.startKernel(forNotebook: "ios-device.ipynb")
        try remote.startKernel(forNotebook: "ios-links.ipynb")

        openMachine(remote)

        // Verify #855 connected machine text file opens cleanly.
        let noteRow = app.collectionViews["navigator-sidebar"].buttons
            .matching(NSPredicate(format: "label CONTAINS 'machine-note.txt'"))
            .firstMatch
        waitFor(noteRow, timeout: 25)
        noteRow.tap()
        let noteEditor = editorText
        waitFor(noteEditor, timeout: 15)
        closeEditor()

        // Verify #858 machine terminal menu (no Kernel Log tab on iPad panel).
        if isPad {
            let more = element("more-menu")
            waitFor(more, timeout: 10)
            more.tap()
            let toggle = app.buttons["Show Terminal Panel"].firstMatch
            waitFor(toggle, timeout: 5)
            toggle.tap()
            waitFor(element("bottom-panel"), timeout: 10)
            XCTAssertFalse(element("bottom-panel-tab-kernel-log").exists)
            element("bottom-panel-hide").tap()
        }

        // Verify #877 device off by default -> unavailable.
        let devRow = app.collectionViews["navigator-sidebar"].buttons
            .matching(NSPredicate(format: "label CONTAINS 'ios-device'"))
            .firstMatch
        waitFor(devRow, timeout: slow)
        devRow.tap()
        waitForNotebookOpen(timeout: slow)
        waitForTextInWebView("invokeRemoteDevice", timeout: slow)
        element("run-button").tap()
        waitForTextInWebView("IOS_DEVICE_ERR:unavailable", timeout: slow)

        // Verify #868 ganymede:// links & refusal alert.
        if !isPad {
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        let linksRow = app.collectionViews["navigator-sidebar"].buttons
            .matching(NSPredicate(format: "label CONTAINS 'ios-links'"))
            .firstMatch
        waitFor(linksRow, timeout: slow)
        linksRow.tap()
        waitForNotebookOpen(timeout: slow)
        waitForTextInWebView("jupyter.display", timeout: slow)
        element("run-button").tap()

        let web = selectedWebView(timeout: slow)
        waitFor(web.links["RefusedRun"], timeout: slow)
        web.links["RefusedRun"].tap()
        let refusedAlert = app.alerts.staticTexts.containing(
            NSPredicate(format: "label CONTAINS 'another computer'")
        ).firstMatch
        waitFor(refusedAlert, timeout: slow)
        app.alerts.buttons["OK"].firstMatch.tap()

        web.links["OpenNext"].tap()
        waitForTextInWebView("ios-machine-next", timeout: slow)
    }

    /// Rename and Delete in the iPad's sidebar act on the machine's file, and
    /// Delete asks first and says the file is gone for good (#1335).
    func testIPadSidebarRenamesAndDeletesTheMachinesFile() throws {
        try XCTSkipUnless(isPad, "iPad-only sidebar menu test")
        let remote = try RemoteTestConfig.fromEnvironment()
        let serveRoot = try XCTUnwrap(remote.rootDir, "UITEST_REMOTE_ROOT is required for fixture setup")
        let original = try writeTextFile(relativePath: "ios-rename-me.txt", in: serveRoot, contents: "rename me")
        let renamed = serveRoot.appendingPathComponent("ios-renamed.txt", isDirectory: false)
        try? FileManager.default.removeItem(at: renamed)
        defer {
            try? FileManager.default.removeItem(at: original)
            try? FileManager.default.removeItem(at: renamed)
        }
        openMachine(remote)

        chooseFromMenu("Rename…", of: sidebarFile("ios-rename-me.txt"))
        let field = app.alerts.textFields.firstMatch
        waitFor(field, timeout: 10)
        let old = field.value as? String ?? ""
        // At the end of the name: a tap in the middle leaves what follows it.
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count) + "ios-renamed.txt")
        XCTAssertEqual(field.value as? String, "ios-renamed.txt", "The new name")
        app.alerts.buttons["Rename"].firstMatch.tap()
        XCTAssertTrue(
            waitUntil(timeout: 15) { self.isFile(renamed) && !self.isFile(original) },
            "Rename renames the machine's file")
        XCTAssertEqual(try String(contentsOf: renamed, encoding: .utf8), "rename me")

        chooseFromMenu("Delete…", of: sidebarFile("ios-renamed.txt"))
        let warning = app.staticTexts
            .matching(NSPredicate(format: "label CONTAINS 'The machine deletes it for good.'")).firstMatch
        waitFor(warning, timeout: 10)
        XCTAssertTrue(isFile(renamed), "Delete asks before it deletes")
        app.buttons["Delete"].firstMatch.tap()
        XCTAssertTrue(waitUntil(timeout: 15) { !self.isFile(renamed) }, "Delete deletes the machine's file")
    }

    /// The open notebook of a machine whose server stops goes read-only with
    /// the banner; when the server is back, an edit reaches the machine's
    /// file (#1335).
    func testAStoppedMachinesNotebookIsReadOnlyAndTakesEditsWhenItsBack() throws {
        let remote = try RemoteTestConfig.fromEnvironment()
        let serveRoot = try XCTUnwrap(remote.rootDir, "UITEST_REMOTE_ROOT is required for fixture setup")
        let notebook = try writeNotebook(
            relativePath: "ios-offline.ipynb",
            in: serveRoot,
            cells: [codeCell("// ios-offline-cell")],
            kernelName: "cdp-node",
            kernelDisplayName: "TypeScript (cdp-kernel, node)"
        )
        openMachine(remote)
        // The sidebar shows a notebook without its extension.
        sidebarFile("ios-offline").tap()
        waitForNotebookOpen(timeout: 30)
        waitForTextInWebView("ios-offline-cell", timeout: 25)

        let web = selectedWebView(timeout: 25)
        // The iPad has Add Code Cell; the iPhone has one Add cell button,
        // named for where it adds.
        let addCell = web.buttons
            .matching(NSPredicate(format: "label IN %@", ["Add Code Cell", "Add Cell Below", "Add Cell at End"]))
            .firstMatch
        waitFor(addCell, timeout: 15)
        // A clean stop says the server isn't running; other drops, that
        // the machine went offline (#1383).
        let banner = app.webViews.staticTexts
            .containing(NSPredicate(
                format: "label CONTAINS %@ OR label CONTAINS %@",
                "Lab Server went offline", "Lab Server's server isn't running"
            )).firstMatch
        XCTAssertFalse(banner.exists, "No banner while the machine answers")

        try controlServer("stop")
        waitFor(banner, timeout: 45)
        XCTAssertTrue(waitUntil(timeout: 10) { !addCell.exists }, "The notebook is read-only: no button to add a cell")

        try controlServer("start")
        XCTAssertTrue(waitUntil(timeout: 60) { !banner.exists }, "The banner goes when the machine is back")
        XCTAssertTrue(waitUntil(timeout: 15) { self.isHittableNow(addCell) }, "The notebook takes edits again")
        let cell = web.textViews.firstMatch
        cell.tap()
        cell.typeText("IOS_EDIT_AFTER_RESTART")
        XCTAssertTrue(
            waitUntil(timeout: 30) { self.text(of: notebook).contains("IOS_EDIT_AFTER_RESTART") },
            "The edit reaches the machine's file")
    }

    /// An edit to a machine's text file is saved to the machine (#1335).
    func testAnEditToAMachinesTextFileIsSavedToTheMachine() throws {
        let remote = try RemoteTestConfig.fromEnvironment()
        let serveRoot = try XCTUnwrap(remote.rootDir, "UITEST_REMOTE_ROOT is required for fixture setup")
        let file = try writeTextFile(relativePath: "ios-edit-me.txt", in: serveRoot, contents: "from the machine")
        openMachine(remote)

        sidebarFile("ios-edit-me.txt").tap()
        let editor = editorText
        waitFor(editor, timeout: 15)
        XCTAssertTrue(
            waitUntil(timeout: 15) { (editor.value as? String ?? "").contains("from the machine") },
            "The editor shows the machine's file")
        editor.tap()
        editor.typeText("IOS_SAVED_EDIT")
        let save = element("editor-save-button")
        waitFor(save, timeout: 5)
        save.tap()
        XCTAssertTrue(
            waitUntil(timeout: 15) { self.text(of: file).contains("IOS_SAVED_EDIT") },
            "Save writes the edit to the machine's file")
        closeEditor()
    }

    // MARK: - Steps

    /// Launches with the machine connected and shows its files.
    private func openMachine(_ remote: RemoteTestConfig) {
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        launchApp(
            remoteURL: remote.url,
            remoteToken: remote.token,
            remoteName: "Lab Server"
        )
        waitFor(element("navigator-sidebar"), timeout: 30)

        // Switch to connected machine place (place-menu popup on iPad, inline row on iPhone).
        if isPad {
            let placeMenu = element("place-menu")
            waitFor(placeMenu, timeout: 15)
            placeMenu.tap()
            let machineMenuItem = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Lab Server'")).firstMatch
            waitFor(machineMenuItem, timeout: 10)
            machineMenuItem.tap()
        } else {
            let machineEntry = app.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS 'Lab Server' OR title CONTAINS 'Lab Server'"))
                .firstMatch
            waitFor(machineEntry, timeout: 15)
            machineEntry.tap()
        }
    }

    private func sidebarFile(_ name: String) -> XCUIElement {
        let row = app.collectionViews["navigator-sidebar"].buttons
            .matching(NSPredicate(format: "label CONTAINS %@", name))
            .firstMatch
        return waitFor(row, timeout: 25)
    }

    private func chooseFromMenu(_ item: String, of row: XCUIElement) {
        row.press(forDuration: 1.2)
        waitFor(app.buttons[item].firstMatch, timeout: 10).tap()
    }

    private func isFile(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }

    private func text(of url: URL) -> String { (try? String(contentsOf: url, encoding: .utf8)) ?? "" }

    private func controlServer(_ action: String) throws {
        XCTAssertEqual(try RemoteTestConfig.controlServer(action), 200, "run-uitests.sh didn't \(action) the server")
        stopped = action == "stop"
    }
}
#endif
