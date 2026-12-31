import Foundation
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// The text a page holds, as `window.__ganymedeFile.text()` gives it.
/// `generation` is the document's number for the text it gave the page;
/// `revision` counts the edits made since.
struct EditorPageText: Equatable, Sendable {
    var generation: Int
    var revision: Int
    var text: String
}

/// What a document gives its page to show.
struct EditorPageContent: Equatable, Sendable {
    var text: String
    var name: String
    /// The file's contents path, for its language servers (#1570).
    var path: String
    var readOnly: Bool
    var generation: Int
    /// For a text read from the disk unasked: the page refuses it when its
    /// text was edited after this revision.
    var unlessEditedAfter: Int?
}

/// The page's answer to `EditorPage.show`.
struct EditorPageShown: Equatable, Sendable {
    var accepted: Bool
    var revision: Int
}

/// The editor page a document's text is edited in (#1502): `file.html` in a
/// web view (`FileEditorPage`), or a test's stand-in. It tells the document
/// of edits with `edited(generation:revision:)` and `received(_:)`, and of
/// being ready, at first and after its process ended, with `pageReady()`.
@MainActor
protocol EditorPage: AnyObject {
    /// Loaded, and its process running.
    var ready: Bool { get }
    /// Gives the page a text. `reply` gets nil when the page couldn't say.
    /// A page that isn't ready accepts: it is given the text once it is.
    func show(_ content: EditorPageContent, reply: @escaping @MainActor (EditorPageShown?) -> Void)
    /// The page's text now; nil when it holds none or can't say.
    func currentText(reply: @escaping @MainActor (EditorPageText?) -> Void)
    func setName(_ name: String, path: String)
    func setReadOnly(_ readOnly: Bool)
    /// The file was saved, which language servers are told.
    func saved()
    /// Puts the cursor at a place and shows it.
    func reveal(_ position: EditorPosition)
    /// Ends the page's connections; it stays on screen as its screen closes.
    func disconnect()
    /// Loads the page again, after it stopped too often to do so by itself.
    func reload()
    /// The document is closed: the page is torn down.
    func close()
}

