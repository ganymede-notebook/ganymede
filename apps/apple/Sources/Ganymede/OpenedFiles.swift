import CryptoKit
import Darwin
import Foundation
import Observation

/// Notebooks opened from Files, Mail and other apps on iPad and iPhone
/// (#1409). iOS grants the app the one file, not its folder, and the server
/// saves with a temporary file and a rename, so the app opens a working copy
/// in private storage and writes each save back to the original. Compiled on
/// both platforms, for the tests; only the iPad and iPhone use it.

/// One original and its working copy.
struct OpenedFile: Codable, Equatable, Identifiable, Sendable {
    let id: UUID
    /// The original's security-scoped bookmark.
    var bookmark: Data
    /// Where the original was last found, for matching one whose bookmark
    /// no longer resolves.
    var originalPath: String
    var originalName: String
    /// The working copy, relative to the store's directory: iOS moves the
    /// app's container when it updates the app.
    var copy: String
    /// SHA-256 of the bytes last known to be the same on both sides.
    var baseline: String
    /// Set while the original is being written, which isn't atomic.
    var writing = false
    var lastOpened: Date
    /// The failure the person was last told about, so it is said once.
    var reported: String?
}

/// File and bookmark access, replaced in tests.
struct OpenedFilesAccess: Sendable {
    var startScope: @Sendable (URL) -> Bool = { $0.startAccessingSecurityScopedResource() }
    var stopScope: @Sendable (URL) -> Void = { $0.stopAccessingSecurityScopedResource() }
    var bookmark: @Sendable (URL) throws -> Data = { try $0.bookmarkData() }
    var resolve: @Sendable (Data) throws -> (url: URL, stale: Bool) = { data in
        var stale = false
        let url = try URL(resolvingBookmarkData: data, bookmarkDataIsStale: &stale)
        return (url, stale)
    }
    /// A coordinated read, which has iCloud Drive download the file.
    var read: @Sendable (URL) throws -> Data = { url in
        var coordinationError: NSError?
        var result: Result<Data, Error> = .failure(CocoaError(.fileReadUnknown))
        NSFileCoordinator(filePresenter: nil).coordinate(
            readingItemAt: url, options: [], error: &coordinationError
        ) { actual in
            result = Result { try Data(contentsOf: actual) }
        }
        if let coordinationError { throw coordinationError }
        return try result.get()
    }
    /// One coordinated write: `change` gets the file's bytes and returns
    /// what to put there, or nil to leave it. True if it was written. In
    /// place, since the grant covers the file and no sibling of it.
    var replace: @Sendable (URL, (Data) throws -> Data?) throws -> Bool = { url, change in
        var coordinationError: NSError?
        var result: Result<Bool, Error> = .failure(CocoaError(.fileWriteUnknown))
        NSFileCoordinator(filePresenter: nil).coordinate(
            writingItemAt: url, options: .forMerging, error: &coordinationError
        ) { actual in
            result = Result {
                guard let new = try change(try Data(contentsOf: actual)) else { return false }
                try new.write(to: actual)
                return true
            }
        }
        if let coordinationError { throw coordinationError }
        return try result.get()
    }
    var now: @Sendable () -> Date = { Date() }
}

/// What opening a file does, before the store is involved.
enum OpenedFileRoute: Equatable {
    /// Inside a folder the server serves: opened there.
    case mounted
    /// A copy another app handed over, in `Documents/Inbox`: moved to the
    /// app's folder.
    case inbox
    /// A file that can't be written: copied to the app's folder.
    case readOnly
    case workingCopy

    /// For a notebook that exists. The Inbox is checked first: it is inside
    /// the app's folder, which is mounted.
    static func decide(_ url: URL, mounts: MountTable, appFolder: URL, isWritable: Bool) -> OpenedFileRoute {
        let inbox = appFolder.appendingPathComponent("Inbox", isDirectory: true)
        if AppURL.contains(base: AppURL.resolvedURL(inbox).path, AppURL.resolvedURL(url).path) { return .inbox }
        if mounts.virtualPath(for: url) != nil { return .mounted }
        return isWritable ? .workingCopy : .readOnly
    }
}

