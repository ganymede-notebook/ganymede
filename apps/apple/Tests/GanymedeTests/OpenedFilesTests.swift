import DeviceBridge
import XCTest

/// Notebooks opened from Files and Mail (#1409): working copies written back
/// to their originals, on real temporary files with real bookmarks and
/// hashes.
final class OpenedFilesTests: XCTestCase {
    /// What a test makes go wrong or happen meanwhile, and the clock.
    private final class Faults: @unchecked Sendable {
        private let lock = NSLock()
        private var flags: Set<Flag> = []
        private var hooks: [Hook: @Sendable (URL) -> Void] = [:]
        private var _now = Date(timeIntervalSince1970: 1_000_000)
        private var _bookmarks = 0

        enum Flag {
            /// The next write of an original stops halfway.
            case cutWrite
            /// The next write lands, but says it failed.
            case loseReply
            /// The next write is claimed, and nothing lands.
            case dropWrite
            case refuseWrite, refuseSwap, staleBookmarks
            /// The next swap is the last one that works.
            case oneSwap
        }

        enum Hook: Hashable {
            case read, beforeReplace, afterReplace, beforeSwap
        }

        func set(_ flag: Flag, _ on: Bool = true) {
            lock.withLock { if on { flags.insert(flag) } else { flags.remove(flag) } }
        }
        func has(_ flag: Flag) -> Bool { lock.withLock { flags.contains(flag) } }
        /// Whether `flag` was set, clearing it.
        func take(_ flag: Flag) -> Bool { lock.withLock { flags.remove(flag) != nil } }

        func on(_ hook: Hook, _ body: (@Sendable (URL) -> Void)?) { lock.withLock { hooks[hook] = body } }
        func run(_ hook: Hook, _ url: URL) { lock.withLock { hooks[hook] }?(url) }

        var now: Date {
            get { lock.withLock { _now } }
            set { lock.withLock { _now = newValue } }
        }
        var bookmarks: Int { lock.withLock { _bookmarks } }
        func bookmarked() { lock.withLock { _bookmarks += 1 } }
    }

    /// Counts how many are inside at once.
    private final class Gauge: @unchecked Sendable {
        private let lock = NSLock()
        private var inside = 0
        private var _most = 0
        private var _entered = 0
        var most: Int { lock.withLock { _most } }
        var entered: Int { lock.withLock { _entered } }
        func enter() {
            lock.withLock {
                inside += 1
                _entered += 1
                _most = max(_most, inside)
            }
        }
        func leave() { lock.withLock { inside -= 1 } }
    }

    private var base = URL(fileURLWithPath: "/")
    private let faults = Faults()