/// One text file being edited (#122): its text as last loaded or saved,
/// whether it has unsaved edits, and whether the file changed on disk
/// since. Reads and writes go through `/api/contents`, on the app's own
/// server or a connected machine's mount (#855).
@MainActor
@Observable
final class EditorDocument {
    /// What this document opens: the file's path, and the machine whose it
    /// is (#855). Updated in place by `relocate(to:)` when renamed in the sidebar.
    private(set) var request: EditorRequest
    var path: String { request.path }
    /// The connected machine whose file this is; nil for this device's.
    var machine: String? { request.machine }
    /// The last text loaded or heard from the page, which owns the text in
    /// between.
    @ObservationIgnored private(set) var text = ""
    /// Bumped whenever `text` is replaced from the server.
    private(set) var generation = 0
    /// The page the text is edited in (#1502). It is the document's, not a
    /// view's, so cursor, scroll and undo outlive tab switches and moves.
    @ObservationIgnored private(set) var page: EditorPage?
    /// How long a save or a reload from disk waits for the page.
    @ObservationIgnored var pageTimeout: Duration = .seconds(2)
    /// The number of the text the page holds; messages about another are
    /// ignored.
    @ObservationIgnored private(set) var pageGeneration = 0
    /// The last number given to a text; a page may hold a newer one than
    /// `pageGeneration` while its answer is late.
    @ObservationIgnored private var lastGeneration = 0
    /// The page stopped too often and waits for Try Again.
    @ObservationIgnored private var stopped = false
    /// The newest edit the page has told of, and the one `text` holds.
    @ObservationIgnored private var edits = 0
    @ObservationIgnored private var held = 0
    private(set) var loaded = false
    /// The page's text isn't the file's.
    private var hasEdits = false
    /// Closing loses text: edits, or all of it when the file is gone.
    var dirty: Bool { hasEdits || missing }
    /// The server says the file can't be written.
    private(set) var readOnly = false
    /// Why the file could not be read or saved.
    private(set) var problem: String?
    /// The file changed on disk while there were unsaved edits.
    private(set) var changedOnDisk = false
    /// Another program moved, renamed or deleted the file: its text is only
    /// here until it is saved again (`overwrite()`).
    private(set) var missing = false
    /// What the editor says of a missing file: why it couldn't be saved
    /// again, once that was tried.
    var missingNotice: String {
        if failedSave, let problem { return problem }
        return "\(movedAway) Its text is still here."
    }
    private var movedAway: String { "“\(name)” was moved, renamed or deleted outside Ganymede." }
    /// What closing without a save comes to.
    var closeWarning: String {
        hasEdits ? "Your changes will be lost if you don’t save them." : "Its text will be lost if you don’t save it."
    }
    /// What is asked before the text goes.
    var closeQuestion: String {
        missing ? "\(movedAway) Do you want to save it again?"
            : "Do you want to save the changes you made to “\(name)”?"
    }
    /// What a language server had to say (#1570), until it is dismissed.
    var notice: String?
    /// The file and place a definition is at, until the view that shows this
    /// document, which knows where a file opens, takes it (`editorJumps`). No
    /// closure of the view's is kept here: it would hold this document.
    private(set) var jump: EditorJump?
    /// A rename in several files that waits for the person's answer (#1575).
    private(set) var renaming: EditorRename?
    @ObservationIgnored private var renameAnswer: CheckedContinuation<Bool, Never>?
    /// Where to put the cursor once the page has the text.
    @ObservationIgnored private var place: EditorPosition?
    /// Where to put it in a file about to be opened.
    private static var expected: EditorJump?
    @ObservationIgnored private var closed = false
    @ObservationIgnored private var lastModified: String?
    /// The text the file has, as last read or written; nil when nothing says.
    @ObservationIgnored private var onDisk: String?
    /// A read or write is under way; another waits for the next try.
    @ObservationIgnored private var busy = false
    /// What `problem` came from, so Try Again repeats it.
    @ObservationIgnored private var failedSave = false
    /// What the last save came to.
    private enum LastSave { case nothing, written, unsure }
    @ObservationIgnored private var lastSave = LastSave.nothing
    /// Counts saves and loads, so a poll answered before one is ignored.
    @ObservationIgnored private var changes = 0
    /// Where this device's server is, asked on every read and write so a
    /// restarted server's new address and token are picked up; the file's
    /// own server comes from it (`EditorRequest.endpoint(local:)`).
    @ObservationIgnored private let local: @MainActor () -> ServerEndpoint?
    @ObservationIgnored private let errorMessage: @MainActor (Error) -> String
    #if os(macOS)
    @ObservationIgnored private(set) weak var window: NSWindow?
    /// Background tabs stay attached to `window` for quit tracking while only
    /// the active tab drives `window.isDocumentEdited` and `window.representedURL` (#904).
    @ObservationIgnored var isActiveInWindow = true {
        didSet {
            guard isActiveInWindow != oldValue else { return }
            if isActiveInWindow { syncWindow() }
        }
    }
    @ObservationIgnored private var closeGuard: EditorCloseGuard?
    #endif
    /// Every open editor, for the prompt on quit and a place in an open file.
    private static let all = NSHashTable<EditorDocument>.weakObjects()

    init(
        _ request: EditorRequest,
        local: @escaping @MainActor () -> ServerEndpoint?,
        errorMessage: @escaping @MainActor (Error) -> String = { $0.localizedDescription }
    ) {
        self.request = request
        self.local = local
        self.errorMessage = errorMessage
        if let expected = Self.expected, expected.request == request {
            place = expected.position
            Self.expected = nil
        }
        Self.all.add(self)
    }

    var name: String {
        path.split(separator: "/").last.map(String.init) ?? path
    }

    private static let notShown = "The editor couldn’t show the file. Close it and open it again."

    private static let keptStopping = "The editor stopped several times while showing this file."

    /// The server the file is on.
    var endpoint: ServerEndpoint? { request.endpoint(local: local()) }

    /// The path as the contents API has it: the Mac's sidebar gives one with
    /// a slash before it.
    var contentsPath: String { String(path.drop { $0 == "/" }) }