/// What a sync does with the working copy and its original.
enum OpenedFileSync: Equatable {
    case nothing
    /// Both changed to the same bytes.
    case adoptBaseline
    case writeOriginal
    case pullOriginal
    case conflict

    static func decide(copy: Data, original: Data, baseline: String, writing: Bool) -> OpenedFileSync {
        let ours = OpenedFileStore.digest(copy)
        let theirs = OpenedFileStore.digest(original)
        if ours == theirs { return ours == baseline ? .nothing : .adoptBaseline }
        // Our own write, cut short: the original has only its start.
        if writing, original.count < copy.count, copy.starts(with: original) { return .writeOriginal }
        if ours == baseline { return .pullOriginal }
        if theirs == baseline { return .writeOriginal }
        return .conflict
    }
}

/// What a sync or an open has to say.
struct OpenedFilesReport: Equatable, Sendable {
    var messages: [String] = []
    /// A file was added to the app's folder: sidebars list again.
    var addedToAppFolder = false

    mutating func add(_ other: OpenedFilesReport) {
        messages += other.messages
        addedToAppFolder = addedToAppFolder || other.addedToAppFolder
    }
}

/// The working copies and their index. Each original has its own directory
/// in `directory`, so kernel permissions (kept by path) and files written
/// beside a notebook are never shared between originals. `index` is beside
/// `directory`, not in it, where the server can't reach it.
final class OpenedFileStore: @unchecked Sendable {
    /// What opening a file came to.
    struct Opened: Sendable {
        /// The notebook to open.
        var file: Result<URL, Error>
        /// The record to watch, for a working copy.
        var record: UUID?
        var report = OpenedFilesReport()
    }

    static let directoryName = "Opened Files"
    static let pruneAge: TimeInterval = 30 * 24 * 60 * 60

    let directory: URL
    private let index: URL
    private let appFolder: URL
    private let access: OpenedFilesAccess

    private let lock = NSLock()
    private var entries: [UUID: OpenedFile] = [:]
    private var queues: [UUID: DispatchQueue] = [:]
    private var loadProblem: String?
    private var toldSaveProblem = false
    /// Opening and pruning, one at a time. Each record also has its own
    /// queue, so a slow original holds up only itself.
    private let openQueue = DispatchQueue(label: "ganymede.opened-files")

    init(directory: URL, index: URL, appFolder: URL, access: OpenedFilesAccess = OpenedFilesAccess()) {
        self.directory = directory
        self.index = index
        self.appFolder = appFolder
        self.access = access
        load()
    }

    static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// Where the copies and the index go: Application Support, or a UI
    /// test's state directory.
    static func locations(harness: UITestHarness.Config?, support: URL) -> (directory: URL, index: URL) {
        let base = harness?.stateDirectory ?? support
        return (
            base.appendingPathComponent(directoryName, isDirectory: true),
            base.appendingPathComponent(directoryName + ".json", isDirectory: false)
        )
    }

    var records: [OpenedFile] {
        lock.withLock { Array(entries.values) }
    }

    func record(_ id: UUID) -> OpenedFile? {
        lock.withLock { entries[id] }
    }

    func copyURL(_ record: OpenedFile) -> URL {
        directory.appendingPathComponent(record.copy, isDirectory: false)
    }

    // MARK: Index

