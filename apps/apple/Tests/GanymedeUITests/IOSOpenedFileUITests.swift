#if os(iOS)
import XCTest

/// A notebook opened from outside the app's folders (#1409), as Files hands
/// it over: it opens in a working copy, and a save reaches the original.
@MainActor
final class IOSOpenedFileUITests: GanymedeUITestCase {
    private static let crashReportQuestion = "Send crash reports to help fix Ganymede?"

    func testAnEditReachesTheOriginalOnIPadAndIPhone() throws {
        let elsewhere = FileManager.default.temporaryDirectory
            .appendingPathComponent("ganymede-elsewhere-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: elsewhere) }
        let original = try writeNotebook(
            relativePath: "outside.ipynb", in: elsewhere, cells: [codeCell("console.log('outside-cell');")])
        func cellCount() -> Int {
            guard let data = try? Data(contentsOf: original),
                  let notebook = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { return 0 }
            return (notebook["cells"] as? [Any])?.count ?? 0
        }

        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        // Unwatched, so only leaving the app writes back.
        launchApp(extraArguments: ["--uitest-no-opened-file-watch", "--uitest-open-file", original.path])
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("outside-cell", timeout: 25)

        let addCell = selectedWebView(timeout: 25).buttons
            .matching(NSPredicate(format: "label IN %@", ["Add Code Cell", "Add Cell Below", "Add Cell at End"]))
            .firstMatch
        waitFor(addCell, timeout: 15)
        addCell.tap()
        // Leaving the app saves the page, and the save is written back.
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(
            waitUntil(timeout: 30) { cellCount() == 2 },
            "The original never got the new cell")
    }

    func testAFileInTheServedFolderOpensThere() throws {
        let state = temporaryDirectory("state")
        let file = try writeNotebook(
            relativePath: "inside.ipynb", in: rootDir, cells: [codeCell("console.log('inside-cell');")])
        launchApp(extraArguments: ["--uitest-state", state.path, "--uitest-open-file", file.path])
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("inside-cell", timeout: 25)
        XCTAssertFalse(
            FileManager.default.fileExists(atPath: state.appendingPathComponent("Opened Files.json").path),
            "No working copy of a file the server already has")
        XCTAssertFalse(FileManager.default.fileExists(atPath: rootDir.appendingPathComponent("inside 2.ipynb").path))
    }

    func testAReadOnlyFileIsCopiedAndSaysSo() throws {
        let elsewhere = temporaryDirectory("readonly")
        let original = try writeNotebook(
            relativePath: "locked.ipynb", in: elsewhere, cells: [codeCell("console.log('locked-cell');")])
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: original.path)
        launchApp(extraArguments: ["--uitest-open-file", original.path])
        let alert = app.alerts["Opened Files"]
        waitFor(alert, timeout: 35)
        alert.buttons["OK"].tap()
        waitForTextInWebView("locked-cell", timeout: 35)
        XCTAssertTrue(FileManager.default.fileExists(atPath: rootDir.appendingPathComponent("locked.ipynb").path))
    }

    func testAnInboxFileIsMovedToTheAppFolder() throws {
        let inbox = rootDir.appendingPathComponent("Inbox", isDirectory: true)
        let handed = try writeNotebook(
            relativePath: "mail.ipynb", in: inbox, cells: [codeCell("console.log('mail-cell');")])
        launchApp(extraArguments: ["--uitest-open-file", handed.path])
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("mail-cell", timeout: 25)
        XCTAssertFalse(FileManager.default.fileExists(atPath: handed.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: rootDir.appendingPathComponent("mail.ipynb").path))
    }