    private var client: TextFileClient? {
        endpoint.map { TextFileClient(endpoint: $0, path: path) }
    }

    /// Why there is no client: the machine the request names isn't one the
    /// app knows (its id is malformed, or its path leaves the mount's
    /// root), which is not the same as no server at all (#855).
    private var unavailable: String {
        if machine != nil, local() != nil { return "This file's machine is not one the app knows." }
        return "Ganymede's server is not running."
    }

    /// Takes `page` as the one the text is edited in; it asks for the text
    /// with `pageReady()`.
    func attach(page: EditorPage) {
        self.page = page
    }

    /// Tears the page down, as the tab or screen that showed the file closes.
    func close() {
        closed = true
        page?.close()
        page = nil
    }

    /// The screen or window that showed the file goes, with an animation in
    /// which the text still shows.
    func leave() {
        closed = true
        page?.disconnect()
    }

    /// Asks for the file a definition is in, which is on this one's server, at
    /// `position`.
    func open(_ path: String, at position: EditorPosition) {
        // As this file's own path is written, so an open file is found.
        let path = self.path.hasPrefix("/") ? "/" + path : path
        jump = EditorJump(request: EditorRequest(path: path, machine: self.request.machine), position: position)
    }

    /// The place a definition is at, once.
    func takeJump() -> EditorJump? {
        defer { jump = nil }
        return jump
    }

    /// Lets the file of `jump` take this one's screen, once this one is saved;
    /// its text is nowhere else. The bar says why it couldn't be.
    func giveWay(to jump: EditorJump, opening: (EditorRequest) -> Void) async {
        guard await save() else { return }
        leave()
        Self.show(jump, opening: opening)
    }

    /// Opens the file of `jump` with `opening`, at its place, wherever it is
    /// open or else in a new editor. Not for an iPad's windows, which each
    /// have their own editor of a file (`IPadTabStore.reveal`).
    static func show(_ jump: EditorJump, opening: (EditorRequest) -> Void) {
        if let shown = all.allObjects.first(where: { $0.request == jump.request && !$0.closed }) {
            shown.reveal(jump.position)
        } else {
            expected = jump
        }
        opening(jump.request)
    }

    /// The person's answer to a rename in several files; no while another waits.
    func confirm(_ rename: EditorRename) async -> Bool {
        guard renaming == nil, !closed else { return false }
        return await withCheckedContinuation { answer in
            renameAnswer = answer
            renaming = rename
        }
    }

    func answerRename(_ yes: Bool) {
        renaming = nil
        renameAnswer?.resume(returning: yes)
        renameAnswer = nil
    }

    /// Saves the file for a rename the page made in it, and says what came of
    /// it as `app-rename.ts` takes it.
    func saveRenamed() async -> [String: Any] {
        let saved = await save()
        var answer: [String: Any] = [
            "saved": saved && lastSave == .written,
            // An older text was written, or nothing says whether this one was.
            "unsure": lastSave == .unsure || (!saved && lastSave == .written),
        ]
        if missing { answer["conflict"] = "deleted" } else if changedOnDisk { answer["conflict"] = "changed" }
        if failedSave, let problem { answer["problem"] = problem }
        return answer
    }

    /// Puts the cursor at `position`, now or once the page has the text.
    func reveal(_ position: EditorPosition) {
        guard loaded, let page, page.ready else {
            place = position
            return
        }
        page.reveal(position)
    }

    private func revealPlace() {
        guard let place, page?.ready == true else { return }
        self.place = nil
        page?.reveal(place)
    }

    /// The page is ready for a text: at first, and again after its process
    /// ended. It gets the last text the document has, and edits stay unsaved.
    func pageReady() {
        guard loaded else { return }
        if held < edits {
            problem = "The editor stopped and was started again. What you typed just before may be missing."
            failedSave = true
        } else if problem == Self.notShown {
            problem = nil
        }
        showText()
    }

    /// The page's process ended several times in a short while, so it isn't
    /// loaded again until the person asks.
    func pageStopped() {
        stopped = true
        problem = Self.keptStopping
        failedSave = false
    }