    private func load() {
        guard FileManager.default.fileExists(atPath: index.path) else { return }
        do {
            let saved = try JSONDecoder().decode([OpenedFile].self, from: Data(contentsOf: index))
            entries = Dictionary(saved.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        } catch {
            // Kept aside, so the next save doesn't overwrite it.
            let aside = index.appendingPathExtension("unreadable")
            try? FileManager.default.removeItem(at: aside)
            var kept = "It is now at “\(aside.lastPathComponent)”."
            do {
                try FileManager.default.moveItem(at: index, to: aside)
            } catch {
                kept = "It couldn’t be moved aside: \(error.localizedDescription)"
            }
            loadProblem = "Ganymede couldn’t read its list of opened files, so saves of notebooks opened before "
                + "no longer reach their originals. Open them again from where they are. \(kept)"
        }
    }

    /// Why the index couldn't be read at launch, once.
    func takeLoadProblem() -> String? {
        lock.withLock {
            let problem = loadProblem
            loadProblem = nil
            return problem
        }
    }

    /// Writes the index with `record` added, changed or (with `remove`) gone.
    private func save(_ record: OpenedFile, remove: Bool = false) throws {
        try lock.withLock {
            entries[record.id] = remove ? nil : record
            try FileManager.default.createDirectory(
                at: index.deletingLastPathComponent(), withIntermediateDirectories: true)
            let sorted = entries.values.sorted { $0.copy < $1.copy }
            try JSONEncoder().encode(sorted).write(to: index, options: .atomic)
            toldSaveProblem = false
        }
    }

    private func save(_ record: OpenedFile, reportingTo report: inout OpenedFilesReport) {
        do {
            try save(record)
        } catch {
            let tell: Bool = lock.withLock {
                defer { toldSaveProblem = true }
                return !toldSaveProblem
            }
            if tell {
                report.messages.append(
                    "Ganymede couldn’t save its list of opened files: \(error.localizedDescription)")
            }
        }
    }

    // MARK: Opening

    /// Opens `url`, which another app asked for: the notebook to show is the
    /// file itself, a copy in the app's folder, or a working copy.
    func open(_ url: URL, mounts: MountTable) async -> Opened {
        await run(on: openQueue) { self.openNow(url, mounts: mounts) }
    }

    private func openNow(_ url: URL, mounts: MountTable) -> Opened {
        let accessing = access.startScope(url)
        defer { if accessing { access.stopScope(url) } }
        do {
            try LinkFolders.checkNotebook(url)
            let writable = (try? url.resourceValues(forKeys: [.isWritableKey]))?.isWritable ?? true
            switch OpenedFileRoute.decide(url, mounts: mounts, appFolder: appFolder, isWritable: writable) {
            case .mounted:
                return Opened(file: .success(url))
            case .inbox:
                return try importInbox(url)
            case .readOnly:
                return try importReadOnly(url)
            case .workingCopy:
                return try openWorkingCopy(url)
            }
        } catch {
            return Opened(file: .failure(error))
        }
    }

    func importInbox(_ url: URL) throws -> Opened {
        let target = freeURL(in: appFolder, name: url.lastPathComponent)
        try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
        try FileManager.default.moveItem(at: url, to: target)
        return Opened(file: .success(target), report: OpenedFilesReport(addedToAppFolder: true))
    }

    func importReadOnly(_ url: URL) throws -> Opened {
        let data = try access.read(url)
        let target = freeURL(in: appFolder, name: url.lastPathComponent)
        try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
        try data.write(to: target, options: .atomic)
        let message = "“\(url.lastPathComponent)” can’t be changed where it is, so Ganymede copied it to its "
            + "folder as “\(target.lastPathComponent)”. Changes aren’t saved to the original."
        return Opened(
            file: .success(target),
            report: OpenedFilesReport(messages: [message], addedToAppFolder: true))
    }

    private func openWorkingCopy(_ url: URL) throws -> Opened {
        if var record = match(url) {
            return try queue(record.id).sync {
                record = self.record(record.id) ?? record
                record.bookmark = try access.bookmark(url)
                record.originalPath = AppURL.resolvedURL(url).path
                record.originalName = url.lastPathComponent
                record.lastOpened = access.now()
                var opened = Opened(file: .success(copyURL(record)), record: record.id)
                if locate(&record, report: &opened.report) == nil {
                    // The copy is gone: made again from the original.
                    let data = try access.read(url)
                    try writeCopy(data, to: copyURL(record))
                    record.baseline = Self.digest(data)
                    record.writing = false
                    try save(record)
                } else {
                    try save(record)
                    opened.report.add(syncNow(record.id))
                }
                let current = self.record(record.id) ?? record
                opened.file = .success(copyURL(current))
                return opened
            }
        }
        let data = try access.read(url)
        let id = UUID()
        let used = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
            + records.map { ($0.copy as NSString).deletingLastPathComponent }
        let folder = MountedFolders.uniqueName(
            from: url.deletingLastPathComponent().lastPathComponent, existing: used)
        // The server hides names that start with a dot.
        var name = String(url.lastPathComponent.drop { $0 == "." })
        if name.lowercased() == "ipynb" { name = "Notebook.ipynb" }
        let record = OpenedFile(
            id: id, bookmark: try access.bookmark(url), originalPath: AppURL.resolvedURL(url).path,
            originalName: url.lastPathComponent, copy: "\(folder)/\(name)",
            baseline: Self.digest(data), lastOpened: access.now())
        let target = copyURL(record)
        do {
            try writeCopy(data, to: target)
            try save(record)
        } catch {
            lock.withLock { entries[id] = nil }
            try? FileManager.default.removeItem(at: target.deletingLastPathComponent())
            throw error
        }
        return Opened(file: .success(target), record: id)
    }

    /// The record of the original at `url`, so opening it again uses the
    /// same copy.
    private func match(_ url: URL) -> OpenedFile? {
        let target = AppURL.resolvedURL(url).path
        let all = records
        // The path it was at first, which needs no other bookmark resolved.
        let ordered = all.filter { $0.originalPath == target } + all.filter { $0.originalPath != target }
        return ordered.first { record in
            guard let found = try? access.resolve(record.bookmark) else { return record.originalPath == target }
            return AppURL.resolvedURL(found.url).path == target
        }
    }

    private func writeCopy(_ data: Data, to url: URL) throws {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url, options: .atomic)
    }

