import SwiftUI
import WebKit
import XCTest

/// A document and the page its text is edited in (#1502): what a save asks
/// the page for, and what happens to edits it hasn't heard of. The files are
/// read and written through a real server.
@MainActor
final class EditorPageTests: XCTestCase {
    private var directory: URL!
    private var file: URL!
    private var host: ServerHost!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let web = directory.appendingPathComponent("web")
        let files = directory.appendingPathComponent("files")
        try FileManager.default.createDirectory(at: web, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: files, withIntermediateDirectories: true)
        try "<!doctype html>".write(to: web.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        file = files.appendingPathComponent("notes.txt")
        try "start\n".write(to: file, atomically: true, encoding: .utf8)
        host = try ServerHost(config: [
            "root_dir": files.path,
            "static_dir": web.path,
            "cookie_secret_file": directory.appendingPathComponent("cookie_secret").path,
            "port": 0,
        ])
    }

    override func tearDown() async throws {
        host.stop()
        try? FileManager.default.removeItem(at: directory)
    }

    private func loadedDocument() async throws -> EditorDocument {
        let endpoint = try XCTUnwrap(ServerEndpoint(serverURL: host.url))
        let document = EditorDocument(EditorRequest(path: "notes.txt"), local: { endpoint })
        await document.load()
        XCTAssertTrue(document.loaded, document.problem ?? "")
        return document
    }

    private func opened() async throws -> (EditorDocument, StandInPage) {
        let document = try await loadedDocument()
        let page = StandInPage(document)
        document.attach(page: page)
        document.pageReady()
        XCTAssertEqual(page.text, "start\n")
        return (document, page)
    }

    private func onDisk() throws -> String {
        try String(contentsOf: file, encoding: .utf8)
    }