    override func setUpWithError() throws {
        base = FileManager.default.temporaryDirectory
            .appendingPathComponent("OpenedFilesTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? setAppFolder(writable: true)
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
        let real = access
        access.read = { url in
            faults.run(.read, url)
            return try real.read(url)
        }
        access.bookmark = { url in
            faults.bookmarked()
            return try real.bookmark(url)
        }
        access.resolve = { data in
            let found = try real.resolve(data)
            return (found.url, found.stale || faults.has(.staleBookmarks))
        }
        access.replace = { url, change in
            if faults.has(.refuseWrite) { throw CocoaError(.fileWriteNoPermission) }
            faults.run(.beforeReplace, url)
            if faults.take(.cutWrite) {
                _ = try real.replace(url) { current in
                    try change(current).map { Data($0.prefix($0.count / 2)) }
                }
                throw CocoaError(.fileWriteUnknown)
            }
            if faults.take(.dropWrite) {
                _ = try real.replace(url) { current in
                    _ = try change(current)
                    return nil
                }
                throw CocoaError(.fileWriteUnknown)
            }
            let wrote = try real.replace(url, change)
            if faults.take(.loseReply) { throw CocoaError(.fileWriteUnknown) }
            faults.run(.afterReplace, url)
            return wrote
        }
        access.swap = { first, second in
            if faults.has(.refuseSwap) { throw CocoaError(.fileWriteNoPermission) }
            faults.run(.beforeSwap, second)
            try real.swap(first, second)
            if faults.take(.oneSwap) { faults.set(.refuseSwap) }
        }
        access.now = { faults.now }
        return OpenedFileStore(
            directory: places.directory, index: places.index, appFolder: appFolder, access: access)
    }

    /// Where the store keeps what a write of `id` was writing.
    private func pending(_ id: UUID) -> URL {
        support.appendingPathComponent("Opened Files Pending/\(id.uuidString)", isDirectory: true)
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
        faults.set(.refuseWrite)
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
        faults.set(.refuseWrite)
        let first = await store.sync(id)
        XCTAssertEqual(first.messages.count, 1)
        XCTAssertTrue(first.messages.first?.contains("couldn’t save to the original") == true)
        let second = await store.sync(id)
        XCTAssertEqual(second.messages, [])
        XCTAssertEqual(text(original), "one")
        faults.set(.refuseWrite, false)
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
        faults.set(.cutWrite)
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
        faults.set(.cutWrite)
        _ = await store.sync(id)
        try Data("someone else’s".utf8).write(to: original)
        let report = await store.sync(id)
        XCTAssertTrue(report.addedToAppFolder)
        XCTAssertEqual(text(conflictCopy()), "a longer second version")
        XCTAssertEqual(text(copy), "someone else’s")
    }

    func testWhatCountsAsOurOwnWrite() {
        let baseline = OpenedFileStore.digest(Data("one".utf8))
        func decide(_ original: String, pending: [String]) -> OpenedFileSync {
            .decide(
                copy: Data("three".utf8), original: Data(original.utf8), baseline: baseline,
                pending: pending.map { Data($0.utf8) })
        }
        XCTAssertEqual(decide("two", pending: ["two two"]), .writeOriginal)
        XCTAssertEqual(decide("two two", pending: ["two two"]), .writeOriginal)
        XCTAssertEqual(decide("", pending: ["two two"]), .writeOriginal)
        XCTAssertEqual(decide("two", pending: []), .conflict)
        XCTAssertEqual(decide("tw0", pending: ["two two"]), .conflict)
        XCTAssertEqual(decide("two two two", pending: ["two two"]), .conflict)
    }

    func testACutWriteThenANewerSaveWritesTheNewer() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("the second version", to: copy)
        faults.set(.cutWrite)
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "the secon")
        try save("a third", to: copy)
        let report = await makeStore().sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(original), "a third")
        XCTAssertFalse(FileManager.default.fileExists(atPath: pending(id).path), "Removed with the baseline")
    }

    func testAWholeWriteNeverRecordedThenANewerSaveWritesTheNewer() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("two", to: copy)
        faults.set(.loseReply)
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "two")
        XCTAssertEqual(store.record(id)?.baseline, OpenedFileStore.digest(Data("one".utf8)))
        try save("three", to: copy)
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(original), "three")
    }

    func testACutWriteIsStillKnownAfterAnAttemptThatWroteNothing() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("the second version", to: copy)
        faults.set(.cutWrite)
        _ = await store.sync(id)
        try save("a third", to: copy)
        faults.set(.dropWrite)
        _ = await store.sync(id)
        try save("a fourth", to: copy)
        let report = await store.sync(id)
        XCTAssertFalse(report.addedToAppFolder)
        XCTAssertEqual(text(original), "a fourth")
    }

    func testACopyDeletedAfterACutWriteIsMadeAgainWhole() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("a longer second version", to: copy)
        faults.set(.cutWrite)
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "a longer se")
        try FileManager.default.removeItem(at: copy)

        let again = try await open(store, original)
        XCTAssertEqual(again.id, id)
        XCTAssertEqual(text(again.copy), "a longer second version")
        XCTAssertEqual(text(original), "a longer second version")
        XCTAssertEqual(store.record(id)?.writing, false)
        XCTAssertFalse(FileManager.default.fileExists(atPath: conflictCopy().path))
    }

    // MARK: A save that can't be kept

    private func setAppFolder(writable: Bool) throws {
        try FileManager.default.setAttributes(
            [.posixPermissions: writable ? 0o755 : 0o555], ofItemAtPath: appFolder.path)
    }

    /// At the next swap: a save lands first, and the app's folder stops
    /// taking files.
    private func saveLateAndLockTheAppFolder(_ text: String) {
        let faults = faults
        let folder = appFolder
        faults.on(.beforeSwap) { copy in
            faults.on(.beforeSwap, nil)
            try? Data(text.utf8).write(to: copy, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: folder.path)
        }
    }

    func testASaveDuringAPullThatCannotBeKeptStaysTheCopy() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try Data("elsewhere".utf8).write(to: original)
        saveLateAndLockTheAppFolder("late")
        let report = await store.sync(id)
        XCTAssertEqual(report.messages.count, 1)
        XCTAssertEqual(text(copy), "late")
        XCTAssertEqual(text(original), "elsewhere")

        try setAppFolder(writable: true)
        _ = await store.sync(id)
        XCTAssertEqual(text(conflictCopy()), "late")
        XCTAssertEqual(text(copy), "elsewhere")
    }

    func testASaveDuringAConflictThatCannotBeKeptStaysTheCopy() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("mine", to: copy)
        try Data("theirs".utf8).write(to: original)
        saveLateAndLockTheAppFolder("mine, later")
        let report = await store.sync(id)
        XCTAssertEqual(report.messages.count, 1)
        XCTAssertEqual(text(copy), "mine, later")
        XCTAssertEqual(text(original), "theirs")
        try setAppFolder(writable: true)
    }

    func testASaveThatCannotBeKeptOrPutBackIsHeld() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try Data("elsewhere".utf8).write(to: original)
        saveLateAndLockTheAppFolder("late")
        faults.set(.oneSwap)
        let held = support.appendingPathComponent(
            "Opened Files Held/\(id.uuidString)/trip (edited in Ganymede).ipynb")
        let first = await store.sync(id)
        XCTAssertEqual(first.messages.count, 1)
        XCTAssertTrue(first.messages.first?.contains("holds it as “trip (edited in Ganymede).ipynb”") == true)
        XCTAssertEqual(text(held), "late")

        // Said once, also after a relaunch, and the original is left alone.
        let relaunched = makeStore()
        let ids = await relaunched.idsToSync(open: [])
        XCTAssertEqual(ids, [id])
        try save("newer in the copy", to: copy)
        let second = await relaunched.sync(id)
        XCTAssertEqual(second.messages, [])
        XCTAssertEqual(text(original), "elsewhere")
        faults.now += OpenedFileStore.pruneAge + 1
        _ = await relaunched.prune(references: [])
        XCTAssertEqual(relaunched.records.count, 1)

        try setAppFolder(writable: true)
        faults.set(.refuseSwap, false)
        let third = await relaunched.sync(id)
        XCTAssertEqual(text(conflictCopy()), "late")
        XCTAssertFalse(FileManager.default.fileExists(atPath: held.path))
        XCTAssertTrue(third.messages.first?.contains("was holding is now in") == true)
        XCTAssertTrue(third.addedToAppFolder)
    }

    // MARK: Following the copy

    func testADuplicateIsNeverWrittenBackForADeletedCopy() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let duplicate = copy.deletingLastPathComponent().appendingPathComponent("trip-Copy1.ipynb")
        try FileManager.default.copyItem(at: copy, to: duplicate)
        try save("the duplicate’s own", to: duplicate)
        try FileManager.default.removeItem(at: copy)

        let report = await store.sync(id)
        XCTAssertEqual(text(original), "one")
        XCTAssertEqual(store.record(id)?.detached, true)
        XCTAssertEqual(report.messages.count, 1)
        XCTAssertTrue(report.messages.first?.contains("can’t tell which notebook") == true)
        XCTAssertTrue(report.messages.first?.contains("trip-Copy1.ipynb") == true)
        XCTAssertTrue(report.addedToAppFolder)
        XCTAssertEqual(text(appFolder.appendingPathComponent("trip-Copy1.ipynb")), "the duplicate’s own")
        XCTAssertEqual(text(duplicate), "the duplicate’s own", "Copied, not moved")
        let again = await store.sync(id)
        XCTAssertEqual(again, OpenedFilesReport())
        XCTAssertEqual(text(original), "one")
    }

    func testAnUneditedDuplicateLeftBehindIsNotWorthSaying() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try FileManager.default.copyItem(
            at: copy, to: copy.deletingLastPathComponent().appendingPathComponent("trip-Copy1.ipynb"))
        try FileManager.default.removeItem(at: copy)
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(store.record(id)?.detached, true)
    }

    func testADeletedCopyIsMadeAgainOnOpen() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("never written", to: copy)
        try FileManager.default.removeItem(at: copy)
        let again = try await open(store, original)
        XCTAssertEqual(again.id, id)
        XCTAssertEqual(again.copy.path, copy.path)
        XCTAssertEqual(text(again.copy), "one")
        XCTAssertEqual(store.record(id)?.detached, false)
        try save("two", to: again.copy)
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "two")
    }

    func testACopyMadeAgainLeavesWhatTookItsPlace() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try FileManager.default.removeItem(at: copy)
        _ = await store.sync(id)
        try save("another notebook", to: copy)
        let again = try await open(store, original)
        XCTAssertNotEqual(again.copy.path, copy.path)
        XCTAssertEqual(text(again.copy), "one")
        XCTAssertEqual(text(copy), "another notebook")
        XCTAssertEqual(text(original), "one")
    }

    func testAMovedDirectoryOfTheCopyIsFollowed() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let renamed = store.directory.appendingPathComponent("Renamed", isDirectory: true)
        try FileManager.default.moveItem(at: copy.deletingLastPathComponent(), to: renamed)
        _ = await store.sync(id)
        XCTAssertEqual(store.record(id)?.copy, "Renamed/trip.ipynb")
        try save("two", to: renamed.appendingPathComponent("trip.ipynb"))
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "two")
    }

    func testThePagesReportFollowsARenameASaveHasReplaced() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let renamed = copy.deletingLastPathComponent().appendingPathComponent("holiday.ipynb")
        try FileManager.default.moveItem(at: copy, to: renamed)
        // A new inode before any sync: only the report says where it went.
        try save("two", to: renamed)
        let change = store.moved(from: copy.path, to: renamed.path)
        XCTAssertEqual(change.ids, [id])
        XCTAssertEqual(change.report, OpenedFilesReport())
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "two")
    }

    func testACopyMovedOutOfTheStoreIsLetGoAndSaid() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let out = appFolder.appendingPathComponent("trip.ipynb")
        try FileManager.default.moveItem(at: copy, to: out)
        let change = store.moved(from: copy.path, to: out.path)
        XCTAssertEqual(change.report.messages.count, 1)
        XCTAssertTrue(change.report.messages.first?.contains("no longer reach the original “trip.ipynb”") == true)
        try save("two", to: out)
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "one")
    }

    func testThePagesDeleteReportStopsWritesEvenWithANewFileThere() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try FileManager.default.removeItem(at: copy)
        try save("a new notebook", to: copy)
        XCTAssertEqual(store.deleted(copy.path).ids, [id])
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "one")

        // Said again, after the copy was made again: ignored.
        _ = try await open(store, original)
        let made = try XCTUnwrap(store.record(id))
        XCTAssertEqual(store.deleted(store.copyURL(made).path).ids, [])
        XCTAssertEqual(store.record(id)?.detached, false)
    }

    // MARK: A save meanwhile

    func testASaveDuringAPullIsKept() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try Data("elsewhere".utf8).write(to: original)
        faults.on(.beforeSwap) { try? Data("late".utf8).write(to: $0, options: .atomic) }
        let report = await store.sync(id)
        XCTAssertEqual(text(copy), "elsewhere")
        XCTAssertEqual(text(conflictCopy()), "late")
        XCTAssertEqual(report.messages.count, 1)
        XCTAssertTrue(report.addedToAppFolder)
        XCTAssertEqual(text(original), "elsewhere")
    }

    func testASaveDuringAConflictIsWhatIsKept() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("mine", to: copy)
        try Data("theirs".utf8).write(to: original)
        faults.on(.beforeSwap) { try? Data("mine, later".utf8).write(to: $0, options: .atomic) }
        _ = await store.sync(id)
        XCTAssertEqual(text(conflictCopy()), "mine, later")
        XCTAssertEqual(text(copy), "theirs")
    }

    func testAConflictThatCannotTakeTheOriginalLeavesNoAsideFile() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("mine", to: copy)
        try Data("theirs".utf8).write(to: original)
        faults.set(.refuseSwap)
        let report = await store.sync(id)
        XCTAssertEqual(report.messages.count, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: conflictCopy().path))
        XCTAssertEqual(text(copy), "mine")
    }

    func testAnOriginalChangedMidSyncIsAConflict() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("mine", to: copy)
        let faults = faults
        faults.on(.beforeReplace) {
            faults.on(.beforeReplace, nil)
            try? Data("theirs".utf8).write(to: $0)
        }
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "theirs")
        XCTAssertEqual(text(conflictCopy()), "mine")
    }

    func testACopySavedMidWriteIsWrittenAgain() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        try save("two", to: copy)
        let faults = faults
        faults.on(.afterReplace) { _ in
            faults.on(.afterReplace, nil)
            try? Data("three".utf8).write(to: copy, options: .atomic)
        }
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(original), "three")
    }

    // MARK: The original

    func testAnOriginalMovedInFilesIsFollowed() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let moved = base.appendingPathComponent("Archive/voyage.ipynb")
        try FileManager.default.createDirectory(
            at: moved.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.moveItem(at: original, to: moved)
        try save("two", to: copy)
        let report = await store.sync(id)
        XCTAssertEqual(report, OpenedFilesReport())
        XCTAssertEqual(text(moved), "two")
        XCTAssertNil(text(original))
        XCTAssertEqual(store.record(id)?.originalName, "voyage.ipynb")
    }

    func testAnOriginalInTheTrashIsNotWritten() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let trashed = base.appendingPathComponent(".Trash/trip.ipynb")
        try FileManager.default.createDirectory(
            at: trashed.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.moveItem(at: original, to: trashed)
        try save("two", to: copy)
        let report = await store.sync(id)
        XCTAssertTrue(report.messages.first?.contains("couldn’t reach the original") == true)
        XCTAssertEqual(text(trashed), "one")
    }

    func testAStaleBookmarkIsRenewed() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (_, id) = try await open(store, original)
        let before = faults.bookmarks
        _ = await store.sync(id)
        XCTAssertEqual(faults.bookmarks, before)
        faults.set(.staleBookmarks)
        _ = await store.sync(id)
        XCTAssertEqual(faults.bookmarks, before + 1)
    }

    func testAnIndexThatCannotBeSavedIsSaidOnce() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (_, id) = try await open(store, original)
        let index = OpenedFileStore.locations(harness: nil, support: support).index
        try FileManager.default.removeItem(at: index)
        try FileManager.default.createDirectory(at: index, withIntermediateDirectories: true)
        try Data("elsewhere".utf8).write(to: original)
        let first = await store.sync(id)
        XCTAssertEqual(first.messages.count, 1)
        XCTAssertTrue(first.messages.first?.contains("couldn’t save its list") == true)
        try Data("elsewhere again".utf8).write(to: original)
        let second = await store.sync(id)
        XCTAssertEqual(second.messages, [])
    }

    // MARK: Opening

    func testAFileNotDownloadedIsReadBeforeItIsLookedFor() async throws {
        let original = base.appendingPathComponent("Cloud/trip.ipynb")
        // The coordinated read fetches it.
        faults.on(.read) { url in
            guard !FileManager.default.fileExists(atPath: url.path) else { return }
            try? FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? Data("downloaded".utf8).write(to: url)
        }
        let (copy, _) = try await open(makeStore(), original)
        XCTAssertEqual(text(copy), "downloaded")
    }

    func testAStalledFileDoesNotHoldUpAnother() async throws {
        let stalled = try write("one", to: "Slow/stalled.ipynb")
        let other = try write("two", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let release = DispatchSemaphore(value: 0)
        let reading = expectation(description: "reading")
        faults.on(.read) { url in
            guard url.lastPathComponent == "stalled.ipynb" else { return }
            reading.fulfill()
            release.wait()
        }
        let mounts = mounts
        let slow = Task { await store.open(stalled, mounts: mounts) }
        await fulfillment(of: [reading], timeout: 60)
        let opened = expectation(description: "opened")
        let quick = Task {
            _ = await store.open(other, mounts: mounts)
            opened.fulfill()
        }
        await fulfillment(of: [opened], timeout: 60)
        release.signal()
        _ = await slow.value
        await quick.value
        XCTAssertEqual(store.records.count, 2)
    }

    func testTwoOpensOfANewOriginalAtOnceMakeOneRecord() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        // Neither goes on until both have read.
        let group = DispatchGroup()
        group.enter()
        group.enter()
        let arrivals = Gauge()
        faults.on(.read) { _ in
            arrivals.enter()
            if arrivals.most <= 2 {
                group.leave()
                _ = group.wait(timeout: .now() + 5)
            }
        }
        let mounts = mounts
        async let first = store.open(original, mounts: mounts)
        async let second = store.open(original, mounts: mounts)
        let both = await [first, second]
        XCTAssertEqual(store.records.count, 1)
        XCTAssertEqual(try both[0].file.get(), try both[1].file.get())
        XCTAssertEqual(both[0].record, both[1].record)
    }

    func testManyTriggersOnAStalledOriginalLeaveOthersOpening() async throws {
        let stalled = try write("one", to: "Slow/stalled.ipynb")
        let other = try write("two", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (_, id) = try await open(store, stalled)
        let release = DispatchSemaphore(value: 0)
        let reading = expectation(description: "reading")
        reading.assertForOverFulfill = false
        let reads = Gauge()
        faults.on(.read) { url in
            guard url.lastPathComponent == "stalled.ipynb" else { return }
            reads.enter()
            reading.fulfill()
            release.wait()
            release.signal()
        }
        var syncs = [Task { await store.sync(id) }]
        await fulfillment(of: [reading], timeout: 60)
        // More than the threads there are to block.
        syncs += (0..<100).map { _ in Task { await store.sync(id) } }
        let deadline = Date().addingTimeInterval(60)
        while store.waitingSyncs(id) < 100, Date() < deadline {
            try await Task.sleep(for: .milliseconds(10)) // allow-sleep: polls until all have asked
        }
        XCTAssertEqual(store.waitingSyncs(id), 100)
        let opened = expectation(description: "opened")
        let mounts = mounts
        let quick = Task {
            _ = await store.open(other, mounts: mounts)
            opened.fulfill()
        }
        await fulfillment(of: [opened], timeout: 60)
        release.signal()
        for sync in syncs { _ = await sync.value }
        await quick.value
        // The one running, and one for all that asked meanwhile.
        XCTAssertEqual(reads.entered, 2)
    }

    // MARK: What syncs when

    func testOnlyWhatIsShownOrDiffersSyncsOnReturn() async throws {
        let store = makeStore()
        let shown = try await open(store, write("a", to: "a/a.ipynb"))
        let hidden = try await open(store, write("b", to: "b/b.ipynb"))
        let dirty = try await open(store, write("c", to: "c/c.ipynb"))
        try save("changed", to: dirty.copy)
        let ids = await store.idsToSync(open: [shown.copy])
        XCTAssertEqual(Set(ids), [shown.id, dirty.id])
        let showing = await store.ids(showing: [hidden.copy])
        XCTAssertEqual(showing, [hidden.id])
    }

    func testAtMostFourSyncAtOnce() async throws {
        let store = makeStore()
        var ids: [UUID] = []
        for n in 0..<10 {
            ids.append(try await open(store, write("\(n)", to: "\(n)/n.ipynb")).id)
        }
        let gauge = Gauge()
        faults.on(.read) { _ in
            gauge.enter()
            Thread.sleep(forTimeInterval: 0.05) // allow-sleep: keeps reads overlapping, to count them
            gauge.leave()
        }
        _ = await store.sync(ids)
        XCTAssertLessThanOrEqual(gauge.most, OpenedFileStore.syncLimit)
        XCTAssertGreaterThan(gauge.most, 1)
    }

    @MainActor
    func testAtLaunchOnlyWhatDiffersSyncsAndOldCopiesGo() async throws {
        let clean = try write("a", to: "a/a.ipynb")
        let dirty = try write("b", to: "b/b.ipynb")
        let old = try write("c", to: "c/c.ipynb")
        let mounts = mounts
        let store = makeStore()
        faults.now -= OpenedFileStore.pruneAge + 1
        let oldCopy = try (await store.open(old, mounts: mounts)).file.get()
        faults.now += OpenedFileStore.pruneAge + 1
        let cleanCopy = try (await store.open(clean, mounts: mounts)).file.get()
        let dirtyCopy = try (await store.open(dirty, mounts: mounts)).file.get()
        try Data("elsewhere".utf8).write(to: clean)
        try Data("changed".utf8).write(to: dirtyCopy, options: .atomic)

        await OpenedFiles(store: makeStore()).start(references: [])
        XCTAssertEqual(text(dirty), "changed")
        XCTAssertEqual(text(cleanCopy), "a", "Syncs when a page shows it")
        XCTAssertNil(text(oldCopy))
    }

    @MainActor
    func testShowingACopyTakesWhatItsOriginalHolds() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let files = OpenedFiles(store: makeStore())
        let copy = try (await files.open(original, mounts: mounts)).get()
        try Data("elsewhere".utf8).write(to: original)
        await files.shown([copy])
        XCTAssertEqual(text(copy), "elsewhere")
    }

    @MainActor
    func testASaveInTheCopyIsWrittenBack() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let files = OpenedFiles(store: makeStore())
        let copy = try (await files.open(original, mounts: mounts)).get()
        try Data("two".utf8).write(to: copy, options: .atomic)
        // By the watcher alone.
        let deadline = Date().addingTimeInterval(60)
        while text(original) != "two", Date() < deadline {
            try await Task.sleep(for: .milliseconds(50)) // allow-sleep: polls for the watcher
        }
        XCTAssertEqual(text(original), "two")
    }

    @MainActor
    func testWritingBackWaitsForTheEditorsSaves() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let mounts = mounts
        // Not through `OpenedFiles.open`: no watcher.
        let copy = try (await store.open(original, mounts: mounts)).file.get()
        let saving = Task {
            try? await Task.sleep(for: .milliseconds(300)) // allow-sleep: a save that is still on its way
            try? Data("two".utf8).write(to: copy, options: .atomic)
        }
        await OpenedFiles(store: store).writeBack(open: [], after: [saving])
        XCTAssertEqual(text(original), "two")
    }

    @MainActor
    func testAFailureIsShownOnceEvenAfterItIsDismissed() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let files = OpenedFiles(store: makeStore())
        let copy = try (await files.open(original, mounts: mounts)).get()
        faults.set(.refuseWrite)
        try Data("two".utf8).write(to: copy, options: .atomic)
        await files.writeBack(open: [])
        XCTAssertTrue(files.message?.contains("couldn’t save to the original") == true)
        files.dismissMessage()
        XCTAssertNil(files.message)
        await files.writeBack(open: [])
        XCTAssertNil(files.message)
    }

    @MainActor
    func testWhatAPageShows() {
        let tabs = IPadTabStore(maxLiveWebViews: 4, editorDocumentFactory: { EditorDocument($0, local: { nil }) })
        _ = tabs.openNotebook(path: "Opened Files/a/trip.ipynb", place: .thisDevice)
        XCTAssertEqual(
            OpenedFiles.shownPaths(tabs: tabs, page: "not/this.ipynb", editors: ["Ganymede/x.txt"]),
            ["Ganymede/x.txt", "Opened Files/a/trip.ipynb"])
        XCTAssertEqual(
            OpenedFiles.shownPaths(tabs: nil, page: "Opened Files/b.ipynb", editors: []), ["Opened Files/b.ipynb"])
        XCTAssertEqual(OpenedFiles.appeared(old: ["a"], new: ["a"]), ["a"], "The first time")
        XCTAssertEqual(OpenedFiles.appeared(old: ["a"], new: ["a", "b"]), ["b"])
        XCTAssertEqual(OpenedFiles.appeared(old: ["a", "b"], new: ["b"]), [])
    }

    func testTheLastFileAskedForShows() {
        var order = OpenOrder()
        let first = order.ask()
        let second = order.ask()
        let third = order.ask()
        XCTAssertTrue(order.show(second))
        XCTAssertFalse(order.show(first), "Slower, and asked for earlier")
        XCTAssertTrue(order.show(third))
    }

    func testPruneKeepsACopyItsOriginalDoesNotMatch() async throws {
        let store = makeStore()
        let changed = try write("a", to: "a/a.ipynb")
        let gone = try write("b", to: "b/b.ipynb")
        _ = try await open(store, changed)
        _ = try await open(store, gone)
        try Data("elsewhere".utf8).write(to: changed)
        try FileManager.default.removeItem(at: gone)
        faults.now += OpenedFileStore.pruneAge + 1
        _ = await store.prune(references: [])
        XCTAssertEqual(store.records.count, 2)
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
        let report = await store.sync([id])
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
        // Found by its inode, with no report.
        let report = await store.sync(id)
        XCTAssertEqual(report.messages, [])
        XCTAssertEqual(store.record(id)?.copy, "Notebooks/holiday.ipynb")
        try save("two", to: renamed)
        _ = await store.sync(id)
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

    func testPruneDropsAnOldDetachedRecordButNotWhatIsBesideIt() async throws {
        let store = makeStore()
        let bare = try await open(store, write("a", to: "a/a.ipynb"))
        let beside = try await open(store, write("b", to: "b/b.ipynb"))
        let output = try write("x,y", to: "Support/Opened Files/b/data.csv")
        for opened in [bare, beside] {
            try FileManager.default.removeItem(at: opened.copy)
            _ = await store.sync(opened.id)
            XCTAssertEqual(store.record(opened.id)?.detached, true)
        }
        faults.now += OpenedFileStore.pruneAge + 1
        let report = await store.prune(references: [])
        XCTAssertEqual(report.messages, [])
        XCTAssertEqual(store.records, [])
        XCTAssertFalse(FileManager.default.fileExists(atPath: bare.copy.deletingLastPathComponent().path))
        XCTAssertEqual(text(output), "x,y")
    }

    func testThePagesReportFollowsARenamedFolder() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let folder = copy.deletingLastPathComponent()
        let renamed = store.directory.appendingPathComponent("Trips", isDirectory: true)
        try FileManager.default.moveItem(at: folder, to: renamed)
        // A new inode before any sync: only the report says where it went.
        try save("two", to: renamed.appendingPathComponent("trip.ipynb"))
        XCTAssertEqual(store.moved(from: folder.path, to: renamed.path).ids, [id])
        XCTAssertEqual(store.record(id)?.copy, "Trips/trip.ipynb")
        _ = await store.sync(id)
        XCTAssertEqual(text(original), "two")
    }

    func testALateOrRepeatedMoveReportIsIgnored() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        let (copy, id) = try await open(store, original)
        let other = copy.deletingLastPathComponent().appendingPathComponent("holiday.ipynb")
        // Late: moved away and back before the report of the first move.
        XCTAssertEqual(store.moved(from: copy.path, to: other.path).ids, [])
        XCTAssertEqual(store.record(id)?.copy, "Notebooks/trip.ipynb")

        try FileManager.default.moveItem(at: copy, to: other)
        XCTAssertEqual(store.moved(from: copy.path, to: other.path).ids, [id])
        let again = store.moved(from: copy.path, to: other.path)
        XCTAssertEqual(again.ids, [])
        XCTAssertEqual(again.report, OpenedFilesReport())
        XCTAssertEqual(store.record(id)?.copy, "Notebooks/holiday.ipynb")
        XCTAssertEqual(store.record(id)?.detached, false)
    }

    @MainActor
    func testAShortcutsSaveIsWrittenBackBeforeItReturns() async throws {
        let original = try write("one", to: "Notebooks/trip.ipynb")
        let store = makeStore()
        // Not through `OpenedFiles.open`: no watcher.
        let copy = try (await store.open(original, mounts: mounts)).file.get()
        let files = OpenedFiles(store: store)
        files.autosaveDelay = .seconds(1)

        try Data("two".utf8).write(to: copy, options: .atomic)
        await files.writeBack(savedTo: appFolder.appendingPathComponent("other.ipynb"))
        XCTAssertEqual(text(original), "one", "Not one of the copies")

        let saving = Task {
            try? await Task.sleep(for: .milliseconds(200)) // allow-sleep: the room saves after the run
            try? Data("three".utf8).write(to: copy, options: .atomic)
        }
        await files.writeBack(savedTo: copy)
        XCTAssertEqual(text(original), "three")
        await saving.value
    }

    @MainActor
    func testAShortcutWaitsOnlyForItsOwnNotebook() async throws {
        let mine = try write("one", to: "Notebooks/trip.ipynb")
        let other = try write("one", to: "Elsewhere/plan.ipynb")
        let store = makeStore()
        let mineCopy = try (await store.open(mine, mounts: mounts)).file.get()
        let otherCopy = try (await store.open(other, mounts: mounts)).file.get()
        let files = OpenedFiles(store: store)
        files.autosaveDelay = .zero
        try Data("two".utf8).write(to: mineCopy, options: .atomic)
        try Data("two".utf8).write(to: otherCopy, options: .atomic)

        await files.writeBack(savedTo: mineCopy)
        XCTAssertEqual(text(mine), "two")
        XCTAssertEqual(text(other), "one")
    }

    func testFindSaysNoMatchesWhenAllItFoundIsHidden() throws {
        let search = PageState.Search(
            query: "trip",
            matches: [.init(path: "Opened Files/a/trip.ipynb", name: "trip.ipynb", type: "notebook", snippet: nil)],
            searching: false, truncated: false, error: nil, opensFiles: nil)
        let listed = MountedFolders.listed(search, hiding: ["Opened Files"])
        XCTAssertEqual(listed?.matches, [])
        let presentation = FindLayout.resultsPresentation(
            query: "trip", hasNotebook: false, notebookFind: nil, fileSearch: listed)
        XCTAssertTrue(presentation.showsNoMatchesRow)
        XCTAssertFalse(presentation.showsFilesSection)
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
        func route(_ url: URL) -> OpenedFileRoute {
            .decide(url, mounts: mounts, appFolder: appFolder)
        }
        XCTAssertEqual(route(inbox), .inbox)
        XCTAssertEqual(route(inside), .mounted)
        XCTAssertEqual(route(outside), .outside)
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
        wait(for: [changed], timeout: 60)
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

    func testTheSidebarListsNoHiddenFolderOnlyForThisDevice() {
        let app = FolderMount(id: MountedFolders.appFolderID, name: "Ganymede", url: appFolder, isAppFolder: true)
        let hidden = MountedFolders.openedFilesMount(base, existing: [app.name])
        let here = MountedFolders.sidebar([app, hidden], thisDevice: true)
        XCTAssertEqual(here.listed, [app])
        XCTAssertEqual(here.hidden, ["Opened Files"])
        let there = MountedFolders.sidebar([app, hidden], thisDevice: false)
        XCTAssertEqual(there.listed, [])
        XCTAssertEqual(there.hidden, [])
    }

    @MainActor
    func testRestoredTabsOfOpenedFilesAreKept() {
        func makeTabs() -> IPadTabStore {
            IPadTabStore(maxLiveWebViews: 4, editorDocumentFactory: { EditorDocument($0, local: { nil }) })
        }
        let mounted = [
            FolderMount(id: MountedFolders.appFolderID, name: "Ganymede", url: appFolder, isAppFolder: true),
            MountedFolders.openedFilesMount(base, existing: ["Ganymede"]),
        ]
        let tabs = makeTabs()
        _ = tabs.openNotebook(path: "Opened Files/Notebooks/trip.ipynb", place: .thisDevice)
        let restored = makeTabs()
        restored.restore(
            from: tabs.restorableTabSet, places: [.thisDevice],
            folders: MountedFolders.restorableFolderNames(mounted))
        XCTAssertEqual(
            restored.allPageTabs.compactMap(\.target.notebookPath), ["Opened Files/Notebooks/trip.ipynb"])
    }

    @MainActor
    func testReferencesIncludeTheIPadsTabs() throws {
        let suite = "OpenedFilesTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        let tabs = IPadTabStore(maxLiveWebViews: 4, editorDocumentFactory: { EditorDocument($0, local: { nil }) })
        _ = tabs.openNotebook(path: "Opened Files/a/pad.ipynb", place: .thisDevice)
        let lastOpen = LastOpen(defaults: defaults)
        lastOpen.tabs = tabs.restorableTabSet.encoded()
        XCTAssertEqual(OpenedFiles.references(recents: [], lastOpen: lastOpen), ["Opened Files/a/pad.ipynb"])
    }

    /// Recents show the folder's name.
    func testACopysFolderIsNamedAsFilesSaysIt() {
        func name(_ path: String) -> String { OpenedFileStore.folderName(for: URL(fileURLWithPath: path)) }
        XCTAssertEqual(name("/g/File Provider Storage/a.ipynb"), "Files")
        XCTAssertEqual(name("/m/Mobile Documents/com~apple~CloudDocs/a.ipynb"), "iCloud Drive")
        XCTAssertEqual(name("/m/com~apple~CloudDocs/Work/a.ipynb"), "Work")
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
        XCTAssertEqual(
            UITestHarness.parse(arguments: ["app", "-UITesting", "--uitest-open-file-on-return", "/tmp/y.ipynb"])?
                .openFileOnReturnPath,
            "/tmp/y.ipynb")
        XCTAssertFalse(config.asksCrashReports)
        XCTAssertFalse(config.withoutOpenedFileWatchers)
        XCTAssertEqual(
            UITestHarness.parse(arguments: ["app", "-UITesting", "--uitest-no-opened-file-watch"])?
                .withoutOpenedFileWatchers,
            true)
        XCTAssertEqual(
            UITestHarness.parse(arguments: ["app", "-UITesting", "--uitest-ask-crash-reports"])?.asksCrashReports,
            true)
        let places = OpenedFileStore.locations(harness: config, support: support)
        XCTAssertEqual(places.directory.path, config.stateDirectory.appendingPathComponent("Opened Files").path)
        XCTAssertEqual(places.index.lastPathComponent, "Opened Files.json")
    }
}
