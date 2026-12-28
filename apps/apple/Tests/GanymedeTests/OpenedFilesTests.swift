import DeviceBridge
import XCTest

/// Notebooks opened from Files and Mail (#1409): working copies written back
/// to their originals, on real temporary files with real bookmarks and
/// hashes.
final class OpenedFilesTests: XCTestCase {
    /// What a test makes go wrong, and the clock.
    private final class Faults: @unchecked Sendable {
        private let lock = NSLock()
        private var _cutWrite = false
        private var _refuseWrite = false
        private var _now = Date(timeIntervalSince1970: 1_000_000)

        /// The next write of an original stops halfway.
        var cutWrite: Bool {
            get { lock.withLock { _cutWrite } }
            set { lock.withLock { _cutWrite = newValue } }
        }
        var refuseWrite: Bool {
            get { lock.withLock { _refuseWrite } }
            set { lock.withLock { _refuseWrite = newValue } }
        }
        var now: Date {
            get { lock.withLock { _now } }
            set { lock.withLock { _now = newValue } }
        }
    }

    private var base = URL(fileURLWithPath: "/")
    private let faults = Faults()

    override func setUpWithError() throws {
        base = FileManager.default.temporaryDirectory
            .appendingPathComponent("OpenedFilesTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: base)
    }

    private var appFolder: URL { base.appendingPathComponent("Documents", isDirectory: true) }
    private var support: URL { base.appendingPathComponent("Support", isDirectory: true) }

    private var mounts: MountTable {
        MountTable([MountTable.Entry(name: "Ganymede", url: appFolder)])
    }

    private func makeStore(support: URL? = nil) -> OpenedFileStore {
        let places = OpenedFileStore.locations(harness: nil, support: support ?? self.support)
        var access = OpenedFilesAccess()
        let faults = faults
        let replace = access.replace
        access.replace = { url, change in
            if faults.refuseWrite { throw CocoaError(.fileWriteNoPermission) }
            if faults.cutWrite {
                faults.cutWrite = false
                _ = try replace(url) { current in
                    try change(current).map { Data($0.prefix($0.count / 2)) }
                }
                throw CocoaError(.fileWriteUnknown)
            }
            return try replace(url, change)
        }
        access.now = { faults.now }
        return OpenedFileStore(
            directory: places.directory, index: places.index, appFolder: appFolder, access: access)
    }

    @discardableResult
    private func write(_ text: String, to path: String) throws -> URL {
        let url = base.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(text.utf8).write(to: url)
        return url
    }

    private func text(_ url: URL) -> String? {
        try? String(contentsOf: url, encoding: .utf8)
    }

    /// Saves as the server does: by rename.
    private func save(_ text: String, to url: URL) throws {
        try Data(text.utf8).write(to: url, options: .atomic)
    }

    private func open(
        _ store: OpenedFileStore, _ url: URL, file: StaticString = #filePath, line: UInt = #line
    ) async throws -> (copy: URL, id: UUID) {
        let opened = await store.open(url, mounts: mounts)
        XCTAssertEqual(opened.report.messages, [], file: file, line: line)
        return (try opened.file.get(), try XCTUnwrap(opened.record, file: file, line: line))
    }

    private func conflictCopy(_ name: String = "trip") -> URL {
        appFolder.appendingPathComponent("\(name) (edited in Ganymede).ipynb")
    }

    // MARK: The sync table

    func testOpensAWorkingCopy() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, _) = try await open(store, original)
        XCTAssertEqual(copy.path, store.directory.appendingPathComponent("Notebooks/trip.ipynb").path)
        XCTAssertEqual(text(copy), "one")
        XCTAssertFalse(AppURL.contains(base: AppURL.resolvedURL(appFolder).path, AppURL.resolvedURL(copy).path))
    }

    func testNeitherChangedDoesNothing() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        faults.refuseWrite = true
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(original), "one")
        XCTAssertEqual(text(copy), "one")
    }

    func testAChangedCopyIsWrittenToTheOriginal() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("two", to: copy)
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(original), "two")
        XCTAssertEqual(store.record(id)?.baseline, OpenedFileStore.digest(Data("two".utf8)))
        XCTAssertEqual(store.record(id)?.writing, false)
    }

    func testAChangedOriginalReplacesTheCopy() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try Data("elsewhere".utf8).write(to: original)
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(copy), "elsewhere")
        XCTAssertEqual(store.record(id)?.baseline, OpenedFileStore.digest(Data("elsewhere".utf8)))
    }

    func testBothChangedAlikeMovesTheBaseline() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("same", to: copy)
        try Data("same".utf8).write(to: original)
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(store.record(id)?.baseline, OpenedFileStore.digest(Data("same".utf8)))
        XCTAssertFalse(FileManager.default.fileExists(atPath: conflictCopy().path))
    }

    func testBothChangedKeepsBothAndSaysWhere() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("mine", to: copy)
        try Data("theirs".utf8).write(to: original)
        let report = await store.sync(id)
        XCTAssertEqual(text(conflictCopy()), "mine")
        XCTAssertEqual(text(copy), "theirs")
        XCTAssertEqual(text(original), "theirs")
        XCTAssertTrue(report.addedToAppFolder)
        XCTAssertEqual(report.messages.count, 1)
        XCTAssertTrue(report.messages.first?.contains("trip (edited in Ganymede).ipynb") == true)
        XCTAssertTrue(report.messages.first?.contains("“Notebooks”") == true)
        let again = await store.sync(id)
        XCTAssertEqual(again, OpenedFilesReport())
    }

    func testAMissingOriginalKeepsTheCopyAndTellsOnce() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("two", to: copy)
        try FileManager.default.removeItem(at: original)
        let first = await store.sync(id)
        XCTAssertEqual(first.messages.count, 1)
        XCTAssertTrue(first.messages.first?.contains("couldn’t reach the original “trip.ipynb”") == true)
        let second = await store.sync(id)
        XCTAssertEqual(second.messages, [])
        XCTAssertEqual(text(copy), "two")
        XCTAssertNil(text(original), "Nothing is written where the original isn't")
    }

    func testAWriteThatFailsIsSaidOnceAndTriedAgain() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("two", to: copy)
        faults.refuseWrite = true
        let first = await store.sync(id)
        XCTAssertEqual(first.messages.count, 1)
        XCTAssertTrue(first.messages.first?.contains("couldn’t save to the original") == true)
        let second = await store.sync(id)
        XCTAssertEqual(second.messages, [])
        XCTAssertEqual(text(original), "one")
        faults.refuseWrite = false
        let third = await store.sync(id)
        XCTAssertEqual(third.messages, [])
        XCTAssertEqual(text(original), "two")
        XCTAssertNil(store.record(id)?.reported)
    }

    func testAnInterruptedWriteIsWrittenAgain() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("a longer second version", to: copy)
        faults.cutWrite = true
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "a longer se")
        XCTAssertEqual(store.record(id)?.writing, true)

        // At the next launch.
        let relaunched = makeStore()
        XCTAssertEqual(relaunched.record(id)?.writing, true, "Persisted before the write")
        let report = await relaunched.sync(id)
        XCTAssertEqual(report.messages, [])
        XCTAssertFalse(report.addedToAppFolder)
        XCTAssertEqual(text(original), "a longer second version")
        XCTAssertEqual(text(copy), "a longer second version")
        XCTAssertEqual(relaunched.record(id)?.writing, false)
    }

    func testAnOriginalThatIsNotOurCutWriteIsAConflict() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("a longer second version", to: copy)
        faults.cutWrite = true
        _ = await store.sync(id)
        try Data("someone else’s".utf8).write(to: original)
        let report = await store.sync(id)
        XCTAssertTrue(report.addedToAppFolder)
        XCTAssertEqual(text(conflictCopy()), "a longer second version")
        XCTAssertEqual(text(copy), "someone else’s")
    }

    func testOnlyAStrictPrefixCountsAsACutWrite() {
        let baseline = OpenedFileStore.digest(Data("one".utf8))
        func decide(_ original: String, writing: Bool) -> OpenedFileSync {
            .decide(copy: Data("two two".utf8), original: Data(original.utf8), baseline: baseline, writing: writing)
        }
        XCTAssertEqual(decide("two", writing: true), .writeOriginal)
        XCTAssertEqual(decide("", writing: true), .writeOriginal)
        XCTAssertEqual(decide("two", writing: false), .conflict)
        XCTAssertEqual(decide("tw0", writing: true), .conflict)
        XCTAssertEqual(decide("two two two", writing: true), .conflict)
    }

    // MARK: Records

    func testTheSameOriginalUsesTheSameCopy() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let first = try await open(store, original)
        try save("two", to: first.copy)
        let second = try await open(store, original)
        XCTAssertEqual(second.id, first.id)
        XCTAssertEqual(second.copy, first.copy)
        XCTAssertEqual(text(original), "two", "Opening syncs")
        XCTAssertEqual(store.records.count, 1)
    }

    func testTwoOriginalsNamedAlikeDoNotShare() async throws {
        let one = try write("one", to: "a/Notebooks/trip.ipynb")
        let two = try write("two", to: "b/Notebooks/trip.ipynb")
        let store = makeStore()
        let first = try await open(store, one)
        let second = try await open(store, two)
        XCTAssertNotEqual(first.id, second.id)
        XCTAssertEqual(store.record(first.id)?.copy, "Notebooks/trip.ipynb")
        XCTAssertEqual(store.record(second.id)?.copy, "Notebooks 2/trip.ipynb")
        XCTAssertEqual(text(second.copy), "two")
    }

    func testCopiesSurviveAMovedContainer() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let (copy, id) = try await open(makeStore(), original)
        try save("two", to: copy)
        let moved = base.appendingPathComponent("Moved", isDirectory: true)
        try FileManager.default.moveItem(at: support, to: moved)

        let store = makeStore(support: moved)
        let report = await store.syncAll()
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(original), "two")
        let reopened = try await open(store, original)
        XCTAssertEqual(reopened.id, id)
        XCTAssertTrue(reopened.copy.path.hasPrefix(moved.path))
    }

    func testARenamedCopyStillWritesToTheOriginal() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let renamed = copy.deletingLastPathComponent().appendingPathComponent("holiday.ipynb")
        try FileManager.default.moveItem(at: copy, to: renamed)
        try save("two", to: renamed)
        let report = await store.sync(id)
        XCTAssertEqual(report.messages, [])
        XCTAssertEqual(store.record(id)?.copy, "Notebooks/holiday.ipynb")
        XCTAssertEqual(text(original), "two")
        XCTAssertEqual(original.lastPathComponent, store.record(id)?.originalName)
    }

    // MARK: Pruning

    func testPruneDropsOnlyOldCleanUnreferencedCopies() async throws {
        let store = makeStore()
        var opened: [String: (copy: URL, id: UUID)] = [:]
        for name in ["clean", "recent", "tab", "dirty", "output"] {
            opened[name] = try await open(store, write(name, to: "\(name)/\(name).ipynb"))
        }
        try save("unwritten", to: try XCTUnwrap(opened["dirty"]).copy)
        try write("a,b", to: "Support/Opened Files/output/data.csv")
        faults.now += OpenedFileStore.pruneAge + 1
        opened["fresh"] = try await open(store, write("fresh", to: "fresh/fresh.ipynb"))

        let report = await store.prune(references: [
            "/var/old-container/Opened Files/recent/recent.ipynb", "Opened Files/tab/tab.ipynb",
        ])
        XCTAssertEqual(report.messages, [])
        XCTAssertEqual(
            Set(store.records.map(\.originalName)),
            ["recent.ipynb", "tab.ipynb", "dirty.ipynb", "output.ipynb", "fresh.ipynb"])
        let gone = try XCTUnwrap(opened["clean"]).copy.deletingLastPathComponent()
        XCTAssertFalse(FileManager.default.fileExists(atPath: gone.path))
        XCTAssertEqual(makeStore().records.count, 5)
    }

    func testAnUnreadableIndexIsKeptAsideAndSaid() throws {
        try write("not json", to: "Support/Opened Files.json")
        let store = makeStore()
        XCTAssertNotNil(store.takeLoadProblem())
        XCTAssertNil(store.takeLoadProblem())
        XCTAssertEqual(text(support.appendingPathComponent("Opened Files.json.unreadable")), "not json")
    }

    // MARK: What opening does

    func testRouteOfEachCase() throws {
        let inbox = try write("x", to: "Documents/Inbox/mail.ipynb")
        let inside = try write("x", to: "Documents/in.ipynb")
        let outside = try write("x", to: "Notebooks/out.ipynb")
        func route(_ url: URL, writable: Bool = true) -> OpenedFileRoute {
            .decide(url, mounts: mounts, appFolder: appFolder, isWritable: writable)
        }
        XCTAssertEqual(route(inbox), .inbox)
        XCTAssertEqual(route(inbox, writable: false), .inbox)
        XCTAssertEqual(route(inside), .mounted)
        XCTAssertEqual(route(inside, writable: false), .mounted)
        XCTAssertEqual(route(outside), .workingCopy)
        XCTAssertEqual(route(outside, writable: false), .readOnly)
    }

    func testAFileInAServedFolderOpensThere() async throws {
        let inside = try write("x", to: "Documents/in.ipynb")
        let store = makeStore()
        let opened = await store.open(inside, mounts: mounts)
        XCTAssertEqual(try opened.file.get(), inside)
        XCTAssertNil(opened.record)
        XCTAssertEqual(store.records, [])
    }

    func testAnInboxFileMovesToTheAppFolderUnderAFreeName() async throws {
        try write("older", to: "Documents/mail.ipynb")
        let inbox = try write("newer", to: "Documents/Inbox/mail.ipynb")
        let opened = await makeStore().open(inbox, mounts: mounts)
        let file = try opened.file.get()
        XCTAssertEqual(file.lastPathComponent, "mail 2.ipynb")
        XCTAssertEqual(text(file), "newer")
        XCTAssertNil(text(inbox))
        XCTAssertTrue(opened.report.addedToAppFolder)
        XCTAssertEqual(opened.report.messages, [])
    }

    func testAReadOnlyFileIsCopiedAndSaysSo() async throws {
        let original = try write("x", to: "Notebooks/locked.ipynb")
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: original.path)
        let store = makeStore()
        let opened = await store.open(original, mounts: mounts)
        let file = try opened.file.get()
        XCTAssertEqual(file.path, appFolder.appendingPathComponent("locked.ipynb").path)
        XCTAssertEqual(text(file), "x")
        XCTAssertEqual(store.records, [])
        XCTAssertTrue(opened.report.addedToAppFolder)
        XCTAssertTrue(opened.report.messages.first?.contains("aren’t saved to the original") == true)
    }

    func testWhatIsNotANotebookFailsAsALinkDoes() async throws {
        let other = try write("x", to: "Notebooks/a.txt")
        let store = makeStore()
        for (url, expected) in [
            (other, LinkFolderError.notNotebook("a.txt")),
            (other.deletingLastPathComponent(), LinkFolderError.notNotebook("Notebooks")),
            (base.appendingPathComponent("gone.ipynb"), LinkFolderError.notFound("gone.ipynb")),
        ] {
            let opened = await store.open(url, mounts: mounts)
            XCTAssertThrowsError(try opened.file.get()) { XCTAssertEqual($0 as? LinkFolderError, expected) }
        }
    }

    // MARK: Watcher

    func testTheWatcherSeesAnAtomicReplace() throws {
        let file = try write("one", to: "watched/trip.ipynb")
        let changed = expectation(description: "changed")
        changed.assertForOverFulfill = false
        let watcher = try XCTUnwrap(OpenedFileWatcher(
            directory: file.deletingLastPathComponent(), debounce: 0.05) { changed.fulfill() })
        try save("two", to: file)
        wait(for: [changed], timeout: 5)
        withExtendedLifetime(watcher) {}
    }

    // MARK: The hidden mount

    func testTheHiddenMountIsServedButNotListedOrRemovable() {
        let app = FolderMount(id: MountedFolders.appFolderID, name: "Ganymede", url: appFolder, isAppFolder: true)
        let picked = FolderMount(id: UUID(), name: "Opened Files", url: base, isAppFolder: false)
        let copies = makeStore().directory
        let hidden = MountedFolders.openedFilesMount(copies, existing: [app.name, picked.name])
        XCTAssertEqual(hidden.name, "Opened Files 2")
        let all = [app, picked, hidden]
        XCTAssertEqual(MountTable(folders: all).entries.map(\.name), ["Ganymede", "Opened Files", "Opened Files 2"])
        XCTAssertEqual(MountedFolders.listed(all), [app, picked])
        XCTAssertEqual(MountedFolders.removable(picked.id, in: all), picked)
        XCTAssertNil(MountedFolders.removable(hidden.id, in: all))
        XCTAssertNil(MountedFolders.removable(app.id, in: all))
        XCTAssertEqual(all.map(MountedFolders.canVanish), [false, true, false])
    }

    func testFindLeavesOutTheHiddenMount() {
        let matches = [
            "Opened Files", "Opened Files/Notebooks/trip.ipynb", "Ganymede/trip.ipynb", "Opened Files 2/a.ipynb",
        ].map { PageState.Search.Match(path: $0, name: $0, type: "notebook", snippet: nil) }
        XCTAssertEqual(
            MountedFolders.listedMatches(matches, hiding: ["Opened Files"]).map(\.path),
            ["Ganymede/trip.ipynb", "Opened Files 2/a.ipynb"])
    }

    @MainActor
    func testRestoredTabsOfOpenedFilesAreKept() {
        func makeTabs() -> IPadTabStore {
            IPadTabStore(maxLiveWebViews: 4, editorDocumentFactory: { EditorDocument($0, local: { nil }) })
        }
        let tabs = makeTabs()
        _ = tabs.openNotebook(path: "Opened Files/Notebooks/trip.ipynb", place: .thisDevice)
        let restored = makeTabs()
        restored.restore(
            from: tabs.restorableTabSet, places: [.thisDevice], folders: ["Ganymede", "Opened Files"])
        XCTAssertEqual(
            restored.allPageTabs.compactMap(\.target.notebookPath), ["Opened Files/Notebooks/trip.ipynb"])
    }

    // MARK: Pruning's references, and the UI test hook

    func testReferencesAreTheRecentsAndWhatWouldReopen() throws {
        let suite = "OpenedFilesTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        let lastOpen = LastOpen(defaults: defaults)
        lastOpen.notebook = LastOpen.Notebook(path: "Opened Files/a/phone.ipynb")
        let paths = OpenedFiles.references(recents: [URL(fileURLWithPath: "/x/recent.ipynb")], lastOpen: lastOpen)
        XCTAssertEqual(paths, ["/x/recent.ipynb", "Opened Files/a/phone.ipynb"])
    }

    func testTheHarnessFlagAndItsStore() throws {
        let config = try XCTUnwrap(UITestHarness.parse(
            arguments: ["app", "-UITesting", "--uitest-open-file", "/tmp/x.ipynb", "--uitest-state", "/tmp/state"]))
        XCTAssertEqual(config.openFilePath, "/tmp/x.ipynb")
        XCTAssertNil(UITestHarness.parse(arguments: ["app", "-UITesting"])?.openFilePath)
        let places = OpenedFileStore.locations(harness: config, support: support)
        XCTAssertEqual(places.directory.path, config.stateDirectory.appendingPathComponent("Opened Files").path)
        XCTAssertEqual(places.index.lastPathComponent, "Opened Files.json")
    }
}