    /// Another program writes the file a minute later.
    private func writeOnDisk(_ text: String) throws {
        try text.write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.modificationDate: Date().addingTimeInterval(60)], ofItemAtPath: file.path)
    }

    func testASaveAsksThePageForTextItHasNotSent() async throws {
        let (document, page) = try await opened()
        page.type("typed")
        XCTAssertTrue(document.dirty)
        XCTAssertEqual(document.text, "start\n")

        let saved = await document.save()

        XCTAssertTrue(saved)
        XCTAssertFalse(document.dirty)
        XCTAssertEqual(try onDisk(), "start\ntyped")
    }

    func testLineEndingsReachTheDiskAsThePageGivesThem() async throws {
        let (document, page) = try await opened()
        page.type("\u{FEFF}a\r\nb\nc")

        let saved = await document.save()

        XCTAssertTrue(saved)
        XCTAssertEqual(try Data(contentsOf: file), Data("start\n\u{FEFF}a\r\nb\nc".utf8))
    }

    func testTypingDuringASaveStaysUnsaved() async throws {
        let (document, page) = try await opened()
        page.type("one ")
        page.afterAnswer = { [weak page] in
            page?.afterAnswer = nil
            page?.type("two")
        }

        let saved = await document.save()

        XCTAssertFalse(saved)
        XCTAssertTrue(document.dirty)
        XCTAssertEqual(try onDisk(), "start\none ")
        let again = await document.save()
        XCTAssertTrue(again)
        XCTAssertEqual(try onDisk(), "start\none two")
    }

    func testAPageThatDoesNotAnswerHasItsLastTextSavedAndSaysSo() async throws {
        let (document, page) = try await opened()
        document.pageTimeout = .milliseconds(50)
        page.type("sent ", send: true)
        page.type("unsent")
        page.answers = false

        let saved = await document.save()

        XCTAssertFalse(saved)
        XCTAssertTrue(document.dirty)
        XCTAssertEqual(try onDisk(), "start\nsent ")
        XCTAssertTrue(document.problem?.contains("didn’t answer") == true, document.problem ?? "nil")
    }

    /// An older text went to the disk, which may hold what is being renamed.
    func testARenamesSaveOfAnOlderTextIsUnsure() async throws {
        let (document, page) = try await opened()
        document.pageTimeout = .milliseconds(50)
        page.type("sent ", send: true)
        page.type("unsent")
        page.answers = false

        let came = await document.saveRenamed()

        XCTAssertEqual(came["saved"] as? Bool, false)
        XCTAssertEqual(came["unsure"] as? Bool, true)
        XCTAssertEqual(try onDisk(), "start\nsent ")
    }

    func testAPageThatDoesNotAnswerWithNothingNewerSavesCleanly() async throws {
        let (document, page) = try await opened()
        document.pageTimeout = .milliseconds(50)
        page.type("sent", send: true)
        page.answers = false

        let saved = await document.save()

        XCTAssertTrue(saved)
        XCTAssertNil(document.problem)
        XCTAssertEqual(try onDisk(), "start\nsent")
    }

    func testMessagesAboutAnEarlierTextAreIgnored() async throws {
        let (document, page) = try await opened()
        let earlier = page.generation
        await document.load()
        XCTAssertNotEqual(page.generation, earlier)

        document.edited(generation: earlier, revision: 4)
        document.received(EditorPageText(generation: earlier, revision: 4, text: "old"))

        XCTAssertFalse(document.dirty)
        XCTAssertEqual(document.text, "start\n")
    }

    func testAnUneditedPageTakesTheTextFromTheDisk() async throws {
        let (document, page) = try await opened()
        try writeOnDisk("theirs\n")

        await document.checkForChanges()

        XCTAssertEqual(page.text, "theirs\n")
        XCTAssertEqual(document.text, "theirs\n")
        XCTAssertFalse(document.dirty)
        page.type("mine")
        let saved = await document.save()
        XCTAssertTrue(saved)
        XCTAssertEqual(try onDisk(), "theirs\nmine")
    }

    /// The page was typed in, and the app hasn't heard yet: the reload is
    /// refused by the page and becomes a conflict.
    func testAReloadThePageRefusesKeepsTheTyping() async throws {
        let (document, page) = try await opened()
        try writeOnDisk("theirs\n")
        page.type("mine", tell: false)

        await document.checkForChanges()

        XCTAssertEqual(page.text, "start\nmine")
        XCTAssertTrue(document.dirty)
        XCTAssertTrue(document.changedOnDisk)
        let saved = await document.overwrite()
        XCTAssertTrue(saved)
        XCTAssertEqual(try onDisk(), "start\nmine")
    }

    /// A page that hangs while the file is read again: the document isn't
    /// blocked, and a late answer brings page and document back together.
    func testAReloadGivesUpOnAHungPageAndTakesItsLateAnswer() async throws {
        let (document, page) = try await opened()
        document.pageTimeout = .milliseconds(50)
        try writeOnDisk("theirs\n")
        page.holds = true

        await document.checkForChanges()
        XCTAssertEqual(page.held, 1)
        XCTAssertEqual(document.text, "start\n")
        await document.checkForChanges()
        XCTAssertEqual(page.held, 2, "the document can read again")

        page.release()

        XCTAssertEqual(page.text, "theirs\n")
        XCTAssertEqual(document.text, "theirs\n")
        XCTAssertFalse(document.dirty)
        page.type("mine", send: true)
        XCTAssertTrue(document.dirty, "the document hears the page")
        let saved = await document.save()
        XCTAssertTrue(saved)
        XCTAssertEqual(try onDisk(), "theirs\nmine")
    }

    func testAPageThatHangsDuringAReloadStillLetsItsTextBeSaved() async throws {
        let (document, page) = try await opened()
        document.pageTimeout = .milliseconds(50)
        try writeOnDisk("theirs\n")
        page.holds = true
        await document.checkForChanges()
        page.answers = false
        page.type("sent", send: true)

        let saved = await document.overwrite()

        XCTAssertTrue(saved)
        XCTAssertEqual(try onDisk(), "start\nsent")

        // The refusal comes after the save: it is no conflict any more.
        page.release()
        XCTAssertEqual(page.text, "start\nsent")
        XCTAssertFalse(document.dirty)
        XCTAssertFalse(document.changedOnDisk)
    }

    func testASaveOnAStoppedPageKeepsTryAgain() async throws {
        let (document, page) = try await opened()
        page.type("sent", send: true)
        document.pageStopped()
        let stopped = document.problem
        XCTAssertNotNil(stopped)

        let saved = await document.save()

        XCTAssertTrue(saved)
        XCTAssertEqual(document.problem, stopped)
        XCTAssertEqual(page.reloads, 0)
        await document.retry()
        XCTAssertEqual(page.reloads, 1)
        XCTAssertNil(document.problem)
    }

    func testTryAgainOnAStoppedPageRepeatsAFailedSaveToo() async throws {
        let (document, page) = try await opened()
        page.type("sent", send: true)
        document.pageStopped()
        let away = file.deletingLastPathComponent().appendingPathExtension("away")
        try FileManager.default.moveItem(at: file.deletingLastPathComponent(), to: away)
        // Save It Here Again, while its folder is gone too.
        let failed = await document.overwrite()
        XCTAssertFalse(failed)
        XCTAssertTrue(document.problem?.contains("could not be saved") == true, document.problem ?? "nil")
        try FileManager.default.moveItem(at: away, to: file.deletingLastPathComponent())

        await document.retry()

        XCTAssertEqual(page.reloads, 1)
        XCTAssertFalse(document.dirty)
        XCTAssertNil(document.problem)
        XCTAssertEqual(try onDisk(), "start\nsent")
    }

    func testAPageStartedAgainGetsTheLastTextAndStaysEdited() async throws {
        let (document, page) = try await opened()
        page.type("sent ", send: true)
        page.type("lost")

        page.restart()
        document.pageReady()

        XCTAssertEqual(page.text, "start\nsent ")
        XCTAssertTrue(document.dirty)
        XCTAssertNotNil(document.problem)
        await document.retry()
        XCTAssertFalse(document.dirty)
        XCTAssertNil(document.problem)
        XCTAssertEqual(try onDisk(), "start\nsent ")
    }

    func testAPageStartedAgainDuringASaveIsNotCalledSaved() async throws {
        let (document, page) = try await opened()
        page.type("sent ")
        page.afterAnswer = { [weak page, weak document] in
            page?.afterAnswer = nil
            page?.type("lost")
            page?.restart()
            document?.pageReady()
        }

        let saved = await document.save()

        XCTAssertFalse(saved)
        XCTAssertTrue(document.dirty)
        XCTAssertNotNil(document.problem)
        XCTAssertEqual(try onDisk(), "start\nsent ")
    }

    func testAFileMovedByAnotherProgramSaysSoAndIsSavedHereAgain() async throws {
        let (document, page) = try await opened()
        page.type("typed")
        let moved = file.deletingLastPathComponent().appendingPathComponent("moved.txt")
        try FileManager.default.moveItem(at: file, to: moved)

        await document.checkForChanges()
        XCTAssertTrue(document.missing)
        let saved = await document.save()
        XCTAssertFalse(saved, "Save doesn't make the file again unasked")
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        XCTAssertNil(document.problem)

        let again = await document.overwrite()
        XCTAssertTrue(again)
        XCTAssertFalse(document.missing)
        XCTAssertFalse(document.dirty)
        XCTAssertEqual(try onDisk(), "start\ntyped")
        XCTAssertEqual(try String(contentsOf: moved, encoding: .utf8), "start\n")
    }

    /// Its text is nowhere else, so closing asks, and Save there writes it.
    func testAMissingFileWithoutEditsIsUnsavedAndSaveWritesItAgain() async throws {
        let (document, _) = try await opened()
        XCTAssertTrue(document.closeQuestion.contains("the changes you made to “notes.txt”"))
        try FileManager.default.removeItem(at: file)
        await document.checkForChanges()

        XCTAssertTrue(document.dirty)
        XCTAssertTrue(document.closeQuestion.contains("save it again"), document.closeQuestion)
        let unasked = await document.save()
        XCTAssertFalse(unasked)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        let asked = await document.saveAsked()
        XCTAssertTrue(asked)
        XCTAssertFalse(document.dirty)
        XCTAssertEqual(try onDisk(), "start\n")
    }

    func testSaveOfAMissingFileLeavesAnotherThatTookItsPlace() async throws {
        let (document, page) = try await opened()
        page.type("typed")
        try FileManager.default.removeItem(at: file)
        await document.checkForChanges()
        XCTAssertTrue(document.missing)
        try writeOnDisk("theirs\n")

        let saved = await document.saveAsked()

        XCTAssertFalse(saved)
        XCTAssertTrue(document.changedOnDisk)
        XCTAssertEqual(try onDisk(), "theirs\n")
    }

    /// The bar says why, in place of what it said before.
    func testSaveOfAFileWhoseFolderIsGoneSaysWhy() async throws {
        let folder = file.deletingLastPathComponent().appendingPathComponent("moons")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try "io\n".write(to: folder.appendingPathComponent("io.txt"), atomically: true, encoding: .utf8)
        let endpoint = try XCTUnwrap(ServerEndpoint(serverURL: host.url))
        let document = EditorDocument(EditorRequest(path: "moons/io.txt"), local: { endpoint })
        await document.load()
        try FileManager.default.removeItem(at: folder)
        await document.checkForChanges()
        XCTAssertTrue(document.missing)
        let before = document.missingNotice

        let saved = await document.saveAsked()

        XCTAssertFalse(saved)
        XCTAssertTrue(document.dirty)
        XCTAssertNotEqual(document.missingNotice, before)
        XCTAssertTrue(document.missingNotice.contains("could not be saved"), document.missingNotice)
    }

    func testASaveThatFindsTheFileGoneSaysSoBeforeItIsWrittenAgain() async throws {
        let (document, page) = try await opened()
        page.type("typed")
        try FileManager.default.removeItem(at: file)

        let first = await document.saveAsked()
        XCTAssertFalse(first)
        XCTAssertTrue(document.missing)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        let second = await document.saveAsked()
        XCTAssertTrue(second)
        XCTAssertEqual(try onDisk(), "start\ntyped")
    }

    func testUndoneBackToTheFilesTextIsSaved() async throws {
        let (document, page) = try await opened()
        page.become("start\nmore\n")
        XCTAssertTrue(document.dirty)
        page.become("start\n")
        XCTAssertFalse(document.dirty)

        page.become("start\nmore\n")
        let saved = await document.save()
        XCTAssertTrue(saved)
        page.become("start\n")
        XCTAssertTrue(document.dirty, "The file has the longer text now")
        page.become("start\nmore\n")
        XCTAssertFalse(document.dirty)
        // Two spellings of one letter are two texts.
        page.become("start\nm\u{F6}\n")
        _ = await document.save()
        page.become("start\nmo\u{308}\n")
        XCTAssertTrue(document.dirty)
    }

    func testUndoneDuringASaveOrAConflictStaysUnsaved() async throws {
        let (document, page) = try await opened()
        page.become("start\nmore\n")
        page.afterAnswer = { [weak page] in
            page?.afterAnswer = nil
            // Once the save has the longer text.
            Task { @MainActor in page?.become("start\n") }
        }
        _ = await document.save()
        XCTAssertTrue(document.dirty, "The file got the longer text")
        XCTAssertEqual(try onDisk(), "start\nmore\n")

        try writeOnDisk("theirs\n")
        await document.checkForChanges()
        XCTAssertTrue(document.changedOnDisk)
        page.become("start\nmore\n")
        XCTAssertTrue(document.dirty)
    }

    func testAFileThatCantBeWrittenIsReadOnlyUntilItCan() async throws {
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: file.path)
        let (document, page) = try await opened()
        XCTAssertTrue(document.readOnly)
        XCTAssertTrue(page.readOnly)

        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
        await document.checkForChanges()
        XCTAssertFalse(document.readOnly)
        XCTAssertFalse(page.readOnly)

        // Locked with edits here, which can still be changed or copied.
        page.type("typed")
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: file.path)
        await document.checkForChanges()
        XCTAssertFalse(page.readOnly)
        document.discardEdits()
        await document.checkForChanges()
        XCTAssertTrue(page.readOnly)
    }

    func testAFileThatIsBackIsNoLongerMissing() async throws {
        let (document, _) = try await opened()
        try FileManager.default.removeItem(at: file)
        await document.checkForChanges()
        XCTAssertTrue(document.missing)
        document.pageStopped()
        XCTAssertTrue(document.missingNotice.contains("outside Ganymede"), "not the stopped page's notice")
        await document.retry()

        try writeOnDisk("theirs\n")
        await document.checkForChanges()
        XCTAssertFalse(document.missing)
        XCTAssertEqual(document.text, "theirs\n")
    }

    func testAMachineThatIsNotMountedDoesNotMakeItsFileMissing() {
        XCTAssertTrue(TextFileClient.Failure(message: "The file no longer exists.", status: 404).fileGone)
        XCTAssertFalse(TextFileClient.Failure(message: "No machine \"m\" is mounted", status: 404).fileGone)
        XCTAssertTrue(TextFileClient.Failure(message: "No machine logs.txt: no such file", status: 404).fileGone)
        XCTAssertFalse(TextFileClient.Failure(message: "The file changed on disk.", status: 409).fileGone)
    }

    #if os(macOS)
    func testSaveAllSavesTheOthersWhenOneFails() async throws {
        let (gone, page) = try await opened()
        page.type("typed")
        let other = file.deletingLastPathComponent().appendingPathComponent("other.txt")
        try "other\n".write(to: other, atomically: true, encoding: .utf8)
        let endpoint = try XCTUnwrap(ServerEndpoint(serverURL: host.url))
        let second = EditorDocument(EditorRequest(path: "other.txt"), local: { endpoint })
        await second.load()
        second.edited("other typed\n")
        try FileManager.default.removeItem(at: file)

        let failed = await EditorDocument.saveAll([gone, second])

        XCTAssertIdentical(failed, gone)
        XCTAssertFalse(second.dirty)
        XCTAssertEqual(try String(contentsOf: other, encoding: .utf8), "other typed\n")
    }
    #endif

    #if os(macOS)
    /// Save in the prompts of a tab, a window and quitting.
    func testThePromptsSaveAMissingFileAgain() async throws {
        let (document, _) = try await opened()
        let saves: [@MainActor () async -> Bool] = [
            { await WorkspaceTabController.UnsavedDocument.editor(sessionID: UUID(), document: document).save() },
            { await EditorDocument.saveAll([document]) == nil },
        ]
        for save in saves {
            try FileManager.default.removeItem(at: file)
            await document.checkForChanges()
            XCTAssertTrue(document.missing)
            XCTAssertTrue(document.closeWarning.contains("Its text"), document.closeWarning)
            let saved = await save()
            XCTAssertTrue(saved)
            XCTAssertEqual(try onDisk(), "start\n")
        }
    }
    #endif

    func testDiscardedEditsStayDiscarded() async throws {
        let (document, page) = try await opened()
        page.type("unwanted")

        document.discardEdits()
        document.received(EditorPageText(generation: page.generation, revision: page.revision, text: page.text))

        XCTAssertFalse(document.dirty)
    }

    func testARenameReachesThePageAndCloseTearsItDown() async throws {
        let (document, page) = try await opened()

        document.relocate(to: "moons.py")
        XCTAssertEqual(page.name, "moons.py")

        document.close()
        XCTAssertTrue(page.closed)
        XCTAssertNil(document.page)
    }

    func testClosingAnIPadTabTearsItsPageDown() {
        let store = IPadTabStore(editorDocumentFactory: { EditorDocument($0, local: { nil }) })
        let id = store.openEditor(request: EditorRequest(path: "notes.txt"))
        guard let document = store.allEditorTabs.first(where: { $0.id == id })?.document else {
            return XCTFail("no editor tab")
        }
        let page = StandInPage(document)
        document.attach(page: page)

        store.closeTab(id)

        XCTAssertTrue(page.closed)
    }

    func testClosingTheOtherIPadTabsTearsTheirPagesDown() {
        let store = IPadTabStore(editorDocumentFactory: { EditorDocument($0, local: { nil }) })
        let ids = ["io.txt", "europa.txt"].map { store.openEditor(request: EditorRequest(path: $0)) }
        let pages = ids.map { id in
            let document = store.allEditorTabs.first { $0.id == id }!.document
            let page = StandInPage(document)
            document.attach(page: page)
            return page
        }

        store.closeOtherTabs(keeping: ids[1])

        XCTAssertTrue(pages[0].closed)
        XCTAssertFalse(pages[1].closed)
    }

    func testSaysWhenThePageCouldNotShowTheText() async throws {
        let document = try await loadedDocument()
        let page = StandInPage(document)
        page.shows = false
        document.attach(page: page)
        // Its process ended: it starts again, which isn't a failure.
        page.ready = false
        document.pageReady()
        XCTAssertNil(document.problem)

        page.ready = true
        document.pageReady()
        XCTAssertNotNil(document.problem)

        page.shows = true
        document.pageReady()
        XCTAssertNil(document.problem)
    }

    #if os(macOS)
    /// The real web view, with a small page standing in for `file.html`: the
    /// bundle's scheme, the messages and the calls. macOS only: on the iOS
    /// simulator these tests run in no app, where a web view may never load it.
    func testTheWebViewShowsTellsAndGivesItsText() async throws {
        let root = directory.appendingPathComponent("editor")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try """
        <!doctype html><script>
        let generation = 0, revision = 0, text = '';
        const post = message => window.webkit.messageHandlers.ganymedeFile.postMessage(message);
        window.__ganymedeFile = {
          set(content) {
            generation = content.generation; revision = 0; text = content.text;
            return { accepted: true, revision };
          },
          text: () => ({ generation, revision, text }),
          setName() {},
          setWrap() {},
          command() {
            text += 'typed'; revision += 1;
            post({ type: 'edited', generation, revision });
          },
        };
        post({ type: 'ready' });
        </script>
        """.write(to: root.appendingPathComponent("file.html"), atomically: true, encoding: .utf8)
        let document = try await loadedDocument()
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "EditorPageTests-\(UUID().uuidString)"))
        let page = FileEditorPage(document: document, root: root, defaults: defaults)
        document.attach(page: page)
        // A hidden tab is in no window, and a save there needs its text.
        XCTAssertEqual(page.webView.configuration.preferences.inactiveSchedulingPolicy, .none)
        defer { document.close() }
        try await waitUntil("the page is ready") { page.ready }

        page.command("undo")
        try await waitUntil("the edit is heard") { document.dirty }
        let saved = await document.save()

        XCTAssertTrue(saved)
        XCTAssertEqual(try onDisk(), "start\ntyped")
    }
    #endif

    private func waitUntil(_ what: String, _ condition: () -> Bool) async throws {
        // WebKit's processes can take over 20 s to start on GitHub's Macs.
        let deadline = ContinuousClock.now + .seconds(60)
        while !condition() {
            guard ContinuousClock.now < deadline else { return XCTFail("timed out: \(what)") }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    func testReadsThePagesMessages() {
        XCTAssertEqual(FilePageMessage(body: ["type": "ready"]), .ready)
        XCTAssertEqual(FilePageMessage(body: ["type": "save"]), .save)
        XCTAssertEqual(
            FilePageMessage(body: ["type": "edited", "generation": 2, "revision": 3]),
            .edited(generation: 2, revision: 3))
        XCTAssertEqual(
            FilePageMessage(body: ["type": "text", "generation": 2, "revision": 3, "text": "a"]),
            .text(EditorPageText(generation: 2, revision: 3, text: "a")))
        XCTAssertEqual(
            FilePageMessage(body: ["type": "history", "canUndo": true, "canRedo": false]),
            .history(canUndo: true, canRedo: false))
        XCTAssertEqual(
            FilePageMessage(body: ["type": "open", "path": "lib/m.py", "line": 3, "character": 2]),
            .open(path: "lib/m.py", at: EditorPosition(line: 3, character: 2)))
        XCTAssertEqual(FilePageMessage(body: ["type": "notice", "message": "a"]), .notice("a"))
        XCTAssertNil(FilePageMessage(body: ["type": "open", "path": "lib/m.py"]))
        XCTAssertNil(FilePageMessage(body: ["type": "text", "generation": 2]))
        XCTAssertNil(FilePageMessage(body: ["type": "other"]))
        XCTAssertNil(FilePageMessage(body: "ready"))
    }

    func testTheEditorFollowsTheCellsWrapSwitch() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "EditorPageTests-\(UUID().uuidString)"))
        func heard(_ wrap: Bool?, previous: Bool?) -> Bool {
            EditorSwitch.wrapCode.heard(wrap, previous: previous, defaults: defaults, center: NotificationCenter())
            return EditorSwitch.wrapCode.isOn(in: defaults)
        }
        XCTAssertFalse(heard(nil, previous: nil))
        XCTAssertTrue(heard(true, previous: nil))
        // Another notebook, never switched, says off.
        XCTAssertTrue(heard(false, previous: nil))
        XCTAssertTrue(heard(false, previous: false))
        XCTAssertFalse(heard(false, previous: true))
    }

    func testTheEditorFollowsTheCellsEmmetSwitchWhichStartsOn() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "EditorPageTests-\(UUID().uuidString)"))
        func heard(_ on: Bool?, previous: Bool?) -> Bool {
            EditorSwitch.emmetTab.heard(on, previous: previous, defaults: defaults, center: NotificationCenter())
            return EditorSwitch.emmetTab.isOn(in: defaults)
        }
        XCTAssertTrue(heard(nil, previous: nil))
        XCTAssertFalse(heard(false, previous: nil))
        // Another notebook, never switched, says on.
        XCTAssertFalse(heard(true, previous: nil))
        XCTAssertEqual(EditorSwitch.emmetTab.pageScript(in: defaults), "window.ganymedeEmmetTab = false;")
        XCTAssertFalse(EditorSwitch.wrapCode.isOn(in: defaults))
        XCTAssertTrue(heard(true, previous: false))
        XCTAssertEqual(
            EditorSwitch.emmetTab.updateScript(in: defaults),
            "window.ganymedeEmmetTab = true; window.__ganymedeFile?.setEmmetTab(true);")
    }

    func testTheEditorFollowsTheCellsTypeErrorsSwitchWhichStartsOn() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "EditorPageTests-\(UUID().uuidString)"))
        XCTAssertTrue(EditorSwitch.typeErrors.isOn(in: defaults))
        EditorSwitch.typeErrors.heard(false, previous: true, defaults: defaults, center: NotificationCenter())
        XCTAssertEqual(
            EditorSwitch.typeErrors.updateScript(in: defaults),
            "window.ganymedeTypeErrors = false; window.__ganymedeFile?.setTypeErrors(false);")
        XCTAssertTrue(EditorSwitch.emmetTab.isOn(in: defaults))
    }

    // MARK: Language servers (#1570)

    func testThePageIsToldOfASaveAndTheFilesPath() async throws {
        let (document, page) = try await opened()
        XCTAssertEqual(page.path, "notes.txt")
        XCTAssertEqual(page.saves, 0)
        page.type("typed")
        let saved = await document.save()
        XCTAssertTrue(saved)
        XCTAssertEqual(page.saves, 1)

        document.relocate(to: "/moved/notes.txt")
        XCTAssertEqual(page.path, "moved/notes.txt", "as the contents API writes it")
    }

    func testAPlaceWaitsForThePageToHaveTheText() async throws {
        let document = try await loadedDocument()
        let page = StandInPage(document)
        page.ready = false
        document.attach(page: page)
        document.reveal(EditorPosition(line: 0, character: 2))
        XCTAssertNil(page.place)

        page.ready = true
        document.pageReady()

        XCTAssertEqual(page.place, EditorPosition(line: 0, character: 2))
    }

    /// An editor of `path` with its page, as a view makes one.
    private func editor(of path: String) async throws -> (EditorDocument, StandInPage) {
        let endpoint = try XCTUnwrap(ServerEndpoint(serverURL: host.url))
        let document = EditorDocument(EditorRequest(path: path), local: { endpoint })
        await document.load()
        let page = StandInPage(document)
        document.attach(page: page)
        document.pageReady()
        return (document, page)
    }

    private func writeOther() throws {
        try "other\n".write(
            to: file.deletingLastPathComponent().appendingPathComponent("other.txt"),
            atomically: true, encoding: .utf8)
    }

    func testADefinitionOpensItsFileAtThePlace() async throws {
        let (document, page) = try await opened()
        try writeOther()
        let place = EditorPosition(line: 0, character: 3)
        var asked: [EditorRequest] = []

        // One not open yet, which the app then makes a document for.
        document.open("other.txt", at: place)
        EditorDocument.show(try XCTUnwrap(document.takeJump())) { asked.append($0) }
        XCTAssertNil(document.takeJump())
        XCTAssertEqual(asked, [EditorRequest(path: "other.txt")])
        let (other, otherPage) = try await editor(of: "other.txt")
        XCTAssertEqual(otherPage.place, place)

        // One that is open.
        other.open("notes.txt", at: place)
        EditorDocument.show(try XCTUnwrap(other.takeJump())) { asked.append($0) }
        XCTAssertEqual(asked.last, EditorRequest(path: "notes.txt"))
        XCTAssertEqual(page.place, place)

        // One whose screen went is open no more.
        other.leave()
        let next = EditorPosition(line: 0, character: 1)
        EditorDocument.show(EditorJump(request: EditorRequest(path: "other.txt"), position: next)) { _ in }
        XCTAssertEqual(otherPage.place, place)
        let (_, again) = try await editor(of: "other.txt")
        XCTAssertEqual(again.place, next)
    }

    func testADefinitionStaysInTheIPadWindowThatAskedForIt() async throws {
        let endpoint = try XCTUnwrap(ServerEndpoint(serverURL: host.url))
        let request = EditorRequest(path: "notes.txt")
        var pages: [StandInPage] = []
        for _ in 0..<2 {
            let store = IPadTabStore(editorDocumentFactory: { EditorDocument($0, local: { endpoint }) })
            let id = store.openEditor(request: request)
            // The first window has the file open, at its own place; in the
            // second it opens for the definition.
            if !pages.isEmpty { store.reveal(EditorPosition(line: 0, character: 3), in: request) }
            let document = try XCTUnwrap(store.allEditorTabs.first { $0.id == id }).document
            await document.load()
            let page = StandInPage(document)
            document.attach(page: page)
            document.pageReady()
            pages.append(page)
        }
        XCTAssertNil(pages[0].place)
        XCTAssertEqual(pages[1].place, EditorPosition(line: 0, character: 3))
    }

    func testAnotherFileTakesTheScreenOnlyOnceThisOneIsSaved() async throws {
        let (document, page) = try await opened()
        var shown = 0
        // A file that isn't there: only whether it is opened counts here.
        let jump = EditorJump(request: EditorRequest(path: "next.txt"), position: EditorPosition(line: 0, character: 0))
        await document.giveWay(to: jump) { _ in shown += 1 }
        XCTAssertEqual(shown, 1, "nothing to save")
        XCTAssertEqual(page.disconnects, 1)

        page.type("typed")
        await document.giveWay(to: jump) { _ in shown += 1 }
        XCTAssertEqual(shown, 2)
        XCTAssertEqual(try onDisk(), page.text)

        page.type(" more")
        try writeOnDisk("theirs\n")
        await document.giveWay(to: jump) { _ in shown += 1 }
        XCTAssertEqual(shown, 2, "the file changed on disk, so the edits aren't saved")
        XCTAssertTrue(document.changedOnDisk)
        XCTAssertTrue(document.dirty)
        XCTAssertEqual(page.disconnects, 2)
    }

    func testAFileDeletedOutsideKeepsTheScreenThatHasItsText() async throws {
        let (document, _) = try await opened()
        try FileManager.default.removeItem(at: file)
        await document.checkForChanges()
        XCTAssertTrue(document.missing)
        XCTAssertTrue(document.dirty)
        var shown = false
        await document.giveWay(
            to: EditorJump(request: EditorRequest(path: "next.txt"), position: EditorPosition(line: 0, character: 0))
        ) { _ in shown = true }
        XCTAssertFalse(shown)
        XCTAssertTrue(document.missing)
    }

    func testAMachinesDefinitionIsOnThatMachine() {
        let document = EditorDocument(EditorRequest(path: "a.py", machine: "m1"), local: { nil })
        document.open("lib/b.py", at: EditorPosition(line: 0, character: 0))
        XCTAssertEqual(document.takeJump()?.request, EditorRequest(path: "lib/b.py", machine: "m1"))
    }

    #if os(macOS)
    /// Shows `document` in a window as the app's views do.
    private func hosted(_ document: EditorDocument, follow: @escaping (EditorJump) -> Void) -> NSWindow {
        let window = NSWindow(
            contentRect: CGRect(x: 0, y: 0, width: 320, height: 240), styleMask: [.titled], backing: .buffered,
            defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: HostedEditor(document: document, follow: follow))
        window.layoutIfNeeded()
        return window
    }

    func testTheViewOpensADefinitionAndKeepsNoDocumentOnceItIsGone() async throws {
        weak var gone: EditorDocument?
        weak var page: FileEditorPage?
        var followed: [EditorJump] = []
        do {
            let document = EditorDocument(EditorRequest(path: "a.txt"), local: { nil })
            gone = document
            page = document.filePage()
            let window = hosted(document) { followed.append($0) }
            document.open("b.txt", at: EditorPosition(line: 2, character: 1))
            try await waitUntil("the definition is followed") { !followed.isEmpty }
            window.contentView = nil
        }
        XCTAssertEqual(
            followed, [EditorJump(request: EditorRequest(path: "b.txt"), position: EditorPosition(line: 2, character: 1))])
        try await waitUntil("the document and its page are freed") { gone == nil && page == nil }
    }

    func testAWindowOfOneFileEndsItsConnectionsAsItCloses() async throws {
        let (document, page) = try await opened()
        let windows = (0..<2).map { _ in
            NSWindow(
                contentRect: CGRect(x: 0, y: 0, width: 320, height: 240), styleMask: [.titled, .closable],
                backing: .buffered, defer: true)
        }
        for window in windows { window.isReleasedWhenClosed = false }
        document.attach(to: windows[0])
        windows[1].close()
        XCTAssertEqual(page.disconnects, 0)
        windows[0].close()
        XCTAssertEqual(page.disconnects, 1)
    }
    #endif
}