    func testAFileOpensWhileTheAppRuns() throws {
        let elsewhere = temporaryDirectory("running")
        let original = try writeNotebook(
            relativePath: "later.ipynb", in: elsewhere, cells: [codeCell("console.log('later-cell');")])
        launchApp(extraArguments: ["--uitest-open-file-on-return", original.path])
        waitFor(app.webViews.firstMatch, timeout: 35)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 15) || app.wait(for: .runningBackgroundSuspended, timeout: 15))
        app.activate()
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("later-cell", timeout: 25)
    }

    /// A copy restored at the next launch, which nothing opened, is still
    /// written back.
    func testACopyRestoredAtLaunchStillReachesTheOriginal() throws {
        let elsewhere = temporaryDirectory("restored")
        let original = try writeNotebook(
            relativePath: "kept.ipynb", in: elsewhere, cells: [codeCell("console.log('kept-cell');")])
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        launchApp(extraArguments: ["--uitest-open-file", original.path])
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("kept-cell", timeout: 25)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(waitUntil(timeout: 15) {
            app.state == .runningBackground || app.state == .runningBackgroundSuspended
        })
        app.terminate()

        launchApp(keepState: true)
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("kept-cell", timeout: 25)
        let addCell = selectedWebView(timeout: 25).buttons
            .matching(NSPredicate(format: "label IN %@", ["Add Code Cell", "Add Cell Below", "Add Cell at End"]))
            .firstMatch
        waitFor(addCell, timeout: 15)
        addCell.tap()
        // The server saves by itself; the app stays in front.
        XCTAssertTrue(
            waitUntil(timeout: 30) {
                guard let data = try? Data(contentsOf: original),
                      let notebook = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                else { return false }
                return (notebook["cells"] as? [Any])?.count == 2
            },
            "The original never got the new cell")
    }

    /// The original changed elsewhere while the app was closed: the notebook
    /// reopened at launch shows that.
    func testAReopenedNotebookTakesAChangeOfItsOriginal() throws {
        let elsewhere = temporaryDirectory("changed")
        let original = try writeNotebook(
            relativePath: "changed.ipynb", in: elsewhere, cells: [codeCell("console.log('before-cell');")])
        launchApp(extraArguments: ["--uitest-open-file", original.path])
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("before-cell", timeout: 25)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(waitUntil(timeout: 15) {
            app.state == .runningBackground || app.state == .runningBackgroundSuspended
        })
        app.terminate()

        _ = try writeNotebook(
            relativePath: "changed.ipynb", in: elsewhere, cells: [codeCell("console.log('after-cell');")])
        launchApp(keepState: true)
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("after-cell", timeout: 25)
    }

    /// The crash report question, left unanswered at an earlier launch, is up
    /// while the file opens: the notebook is there once it is answered.
    func testAFileOpensUnderTheCrashReportQuestion() throws {
        let elsewhere = temporaryDirectory("asked")
        let original = try writeNotebook(
            relativePath: "asked.ipynb", in: elsewhere, cells: [codeCell("console.log('asked-cell');")])
        launchApp(extraArguments: ["--uitest-ask-crash-reports"])
        let question = app.alerts[Self.crashReportQuestion]
        waitFor(question, timeout: 35)
        app.terminate()

        launchApp(keepState: true, extraArguments: ["--uitest-ask-crash-reports", "--uitest-open-file", original.path])
        waitFor(question, timeout: 35)
        // Long enough for the file to open behind the question.
        XCTAssertFalse(waitUntil(timeout: 8) { !question.exists })
        question.buttons["Don't Send"].tap()
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("asked-cell", timeout: 25)
    }

    /// The same question over the notebook reopened at launch, also when an
    /// earlier launch ended with it unanswered.
    func testAReopenedNotebookShowsAfterTheCrashReportQuestion() throws {
        let elsewhere = temporaryDirectory("asked-reopen")
        let original = try writeNotebook(
            relativePath: "reopened.ipynb", in: elsewhere, cells: [codeCell("console.log('reopened-cell');")])
        launchApp(extraArguments: ["--uitest-ask-crash-reports", "--uitest-open-file", original.path])
        for _ in 1...2 {
            let question = app.alerts[Self.crashReportQuestion]
            waitFor(question, timeout: 35)
            // Long enough for the notebook to open behind the question.
            XCTAssertFalse(waitUntil(timeout: 8) { !question.exists })
            app.terminate()
            launchApp(keepState: true, extraArguments: ["--uitest-ask-crash-reports"])
        }
        let question = app.alerts[Self.crashReportQuestion]
        waitFor(question, timeout: 35)
        question.buttons["Don't Send"].tap()
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("reopened-cell", timeout: 25)
    }

    /// Privacy… closes the question without an answer: the notebook shows.
    func testAFileShowsAfterTheCrashReportQuestionsPrivacyPage() throws {
        let elsewhere = temporaryDirectory("asked-privacy")
        let original = try writeNotebook(
            relativePath: "privacy.ipynb", in: elsewhere, cells: [codeCell("console.log('privacy-cell');")])
        launchApp(extraArguments: ["--uitest-ask-crash-reports", "--uitest-open-file", original.path])
        let question = app.alerts[Self.crashReportQuestion]
        waitFor(question, timeout: 35)
        // Long enough for the file to open behind the question.
        XCTAssertFalse(waitUntil(timeout: 8) { !question.exists })
        question.buttons["Privacy…"].tap()
        // The app stays in front until Safari has a window, and Safari's first
        // start on a simulator has taken over 28 s.
        XCTAssertTrue(
            waitUntil(timeout: 90) { app.state != .runningForeground },
            "The privacy page never opened (question still up: \(question.exists))")
        app.activate()
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("privacy-cell", timeout: 25)
    }

    /// Only the app's start at launch says this.
    func testAnUnreadableListIsSaidAtLaunch() throws {
        let state = temporaryDirectory("state")
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
        try Data("not json".utf8).write(to: state.appendingPathComponent("Opened Files.json"))
        // Kept state, or the harness clears the folder at launch.
        launchApp(keepState: true, extraArguments: ["--uitest-state", state.path])
        let alert = app.alerts["Opened Files"]
        waitFor(alert, timeout: 35)
        XCTAssertTrue(alert.staticTexts
            .matching(NSPredicate(format: "label CONTAINS 'read its list of opened files'")).firstMatch.exists)
        alert.buttons["OK"].tap()
    }

    private func temporaryDirectory(_ name: String) -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ganymede-\(name)-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory
    }
}
#endif