    /// A read or save went well: nothing to report but a stopped page.
    private func clearProblem() {
        problem = stopped ? Self.keptStopping : nil
        failedSave = false
    }

    /// The page's text was edited; the text follows.
    func edited(generation: Int, revision: Int) {
        guard generation == pageGeneration, revision > held else { return }
        edits = max(edits, revision)
        markDirty()
    }

    /// The page's text, sent after an edit or asked for.
    func received(_ sent: EditorPageText) {
        guard sent.generation == pageGeneration, sent.revision > held else { return }
        held = sent.revision
        edits = max(edits, sent.revision)
        text = sent.text
        // Undone back to what the file has. A save under way changes that,
        // and settles it itself; a conflict is the person's to settle.
        if !busy, !changedOnDisk, held == edits, let onDisk, Self.same(text, onDisk) {
            hasEdits = false
            syncWindow()
        } else {
            markDirty()
        }
    }

    /// Equal byte for byte; `==` takes two spellings of an accent for one.
    private static func same(_ a: String, _ b: String) -> Bool {
        a.utf8.count == b.utf8.count && a.utf8.elementsEqual(b.utf8)
    }

    /// An edit that made the text `text`, as `edited` and `received` do in
    /// one step; tests use it in place of a page.
    func edited(_ text: String) {
        self.text = text
        edits += 1
        held = edits
        markDirty()
    }

    /// Forgets the edits, for Don't Save: nothing the page still sends
    /// marks the file edited again.
    func discardEdits() {
        pageGeneration = nextGeneration()
        hasEdits = false
        missing = false
        syncWindow()
    }

    private func markDirty() {
        if !hasEdits { hasEdits = true }
        syncWindow()
    }

    private func content(generation: Int, unlessEditedAfter: Int? = nil) -> EditorPageContent {
        EditorPageContent(
            text: text, name: name, path: contentsPath, readOnly: readOnly, generation: generation,
            unlessEditedAfter: unlessEditedAfter)
    }

    private func nextGeneration() -> Int {
        lastGeneration += 1
        return lastGeneration
    }

    /// Gives the page `text`, whatever it holds.
    private func showText() {
        pageGeneration = nextGeneration()
        edits = 0
        held = 0
        page?.show(content(generation: pageGeneration)) { [weak self] shown in
            guard let self else { return }
            if shown?.accepted == true { return self.revealPlace() }
            // The page kept its old text, whose edits no longer count. One
            // whose process ended starts again and is given the text then.
            guard shown == nil, self.page?.ready == true else { return }
            self.problem = Self.notShown
        }
    }

    /// Asks for the page's text without waiting, as a tab moves windows.
    func takeTextInBackground() {
        Task { await takePageText() }
    }

    /// Asks the page for its text and takes it; false when it didn't answer
    /// within `pageTimeout`.
    @discardableResult
    private func takePageText() async -> Bool {
        guard let page else { return false }
        let timeout = pageTimeout
        return await withCheckedContinuation { continuation in
            let once = ResumeOnce(continuation)
            page.currentText { [weak self] sent in
                if let sent { self?.received(sent) }
                once.resume(sent != nil)
            }
            Task { @MainActor in
                try? await Task.sleep(for: timeout)
                once.resume(false)
            }
        }
    }

    /// Updates the file's path after a rename in the sidebar while keeping
    /// in-memory text and unsaved edits intact.
    func relocate(to newPath: String) {
        let next = EditorRequest(path: newPath, machine: request.machine)
        guard next != request else { return }
        request = next
        changes += 1
        missing = false
        page?.setName(name, path: contentsPath)
        syncWindow()
    }

    /// Reads the file, replacing any edits.
    func load() async {
        await read(keepingEdits: false)
    }

    /// Repeats what failed: the page, the save, or the read.
    func retry() async {
        if stopped {
            // A save that failed meanwhile has taken the bar, and Try Again
            // is for both.
            stopped = false
            problem = nil
            if failedSave { await save() }
            page?.reload()
        } else if failedSave {
            await save()
        } else {
            await read(keepingEdits: true)
        }
    }