    /// `name` in `folder`, or `name 2`, `name 3`… when taken.
    private func freeURL(in folder: URL, name: String) -> URL {
        let stem = (name as NSString).deletingPathExtension
        let ext = (name as NSString).pathExtension
        var candidate = folder.appendingPathComponent(name, isDirectory: false)
        var n = 2
        while FileManager.default.fileExists(atPath: candidate.path) {
            candidate = folder.appendingPathComponent("\(stem) \(n).\(ext)", isDirectory: false)
            n += 1
        }
        return candidate
    }

    /// The working copy of `record`. One renamed in the app (the only
    /// notebook left in its directory) is recorded under its new name; the
    /// original keeps its own.
    private func locate(_ record: inout OpenedFile, report: inout OpenedFilesReport) -> URL? {
        let recorded = copyURL(record)
        if FileManager.default.fileExists(atPath: recorded.path) { return recorded }
        let folder = recorded.deletingLastPathComponent()
        let found = notebooks(in: folder)
        guard found.count == 1 else { return nil }
        record.copy = "\(folder.lastPathComponent)/\(found[0])"
        save(record, reportingTo: &report)
        return copyURL(record)
    }

    private func notebooks(in folder: URL) -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [])
            .filter { !$0.hasPrefix(".") && ($0 as NSString).pathExtension.lowercased() == "ipynb" }
    }

    // MARK: Sync

    /// Brings a record's copy and original together, one sync at a time for
    /// each record.
    func sync(_ id: UUID) async -> OpenedFilesReport {
        await run(on: queue(id)) { self.syncNow(id) }
    }

    func syncAll() async -> OpenedFilesReport {
        var report = OpenedFilesReport()
        await withTaskGroup(of: OpenedFilesReport.self) { group in
            for record in records {
                group.addTask { await self.sync(record.id) }
            }
            for await one in group { report.add(one) }
        }
        return report
    }

    /// On the record's queue.
    private func syncNow(_ id: UUID) -> OpenedFilesReport {
        var report = OpenedFilesReport()
        guard var record = self.record(id) else { return report }
        let name = record.originalName
        guard let copy = locate(&record, report: &report) else {
            // No notebook left: it was deleted, which is the person's to do.
            if notebooks(in: copyURL(record).deletingLastPathComponent()).count > 1 {
                fail(&record, "lost", "Ganymede can’t tell which notebook is its copy of “\(name)”, so changes "
                    + "aren’t saved to the original. Open the original again for a fresh copy.", report: &report)
            }
            return report
        }
        let original: URL
        let stale: Bool
        do {
            (original, stale) = try access.resolve(record.bookmark)
            // Deleted in Files: writing there would hide the edits.
            if original.pathComponents.contains(where: { $0.hasPrefix(".Trash") }) {
                throw CocoaError(.fileNoSuchFile)
            }
        } catch {
            fail(&record, unreachable: name, error, report: &report)
            return report
        }
        let accessing = access.startScope(original)
        defer { if accessing { access.stopScope(original) } }

        // Again if either side changes while this one is at work.
        for _ in 0..<5 {
            let ours: Data
            do {
                ours = try Data(contentsOf: copy)
            } catch {
                fail(&record, "copy", "Ganymede couldn’t read its copy of “\(name)”: \(error.localizedDescription)", report: &report)
                return report
            }
            let theirs: Data
            do {
                theirs = try access.read(original)
            } catch {
                fail(&record, unreachable: name, error, report: &report)
                return report
            }
            if stale, let fresh = try? access.bookmark(original) { record.bookmark = fresh }
            record.originalPath = AppURL.resolvedURL(original).path
            record.originalName = original.lastPathComponent

            switch OpenedFileSync.decide(copy: ours, original: theirs, baseline: record.baseline, writing: record.writing) {
            case .nothing, .adoptBaseline:
                succeed(&record, baseline: Self.digest(ours), report: &report)
                return report
            case .pullOriginal:
                do {
                    guard try Data(contentsOf: copy) == ours else { continue }
                    try theirs.write(to: copy, options: .atomic)
                } catch {
                    fail(&record, "pull", "Ganymede couldn’t update its copy of “\(name)”: \(error.localizedDescription)", report: &report)
                    return report
                }
                succeed(&record, baseline: Self.digest(theirs), report: &report)
                return report
            case .conflict:
                let stem = (record.originalName as NSString).deletingPathExtension
                let aside = freeURL(in: appFolder, name: "\(stem) (edited in Ganymede).ipynb")
                do {
                    try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
                    try ours.write(to: aside, options: .atomic)
                    guard try Data(contentsOf: copy) == ours else {
                        try FileManager.default.removeItem(at: aside)
                        continue
                    }
                    try theirs.write(to: copy, options: .atomic)
                } catch {
                    fail(&record, "conflict", "“\(name)” changed both in Ganymede and where it came from, and Ganymede "
                        + "couldn’t keep both: \(error.localizedDescription)", report: &report)
                    return report
                }
                succeed(&record, baseline: Self.digest(theirs), report: &report)
                let parent = original.deletingLastPathComponent().lastPathComponent
                report.messages.append(
                    "“\(record.originalName)” changed both in Ganymede and where it came from. Your Ganymede edits "
                        + "are in “\(aside.lastPathComponent)” in the Ganymede folder. The other version is still "
                        + "in “\(parent)”, and is what the opened notebook now shows.")
                report.addedToAppFolder = true
                return report
            case .writeOriginal:
                let wrote: Bool
                do {
                    wrote = try access.replace(original) { current in
                        // Looked at again under the same claim that replaces
                        // it, so nothing slips in between.
                        guard OpenedFileSync.decide(
                            copy: ours, original: current, baseline: record.baseline, writing: record.writing
                        ) == .writeOriginal else { return nil }
                        record.writing = true
                        try save(record)
                        return ours
                    }
                } catch {
                    fail(&record, "write", "Ganymede couldn’t save to the original “\(name)”: "
                        + "\(error.localizedDescription) Your changes are kept in Ganymede, and it tries again later.",
                        report: &report)
                    return report
                }
                guard wrote else { continue }
                succeed(&record, baseline: Self.digest(ours), report: &report)
                if (try? Data(contentsOf: copy)) != ours { continue }
                return report
            }
        }
        // Still changing: the next trigger takes it from here.
        return report
    }

    private func succeed(_ record: inout OpenedFile, baseline: String, report: inout OpenedFilesReport) {
        record.baseline = baseline
        record.writing = false
        record.reported = nil
        if record != self.record(record.id) { save(record, reportingTo: &report) }
    }

    private func fail(
        _ record: inout OpenedFile, unreachable name: String, _ error: Error, report: inout OpenedFilesReport
    ) {
        fail(&record, "unreachable", "Ganymede couldn’t reach the original “\(name)”: \(error.localizedDescription) "
            + "Your copy is kept in Ganymede, and it tries again later.", report: &report)
    }

    /// Says `message` once for each distinct failure of this record.
    private func fail(_ record: inout OpenedFile, _ kind: String, _ message: String, report: inout OpenedFilesReport) {
        let key = "\(kind): \(message)"
        guard record.reported != key else { return }
        record.reported = key
        report.messages.append(message)
        save(record, reportingTo: &report)
    }

    // MARK: Pruning

    /// Drops copies not opened for 30 days that hold nothing the original
    /// lacks and that nothing will reopen (`references`: paths of the
    /// notebooks to reopen and the recents).
    func prune(references: [String]) async -> OpenedFilesReport {
        await run(on: openQueue) { self.pruneNow(references: references) }
    }

    private func pruneNow(references: [String]) -> OpenedFilesReport {
        var report = OpenedFilesReport()
        for id in records.map(\.id) {
            queue(id).sync {
                guard var record = self.record(id),
                      access.now().timeIntervalSince(record.lastOpened) > Self.pruneAge
                else { return }
                let copy = locate(&record, report: &report)
                // By the end of the path: the container's part changes.
                guard !references.contains(where: { ("/" + $0).hasSuffix("/" + record.copy) }) else { return }
                let folder = copyURL(record).deletingLastPathComponent()
                if let copy {
                    guard !record.writing, let data = try? Data(contentsOf: copy),
                          Self.digest(data) == record.baseline
                    else { return }
                }
                // Files a cell wrote beside the notebook are the person's.
                let left = ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [])
                    .filter { !$0.hasPrefix(".") && $0 != copy?.lastPathComponent }
                guard left.isEmpty else { return }
                do {
                    if FileManager.default.fileExists(atPath: folder.path) {
                        try FileManager.default.removeItem(at: folder)
                    }
                    try save(record, remove: true)
                } catch {
                    report.messages.append(
                        "Ganymede couldn’t remove an old copy of “\(record.originalName)”: \(error.localizedDescription)")
                }
            }
        }
        return report
    }

    // MARK: Queues

    private func queue(_ id: UUID) -> DispatchQueue {
        lock.withLock {
            if let queue = queues[id] { return queue }
            let queue = DispatchQueue(label: "ganymede.opened-file")
            queues[id] = queue
            return queue
        }
    }

    /// Off the main actor: reads and writes wait on file providers.
    private func run<T: Sendable>(on queue: DispatchQueue, _ work: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { done in
            queue.async { done.resume(returning: work()) }
        }
    }
}