#if os(macOS)
/// Keeps its document as `EditorWindow` does, and follows jumps with a method
/// of its own.
private struct HostedEditor: View {
    @State var document: EditorDocument
    let follow: (EditorJump) -> Void

    var body: some View {
        FileEditorView(document: document)
            .editorJumps(of: document, follow: go)
    }

    private func go(_ jump: EditorJump) { follow(jump) }
}
#endif

/// Holds a text and counts its edits as `file.html` does.
@MainActor
final class StandInPage: EditorPage {
    private weak var document: EditorDocument?
    private(set) var generation = 0
    private(set) var revision = 0
    private(set) var text = ""
    private(set) var name = ""
    private(set) var path = ""
    private(set) var readOnly = false
    private(set) var saves = 0
    private(set) var disconnects = 0
    private(set) var place: EditorPosition?
    private(set) var closed = false
    var ready = true
    /// False for a page whose editor fails to show a text.
    var shows = true
    /// False for a page that is hung: it never replies.
    var answers = true
    /// True for a page that answers `show` only on `release()`.
    var holds = false
    private var waiting: [() -> Void] = []
    var held: Int { waiting.count }
    private(set) var reloads = 0
    /// Runs once the text has been given, as typing right after would.
    var afterAnswer: (() -> Void)?

    init(_ document: EditorDocument) {
        self.document = document
    }