    /// Reads the file. With `keepingEdits`, edits made before the answer
    /// arrives win: the file is marked as changed on disk instead.
    private func read(keepingEdits: Bool) async {
        guard let client else {
            problem = unavailable
            failedSave = false
            return
        }
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let snapshot = try await client.read()
            if keepingEdits, hasEdits {
                changedOnDisk = true
                return
            }
            if keepingEdits, loaded, page != nil {
                guard await takeUnlessEdited(snapshot) else { return }
            } else {
                take(snapshot)
            }
            clearProblem()
        } catch {
            problem = errorMessage(error)
            failedSave = false
        }
    }

    /// Saves the edits; false when they are still unsaved (`problem` or
    /// `changedOnDisk` says why). Refuses when the file changed on disk.
    @discardableResult
    func save() async -> Bool {
        await write(checking: true)
    }

    /// Save, as the person asks for it. That writes a file they were told is
    /// gone again, which a save the app makes by itself doesn't.
    @discardableResult
    func saveAsked() async -> Bool {
        await write(checking: true, again: missing)
    }

    /// Saves the edits over a file that changed on disk.
    @discardableResult
    func overwrite() async -> Bool {
        await write(checking: false)
    }

    /// `again` writes the file also when it isn't there.
    private func write(checking: Bool, again: Bool = false) async -> Bool {
        lastSave = .nothing
        var sent = false
        guard dirty else { return true }
        guard let client else {
            problem = unavailable
            failedSave = true
            return false
        }
        guard !busy else { return false }
        busy = true
        defer { busy = false }
        // The page has the newest text. If it doesn't answer, the last text
        // it sent is saved, and the file stays edited if that is older.
        let savingGeneration = pageGeneration
        let answered = await takePageText()
        let older = !answered && held < edits
        let saving = text
        let savingRevision = held
        do {
            var known = checking ? lastModified : nil
            if let expected = known {
                // jupyter_server ignores `last_modified` on a save, so look first.
                do {
                    let current = try await client.read(content: false)
                    if current.lastModified != expected {
                        changedOnDisk = true
                        return false
                    }
                } catch let failure as TextFileClient.Failure where again && failure.fileGone {
                    known = nil
                }
            }
            sent = true
            let snapshot = try await client.write(saving, lastModified: known)
            lastSave = .written
            onDisk = saving
            lastModified = snapshot.lastModified
            changes += 1
            changedOnDisk = false
            missing = false
            page?.saved()
            if older {
                problem = "The editor didn’t answer, so the last text it sent was saved. "
                    + "What you typed after that isn’t in the file."
                failedSave = true
                return false
            }
            // The page started again while the file was written: what it
            // held after `saving` is gone, and `pageReady` has said so.
            guard pageGeneration == savingGeneration else { return false }
            clearProblem()
            // Edits made while saving stay unsaved.
            if edits == savingRevision || (held == edits && Self.same(text, saving)) {
                hasEdits = false
            }
            syncWindow()
            return !dirty
        } catch let failure as TextFileClient.Failure where failure.conflict {
            changedOnDisk = true
            return false
        } catch let failure as TextFileClient.Failure where checking && !again && failure.fileGone {
            missing = true
            syncWindow()
            return false
        } catch {
            if sent, (error as? TextFileClient.Failure)?.unanswered ?? true {
                lastSave = .unsure
                onDisk = nil
            }
            problem = "The file could not be saved: " + errorMessage(error)
            failedSave = true
            return false
        }
    }

    /// Picks up a change on disk: reloads when there are no edits, else
    /// marks the conflict for the user to settle.
    func checkForChanges() async {
        guard loaded, !busy, !changedOnDisk, let client, lastModified != nil else { return }
        // A save may start or finish while the metadata is read; then the
        // answer may predate it.
        let before = changes
        let current: TextFileClient.Snapshot
        do {
            current = try await client.read(content: false)
        } catch {
            if !busy, changes == before, (error as? TextFileClient.Failure)?.fileGone == true {
                missing = true
                syncWindow()
            }
            return
        }
        guard !busy, changes == before else { return }
        if missing {
            missing = false
            clearProblem()
            syncWindow()
        }
        // Edits made before the file was locked can still be changed.
        let locked = !current.writable && !hasEdits
        if locked != readOnly {
            readOnly = locked
            page?.setReadOnly(locked)
        }
        guard current.lastModified != lastModified else { return }
        if hasEdits {
            changedOnDisk = true
        } else {
            // Typing may start while the file is read.
            await read(keepingEdits: true)
        }
    }

    private func take(_ snapshot: TextFileClient.Snapshot) {
        apply(snapshot)
        showText()
    }

    private func apply(_ snapshot: TextFileClient.Snapshot) {
        text = snapshot.text ?? ""
        onDisk = text
        readOnly = !snapshot.writable
        lastModified = snapshot.lastModified
        changes += 1
        hasEdits = false
        changedOnDisk = false
        missing = false
        loaded = true
        generation += 1
        syncWindow()
    }

    /// Takes a text read unasked, unless the page was edited since the text
    /// it last sent: typing may have started while the file was read. The
    /// document changes in the page's reply itself, so no message of the
    /// page's can come between. False when the page refused, or didn't answer
    /// within `pageTimeout`; its late answer still counts.
    private func takeUnlessEdited(_ snapshot: TextFileClient.Snapshot) async -> Bool {
        guard let page else { return false }
        let before = pageGeneration
        let seen = changes
        let next = nextGeneration()
        let timeout = pageTimeout
        var fresh = content(generation: next, unlessEditedAfter: held)
        fresh.text = snapshot.text ?? ""
        fresh.readOnly = !snapshot.writable
        return await withCheckedContinuation { continuation in
            let once = ResumeOnce(continuation)
            Task { @MainActor in
                try? await Task.sleep(for: timeout)
                once.resume(false)
            }
            page.show(fresh) { [weak self] shown in
                // No answer: the next poll reads the file again.
                guard let self, let shown else { return once.resume(false) }
                // Something came between, such as a save, another read or the
                // page starting again. A page that took this text and no
                // later one gets the document's.
                guard self.pageGeneration == before, self.changes == seen else {
                    if shown.accepted, next > self.pageGeneration { self.showText() }
                    return once.resume(false)
                }
                if shown.accepted {
                    self.pageGeneration = next
                    self.edits = 0
                    self.held = 0
                    self.apply(snapshot)
                } else {
                    self.edits = max(self.edits, shown.revision)
                    self.markDirty()
                    self.changedOnDisk = true
                }
                once.resume(shown.accepted)
            }
        }
    }

    #if os(macOS)
    /// The window this file is shown in: its edited dot, and a prompt
    /// before it closes with unsaved edits when `installCloseGuard` is true.
    func attach(to window: NSWindow, installCloseGuard: Bool = true) {
        var changed = false
        if self.window !== window {
            self.window = window
            changed = true
        }
        if installCloseGuard, closeGuard == nil {
            let closeGuard = EditorCloseGuard(document: self, original: window.delegate)
            window.delegate = closeGuard
            self.closeGuard = closeGuard
            changed = true
        }
        if changed {
            syncWindow()
        }
    }

    /// Detaches this document when its tab is removed or closed so it no longer
    /// affects quit prompts for the old window.
    func detach(from window: NSWindow) {
        guard self.window === window else { return }
        self.window = nil
        isActiveInWindow = false
    }

    func syncWindow() {
        guard isActiveInWindow, let window else { return }
        if window.isDocumentEdited != dirty {
            window.isDocumentEdited = dirty
        }
        // The proxy icon. The Mac's server is rooted at `/`; a machine's
        // file is no file of this Mac's (#855).
        let represented: URL? = machine == nil
            ? URL(fileURLWithPath: path.hasPrefix("/") ? path : "/" + path)
            : nil
        if window.representedURL != represented {
            window.representedURL = represented
        }
    }

    func confirmClose(_ window: NSWindow) {
        let alert = Self.savePrompt(closeQuestion, warning: closeWarning, save: "Save")
        alert.beginSheetModal(for: window) { response in
            Task { @MainActor in
                switch response {
                case .alertFirstButtonReturn:
                    if await self.saveAsked() { window.close() }
                case .alertThirdButtonReturn:
                    self.discardEdits()
                    window.close()
                default:
                    break
                }
            }
        }
    }

    static var hasUnsaved: Bool {
        all.allObjects.contains { $0.dirty && $0.window?.isVisible == true }
    }

    /// Saves every one, also after one that can't be saved; the first of
    /// those, or nil.
    static func saveAll(_ documents: [EditorDocument]) async -> EditorDocument? {
        var failed: EditorDocument?
        for document in documents {
            let saved = await document.saveAsked()
            if !saved, failed == nil { failed = document }
        }
        return failed
    }

    /// Before the app quits: true to quit. Asks once for every file with
    /// unsaved edits.
    static func confirmQuit() async -> Bool {
        let unsaved = all.allObjects.filter { $0.dirty && $0.window?.isVisible == true }
        guard let first = unsaved.first else { return true }
        let alert = unsaved.count == 1
            ? savePrompt(first.closeQuestion, warning: first.closeWarning, save: "Save")
            : savePrompt(
                "You have \(unsaved.count) files with unsaved changes. Do you want to save them before quitting?",
                save: "Save All")
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            guard let failed = await saveAll(unsaved) else { return true }
            if let window = failed.window {
                WorkspaceTabs.select(editorDocument: failed, in: window)
                window.makeKeyAndOrderFront(nil)
            }
            return false
        case .alertThirdButtonReturn:
            return true
        default:
            return false
        }
    }

    /// Save, Cancel, Don't Save (⌘D), as document apps ask.
    private static func savePrompt(
        _ message: String, warning: String = "Your changes will be lost if you don’t save them.", save: String
    ) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = message
        alert.informativeText = warning
        alert.addButton(withTitle: save)
        alert.addButton(withTitle: "Cancel")
        let discard = alert.addButton(withTitle: "Don’t Save")
        discard.keyEquivalent = "d"
        discard.keyEquivalentModifierMask = [.command]
        return alert
    }
    #else
    private func syncWindow() {}
    #endif
}