/// Calls `onChange` shortly after a directory's entries change. Saves from
/// the page, agents and Shortcuts land by rename, which changes them.
final class OpenedFileWatcher: @unchecked Sendable {
    private let source: DispatchSourceFileSystemObject
    private let queue = DispatchQueue(label: "ganymede.opened-file-watcher")
    /// Only used on `queue`.
    private var pending: DispatchWorkItem?
    private let debounce: TimeInterval
    private let onChange: @Sendable () -> Void

    init?(directory: URL, debounce: TimeInterval = 0.3, onChange: @escaping @Sendable () -> Void) {
        let descriptor = Darwin.open(directory.path, O_EVTONLY)
        guard descriptor >= 0 else { return nil }
        source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: descriptor, eventMask: .write, queue: queue)
        self.debounce = debounce
        self.onChange = onChange
        source.setEventHandler { [weak self] in self?.schedule() }
        source.setCancelHandler { Darwin.close(descriptor) }
        source.resume()
    }

    private func schedule() {
        pending?.cancel()
        let onChange = onChange
        let work = DispatchWorkItem { onChange() }
        pending = work
        queue.asyncAfter(deadline: .now() + debounce, execute: work)
    }

    deinit { source.cancel() }
}

/// The app's opened files: the store, a watcher for each copy, and what to
/// tell the person.
@MainActor
@Observable
final class OpenedFiles {
    static let shared = OpenedFiles(store: standardStore())