    func show(_ content: EditorPageContent, reply: @escaping @MainActor (EditorPageShown?) -> Void) {
        if holds {
            waiting.append { [weak self] in self?.show(content, reply: reply) }
            return
        }
        guard shows else { return reply(nil) }
        if let after = content.unlessEditedAfter, revision > after {
            return reply(EditorPageShown(accepted: false, revision: revision))
        }
        generation = content.generation
        revision = 0
        text = content.text
        name = content.name
        path = content.path
        readOnly = content.readOnly
        reply(EditorPageShown(accepted: true, revision: 0))
    }

    func currentText(reply: @escaping @MainActor (EditorPageText?) -> Void) {
        guard answers else { return }
        reply(EditorPageText(generation: generation, revision: revision, text: text))
        afterAnswer?()
    }

    /// Answers what it held, in order.
    func release() {
        holds = false
        let held = waiting
        waiting = []
        for answer in held { answer() }
    }

    func setName(_ name: String, path: String) {
        self.name = name
        self.path = path
    }

    func setReadOnly(_ readOnly: Bool) { self.readOnly = readOnly }

    func saved() { saves += 1 }

    func reveal(_ position: EditorPosition) { place = position }

    func disconnect() { disconnects += 1 }

    func reload() { reloads += 1 }

    func close() { closed = true }

    /// Types `added`; `tell` posts `edited`, `send` posts `text` too.
    func type(_ added: String, tell: Bool = true, send: Bool = false) {
        text += added
        revision += 1
        if tell { document?.edited(generation: generation, revision: revision) }
        if send {
            document?.received(EditorPageText(generation: generation, revision: revision, text: text))
        }
    }

    /// The whole text becomes `text`, as undo and redo do, and is sent.
    func become(_ text: String) {
        self.text = text
        revision += 1
        document?.edited(generation: generation, revision: revision)
        document?.received(EditorPageText(generation: generation, revision: revision, text: text))
    }

    /// The process ended and the page loaded again, holding nothing.
    func restart() {
        generation = 0
        revision = 0
        text = ""
    }
}