/// Where a definition is, for the view to open (#1570).
struct EditorJump: Equatable {
    var request: EditorRequest
    var position: EditorPosition
}

private struct EditorJumps: ViewModifier {
    let document: EditorDocument
    let follow: (EditorJump) -> Void

    func body(content: Content) -> some View {
        content.onChange(of: document.jump) {
            if let jump = document.takeJump() { follow(jump) }
        }
    }
}

extension View {
    /// Opens with `follow` what the document's Go to Definition leads to.
    func editorJumps(of document: EditorDocument, follow: @escaping (EditorJump) -> Void) -> some View {
        modifier(EditorJumps(document: document, follow: follow))
    }
}

/// Resumes a continuation once, whichever answer comes first.
@MainActor
private final class ResumeOnce {
    private var continuation: CheckedContinuation<Bool, Never>?

    init(_ continuation: CheckedContinuation<Bool, Never>) {
        self.continuation = continuation
    }

    func resume(_ value: Bool) {
        continuation?.resume(returning: value)
        continuation = nil
    }
}

#if os(macOS)
/// Stands in as the window's delegate to ask before an editor with unsaved
/// edits closes, and to end its connections as it does; everything else goes to SwiftUI's own delegate.
@MainActor
private final class EditorCloseGuard: NSObject, NSWindowDelegate {
    private weak var document: EditorDocument?
    nonisolated(unsafe) private weak var original: NSWindowDelegate?

    init(document: EditorDocument, original: NSWindowDelegate?) {
        self.document = document
        self.original = original
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if let document, document.dirty {
            document.confirmClose(sender)
            return false
        }
        return original?.windowShouldClose?(sender) ?? true
    }

    func windowWillClose(_ notification: Notification) {
        document?.leave()
        original?.windowWillClose?(notification)
    }

    nonisolated override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || original?.responds(to: selector) == true
    }

    nonisolated override func forwardingTarget(for selector: Selector!) -> Any? {
        original?.responds(to: selector) == true ? original : nil
    }
}
#endif