    /// Failures and conflicts, for an alert.
    private(set) var message: String?
    /// Called when a file was added to the app's folder.
    @ObservationIgnored var filesAdded: @MainActor () -> Void = {}

    @ObservationIgnored let store: OpenedFileStore
    @ObservationIgnored private var watchers: [UUID: OpenedFileWatcher] = [:]
    @ObservationIgnored private var started = false

    init(store: OpenedFileStore) {
        self.store = store
    }

    private static func standardStore() -> OpenedFileStore {
        let files = FileManager.default
        let support = files.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let places = OpenedFileStore.locations(harness: UITestHarness.active, support: support)
        let appFolder = UITestHarness.active?.root ?? files.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return OpenedFileStore(directory: places.directory, index: places.index, appFolder: appFolder)
    }

    /// At launch: drops old copies, watches the rest (a restored tab or a
    /// recent opens one without `open`) and syncs them.
    func start(references: [String]) async {
        guard !started else { return }
        started = true
        if let problem = store.takeLoadProblem() { tell(OpenedFilesReport(messages: [problem])) }
        tell(await store.prune(references: references))
        for record in store.records { watch(record.id) }
        await syncAll()
    }

    func open(_ url: URL, mounts: MountTable) async -> Result<URL, Error> {
        let opened = await store.open(url, mounts: mounts)
        if let id = opened.record { watch(id) }
        tell(opened.report)
        return opened.file
    }

    func syncAll() async {
        tell(await store.syncAll())
    }

    func dismissMessage() {
        message = nil
    }

    /// Again at each open: a copy made again may be in a new directory,
    /// which the old watcher doesn't see.
    private func watch(_ id: UUID) {
        guard let record = store.record(id) else { return }
        let folder = store.copyURL(record).deletingLastPathComponent()
        watchers[id] = OpenedFileWatcher(directory: folder) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.tell(await self.store.sync(id))
            }
        }
    }

    func tell(_ report: OpenedFilesReport) {
        if report.addedToAppFolder { filesAdded() }
        for text in report.messages {
            if let shown = message {
                if !shown.contains(text) { message = shown + "\n\n" + text }
            } else {
                message = text
            }
        }
    }

    /// The paths that keep a copy from being pruned.
    nonisolated static func references(recents: [URL], lastOpen: LastOpen) -> [String] {
        var paths = recents.map(\.path)
        if let notebook = lastOpen.notebook, notebook.machine == nil { paths.append(notebook.path) }
        for tab in IPadRestorableTabSet(saved: lastOpen.tabs)?.tabs ?? [] {
            if case .page(let target, _, _, _, _) = tab, let path = target.notebookPath { paths.append(path) }
        }
        return paths
    }
}
