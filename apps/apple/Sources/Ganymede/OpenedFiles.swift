import CryptoKit
import Darwin
import Foundation
import Observation

/// Notebooks opened from Files, Mail and other apps on iPad and iPhone
/// (#1409). iOS grants the app the one file, not its folder, and the server
/// saves with a temporary file and a rename, so the app opens a working copy
/// in private storage and writes each save back to the original. Compiled on
/// both platforms, for the tests; only the iPad and iPhone use it.
///
/// The copy is followed on evidence only: the path it is at, its inode
/// (which a rename keeps and an atomic save changes, so it is read again at
/// each sync) and the page's reports of renames and deletes. A record whose
/// copy can't be found that way is detached, and nothing more is written to
/// its original: another notebook's bytes must never land there.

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
    /// The copy's inode; nil until the copy is made.
    var identity: UInt64?
    /// The copy is gone with nothing to say where: nothing is written back
    /// until the original is opened again.
    var detached = false
    /// SHA-256 of the bytes last known to be the same on both sides.
    var baseline: String
    /// Set while the original is being written, which isn't atomic. The bytes
    /// written are kept beside the index until the baseline is saved.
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
    /// Exchanges two files of one volume, atomically.
    var swap: @Sendable (URL, URL) throws -> Void = { first, second in
        let code = first.withUnsafeFileSystemRepresentation { from in
            second.withUnsafeFileSystemRepresentation { to -> Int32 in
                guard let from, let to else { return EINVAL }
                return renamex_np(from, to, UInt32(RENAME_SWAP)) == 0 ? 0 : errno
            }
        }
        guard code == 0 else { throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO) }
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
    /// Anywhere else: a working copy, or for a file that can't be written
    /// (known once it is read) a copy in the app's folder.
    case outside

    /// For a notebook that exists. The Inbox is checked first: it is inside
    /// the app's folder, which is mounted.
    static func decide(_ url: URL, mounts: MountTable, appFolder: URL) -> OpenedFileRoute {
        let inbox = appFolder.appendingPathComponent("Inbox", isDirectory: true)
        if AppURL.contains(base: AppURL.resolvedURL(inbox).path, AppURL.resolvedURL(url).path) { return .inbox }
        return mounts.virtualPath(for: url) == nil ? .outside : .mounted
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

    /// `pending` is what a write that was never recorded as done was
    /// writing.
    static func decide(copy: Data, original: Data, baseline: String, pending: [Data]) -> OpenedFileSync {
        let ours = OpenedFileStore.digest(copy)
        let theirs = OpenedFileStore.digest(original)
        if ours == theirs { return ours == baseline ? .nothing : .adoptBaseline }
        // Our own write, whole or cut short: the original has what was being
        // written, or its start, whatever the copy holds by now.
        if pending.contains(where: { $0.starts(with: original) }) { return .writeOriginal }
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

/// Which of several files asked for together is the one to show: the last
/// asked for, however long each takes to open.
struct OpenOrder {
    private var asked = 0
    private var shown = 0

    mutating func ask() -> Int {
        asked += 1
        return asked
    }

    /// Whether the file of `ticket` is still the one to show.
    mutating func show(_ ticket: Int) -> Bool {
        guard ticket > shown else { return false }
        shown = ticket
        return true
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
    /// Records synced at once: each may wait on a file provider.
    static let syncLimit = 4

    let directory: URL
    private let index: URL
    private let appFolder: URL
    private let access: OpenedFilesAccess

    private let lock = NSLock()
    private var entries: [UUID: OpenedFile] = [:]
    private var queues: [UUID: DispatchQueue] = [:]
    /// Callers of the next sync of a record; there while one runs. However
    /// many ask, one is queued behind it, so a stalled original holds one
    /// thread.
    private var waiting: [UUID: [CheckedContinuation<OpenedFilesReport, Never>]] = [:]
    private var loadProblem: String?
    private var toldSaveProblem = false
    /// Matching or reserving a record and taking a name in the app's folder,
    /// one at a time. Nothing here waits on a file provider.
    private let openQueue = DispatchQueue(label: "ganymede.opened-files")
    /// Everything that may wait on one. Each record also has its own queue,
    /// so a slow original holds up only itself.
    private let workers = DispatchQueue(label: "ganymede.opened-files.work", attributes: .concurrent)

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

    /// On `lock`.
    private func writeIndex() throws {
        try FileManager.default.createDirectory(
            at: index.deletingLastPathComponent(), withIntermediateDirectories: true)
        let sorted = entries.values.sorted { $0.copy < $1.copy }
        try JSONEncoder().encode(sorted).write(to: index, options: .atomic)
        toldSaveProblem = false
    }

    /// Writes the index with `record` added or changed. Where its copy is
    /// stays as `relocate` last left it: a rename can arrive while a sync
    /// holds an older `record`.
    private func save(_ record: OpenedFile) throws {
        try lock.withLock {
            var merged = record
            if let current = entries[record.id] {
                merged.copy = current.copy
                merged.identity = current.identity
                merged.detached = current.detached
            }
            entries[record.id] = merged
            try writeIndex()
        }
    }

    /// Changes where the copy of `id` is.
    private func relocate(
        _ id: UUID, report: inout OpenedFilesReport, _ change: (inout OpenedFile) -> Void
    ) {
        do {
            try lock.withLock {
                guard var record = entries[id] else { return }
                change(&record)
                guard record != entries[id] else { return }
                entries[id] = record
                try writeIndex()
            }
        } catch {
            saveFailed(error, report: &report)
        }
    }

    private func remove(_ id: UUID) throws {
        try lock.withLock {
            entries[id] = nil
            try writeIndex()
        }
    }

    /// False if the index couldn't be written.
    @discardableResult
    private func save(_ record: OpenedFile, reportingTo report: inout OpenedFilesReport) -> Bool {
        do {
            try save(record)
            return true
        } catch {
            saveFailed(error, report: &report)
            return false
        }
    }

    private func saveFailed(_ error: Error, report: inout OpenedFilesReport) {
        let tell: Bool = lock.withLock {
            defer { toldSaveProblem = true }
            return !toldSaveProblem
        }
        if tell {
            report.messages.append("Ganymede couldn’t save its list of opened files: \(error.localizedDescription)")
        }
    }

    // MARK: Bytes being written

    /// Beside the index, out of the server's reach.
    private func pendingFolder(_ id: UUID) -> URL {
        sideFolder("Pending", id)
    }

    private func sideFolder(_ kind: String, _ id: UUID) -> URL {
        index.deletingLastPathComponent()
            .appendingPathComponent("\(Self.directoryName) \(kind)", isDirectory: true)
            .appendingPathComponent(id.uuidString, isDirectory: true)
    }

    private func pendingWrites(_ id: UUID) -> [Data] {
        let folder = pendingFolder(id)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        // One that can't be read is no evidence: the sync then keeps both.
        return names.compactMap { try? Data(contentsOf: folder.appendingPathComponent($0)) }
    }

    /// Keeps `bytes`, about to replace `current`. An earlier write that
    /// `current` is the start of is kept too, so that it is still known as
    /// ours if this one changes nothing.
    private func keepPending(_ id: UUID, _ bytes: Data, replacing current: Data, baseline: String) throws {
        let folder = pendingFolder(id)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let mine = Self.digest(bytes)
        var kept = Self.digest(current) == baseline
        for name in try FileManager.default.contentsOfDirectory(atPath: folder.path) where name != mine {
            let file = folder.appendingPathComponent(name)
            if !kept, (try? Data(contentsOf: file))?.starts(with: current) == true {
                kept = true
            } else {
                try FileManager.default.removeItem(at: file)
            }
        }
        try bytes.write(to: folder.appendingPathComponent(mine), options: .atomic)
    }

    /// A leftover does no harm: it is read only while `writing` is set, and
    /// the next write clears it.
    private func removePending(_ id: UUID) {
        try? FileManager.default.removeItem(at: pendingFolder(id))
    }

    // MARK: Saves held

    /// A save that could neither go to the app's folder nor back into the
    /// copy waits here until it can be kept.
    private func heldSaves(_ id: UUID) -> [URL] {
        let folder = sideFolder("Held", id)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        return names.sorted().map { folder.appendingPathComponent($0, isDirectory: false) }
    }

    /// Moves `file` to where `heldSaves` finds it, or leaves it where it is.
    private func hold(_ file: URL, of record: OpenedFile) -> URL {
        let folder = sideFolder("Held", record.id)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let target = freeURL(in: folder, name: asideName(record))
            try FileManager.default.moveItem(at: file, to: target)
            return target
        } catch {
            return file
        }
    }

    private func failHeld(_ record: inout OpenedFile, _ file: URL, report: inout OpenedFilesReport) {
        // No error text: said once, however the next try fails.
        fail(&record, "held", "A newer save of “\(record.originalName)” couldn’t be kept in the Ganymede folder or put "
            + "back into Ganymede’s copy. Ganymede holds it as “\(file.lastPathComponent)” and moves it to the Ganymede "
            + "folder when it can. Until then the original and the copy aren’t synced.", report: &report)
    }

    // MARK: Where the copy is

    /// The inode of what is at `url`, or nil if nothing is.
    private static func identity(of url: URL) throws -> UInt64? {
        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            return (attributes[.systemFileNumber] as? NSNumber)?.uint64Value
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return nil
        }
    }

    /// `url` below the store's directory, or nil.
    private func relativePath(_ url: URL) -> String? {
        let root = AppURL.resolvedURL(directory).path
        let path = AppURL.resolvedURL(url).path
        guard path != root, AppURL.contains(base: root, path) else { return nil }
        return String(path.dropFirst(root.count + 1))
    }

    /// The notebook in the store with that inode, relative to its directory.
    private func notebook(withIdentity identity: UInt64) -> String? {
        guard let found = FileManager.default.enumerator(atPath: directory.path) else { return nil }
        for case let path as String in found {
            guard Self.isNotebook(path), !path.split(separator: "/").contains(where: { $0.hasPrefix(".") }),
                  (try? Self.identity(of: directory.appendingPathComponent(path))) == identity
            else { continue }
            return path
        }
        return nil
    }

    private static func isNotebook(_ path: String) -> Bool {
        (path as NSString).pathExtension.lowercased() == "ipynb"
    }

    /// The working copy of `id`, found by its inode where it was renamed or
    /// moved in the store, else the file at its path (a save replaces the
    /// inode). With neither, the record is detached and the result is nil.
    private func locate(_ id: UUID, report: inout OpenedFilesReport) throws -> URL? {
        guard let record = self.record(id), !record.detached, let identity = record.identity else { return nil }
        let recorded = copyURL(record)
        let here = try Self.identity(of: recorded)
        if here == identity { return recorded }
        if let moved = notebook(withIdentity: identity) {
            relocate(id, report: &report) { $0.copy = moved }
            return directory.appendingPathComponent(moved, isDirectory: false)
        }
        if let here {
            relocate(id, report: &report) { $0.identity = here }
            return recorded
        }
        detach(id, report: &report)
        return nil
    }

    /// Stops writing back for `id`, whose copy is gone. Notebooks left beside
    /// it that hold edits may be it, renamed: they are copied to the app's
    /// folder, since the sidebar doesn't list where they are.
    private func detach(_ id: UUID, report: inout OpenedFilesReport) {
        var first = false
        relocate(id, report: &report) {
            first = !$0.detached
            $0.detached = true
        }
        guard first, let record = self.record(id) else { return }
        let folder = copyURL(record).deletingLastPathComponent()
        let others = Set(records.filter { $0.id != id && !$0.detached }.map { copyURL($0).path })
        let edited = ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [])
            .filter { !$0.hasPrefix(".") && Self.isNotebook($0) }
            .sorted()
            .filter { name in
                let file = folder.appendingPathComponent(name, isDirectory: false)
                guard !others.contains(file.path) else { return false }
                // One that can't be read is taken to hold edits.
                return (try? Data(contentsOf: file)).map { Self.digest($0) != record.baseline } ?? true
            }
        guard !edited.isEmpty else { return }
        var kept: [String] = []
        for name in edited {
            do {
                let target = try openQueue.sync {
                    let target = freeURL(in: appFolder, name: name)
                    try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
                    try FileManager.default.copyItem(at: folder.appendingPathComponent(name), to: target)
                    return target
                }
                kept.append("“\(name)” is copied to the Ganymede folder as “\(target.lastPathComponent)”.")
                report.addedToAppFolder = true
            } catch {
                kept.append("“\(name)” couldn’t be copied to the Ganymede folder: \(error.localizedDescription)")
            }
        }
        report.messages.append(
            "Ganymede can’t tell which notebook is its copy of “\(record.originalName)”, so changes aren’t saved "
                + "to the original. " + kept.joined(separator: " "))
    }

    /// The page reports that `from` is now `to`, both local paths.
    func moved(from: String, to: String) -> (ids: [UUID], report: OpenedFilesReport) {
        let old = AppURL.resolvedURL(URL(fileURLWithPath: from)).path
        let new = AppURL.resolvedURL(URL(fileURLWithPath: to)).path
        var report = OpenedFilesReport()
        var ids: [UUID] = []
        for record in records where !record.detached && record.identity != nil {
            let path = AppURL.resolvedURL(copyURL(record)).path
            guard AppURL.contains(base: old, path) else { continue }
            let target = URL(fileURLWithPath: new + path.dropFirst(old.count), isDirectory: false)
            // Only what the disk bears out: a page can report a move late,
            // or a second time.
            guard !FileManager.default.fileExists(atPath: path),
                  let identity = try? Self.identity(of: target)
            else { continue }
            ids.append(record.id)
            if let relative = relativePath(target), Self.isNotebook(relative) {
                relocate(record.id, report: &report) {
                    $0.copy = relative
                    $0.identity = identity
                }
            } else {
                relocate(record.id, report: &report) { $0.detached = true }
                report.messages.append(
                    "“\(target.lastPathComponent)” was moved, so its saves no longer reach the original "
                        + "“\(record.originalName)”.")
            }
        }
        return (ids, report)
    }

    /// The page reports that `path`, a local path, was deleted.
    func deleted(_ path: String) -> (ids: [UUID], report: OpenedFilesReport) {
        let gone = AppURL.resolvedURL(URL(fileURLWithPath: path)).path
        var report = OpenedFilesReport()
        var ids: [UUID] = []
        for record in records where !record.detached && record.identity != nil {
            guard AppURL.contains(base: gone, AppURL.resolvedURL(copyURL(record)).path),
                  // Not a late report, with the copy made again since.
                  (try? Self.identity(of: copyURL(record))) != record.identity
            else { continue }
            ids.append(record.id)
            detach(record.id, report: &report)
        }
        return (ids, report)
    }

    // MARK: Opening

    /// Opens `url`, which another app asked for: the notebook to show is the
    /// file itself, a copy in the app's folder, or a working copy.
    func open(_ url: URL, mounts: MountTable) async -> Opened {
        await run(on: workers) { self.openNow(url, mounts: mounts) }
    }

    private func openNow(_ url: URL, mounts: MountTable) -> Opened {
        let accessing = access.startScope(url)
        defer { if accessing { access.stopScope(url) } }
        do {
            // By its path alone, before anything is read.
            switch OpenedFileRoute.decide(url, mounts: mounts, appFolder: appFolder) {
            case .mounted:
                return Opened(file: .success(url))
            case .inbox:
                try LinkFolders.checkNotebook(url)
                return try openQueue.sync { try importInbox(url) }
            case .outside:
                break
            }
            let data = try readNotebook(url)
            if (try? url.resourceValues(forKeys: [.isWritableKey]))?.isWritable == false {
                return try openQueue.sync { try importReadOnly(url, data) }
            }
            return try openWorkingCopy(url, data)
        } catch {
            return Opened(file: .failure(error))
        }
    }

    /// Reads before looking: the coordinated read fetches a file that isn't
    /// on the device yet, which an existence check would report missing.
    private func readNotebook(_ url: URL) throws -> Data {
        guard Self.isNotebook(url.lastPathComponent) else {
            throw LinkFolderError.notNotebook(url.lastPathComponent)
        }
        do {
            return try access.read(url)
        } catch {
            // Missing or a folder, as a link says it.
            try LinkFolders.checkNotebook(url)
            throw error
        }
    }

    private func importInbox(_ url: URL) throws -> Opened {
        let target = freeURL(in: appFolder, name: url.lastPathComponent)
        try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
        try FileManager.default.moveItem(at: url, to: target)
        return Opened(file: .success(target), report: OpenedFilesReport(addedToAppFolder: true))
    }

    private func importReadOnly(_ url: URL, _ data: Data) throws -> Opened {
        let target = freeURL(in: appFolder, name: url.lastPathComponent)
        try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
        try data.write(to: target, options: .atomic)
        let message = "“\(url.lastPathComponent)” can’t be changed where it is, so Ganymede copied it to its "
            + "folder as “\(target.lastPathComponent)”. Changes aren’t saved to the original."
        return Opened(
            file: .success(target),
            report: OpenedFilesReport(messages: [message], addedToAppFolder: true))
    }

    private func openWorkingCopy(_ url: URL, _ data: Data) throws -> Opened {
        let target = AppURL.resolvedURL(url).path
        let bookmark = try access.bookmark(url)
        // Again if the record is pruned on the way.
        for _ in 0..<3 {
            let seen = Set(records.map(\.id))
            // Resolves bookmarks, so not on `openQueue`.
            let found = match(url)?.id
            let id = openQueue.sync {
                reserve(url, target: target, found: found, seen: seen, data: data, bookmark: bookmark)
            }
            if let opened = try queue(id).sync(execute: { try fill(id, url, data, bookmark) }) {
                return opened
            }
        }
        throw CocoaError(.fileReadUnknown)
    }

    /// The record for the original at `url`: the one found, one another open
    /// reserved since `seen`, or a new one with no copy yet. On `openQueue`.
    private func reserve(
        _ url: URL, target: String, found: UUID?, seen: Set<UUID>, data: Data, bookmark: Data
    ) -> UUID {
        if let found, self.record(found) != nil { return found }
        if let other = records.first(where: { !seen.contains($0.id) && $0.originalPath == target }) {
            return other.id
        }
        let id = UUID()
        // The server hides names that start with a dot.
        var name = String(url.lastPathComponent.drop { $0 == "." })
        if name.lowercased() == "ipynb" { name = "Notebook.ipynb" }
        let folder = freeFolder(for: url)
        let record = OpenedFile(
            id: id, bookmark: bookmark, originalPath: target, originalName: url.lastPathComponent,
            copy: "\(folder)/\(name)", baseline: Self.digest(data), lastOpened: access.now())
        lock.withLock { entries[id] = record }
        return id
    }

    /// A directory name no other original has.
    private func freeFolder(for url: URL) -> String {
        let used = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
            + records.map { ($0.copy as NSString).deletingLastPathComponent }
        return MountedFolders.uniqueName(from: Self.folderName(for: url), existing: used)
    }

    /// The name of the folder `url` is in, as Files says it: recents show it.
    static func folderName(for url: URL) -> String {
        switch url.deletingLastPathComponent().lastPathComponent {
        case "File Provider Storage": "Files"
        case "com~apple~CloudDocs": "iCloud Drive"
        case let name: name
        }
    }

    /// Makes the copy of `id`, or syncs the one there is. Nil if the record
    /// is gone. On the record's queue.
    private func fill(_ id: UUID, _ url: URL, _ data: Data, _ bookmark: Data) throws -> Opened? {
        guard var record = self.record(id) else { return nil }
        record.bookmark = bookmark
        record.originalPath = AppURL.resolvedURL(url).path
        record.originalName = url.lastPathComponent
        record.lastOpened = access.now()
        var opened = Opened(file: .success(directory), record: id)
        if try locate(id, report: &opened.report) == nil {
            try makeCopy(&record, url, data, report: &opened.report)
        } else {
            save(record, reportingTo: &opened.report)
            opened.report.add(syncNow(id))
        }
        guard let current = self.record(id) else { return nil }
        opened.file = .success(copyURL(current))
        return opened
    }

    /// The first copy of an original, or a new one for a detached record.
    private func makeCopy(
        _ record: inout OpenedFile, _ url: URL, _ data: Data, report: inout OpenedFilesReport
    ) throws {
        guard let existing = self.record(record.id) else { return }
        let madeBefore = existing.identity != nil
        var path = existing.copy
        // Another notebook has the old path now: that one isn't replaced.
        if madeBefore, FileManager.default.fileExists(atPath: copyURL(existing).path) {
            path = openQueue.sync {
                let other = "\(freeFolder(for: url))/\((existing.copy as NSString).lastPathComponent)"
                // Taken at once, so no new original is given the name.
                relocate(record.id, report: &report) { $0.copy = other }
                return other
            }
        }
        let target = directory.appendingPathComponent(path, isDirectory: false)
        // The original may be our own write, cut short: the whole of it is
        // still here, and the sync below finishes it.
        let whole = record.writing
            ? pendingWrites(record.id).first { $0.count > data.count && $0.starts(with: data) }
            : nil
        do {
            try writeCopy(whole ?? data, to: target)
            let identity = try Self.identity(of: target)
            relocate(record.id, report: &report) {
                $0.copy = path
                $0.identity = identity
                $0.detached = false
            }
            if whole == nil {
                record.baseline = Self.digest(data)
                record.writing = false
            }
            record.reported = nil
            try save(record)
        } catch {
            if !madeBefore {
                lock.withLock { entries[record.id] = nil }
                try? FileManager.default.removeItem(at: target.deletingLastPathComponent())
            }
            throw error
        }
        if whole == nil {
            removePending(record.id)
        } else {
            report.add(syncNow(record.id))
        }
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

    // MARK: Sync

    /// Brings a record's copy and original together, one sync at a time for
    /// each record.
    func sync(_ id: UUID) async -> OpenedFilesReport {
        await withCheckedContinuation { caller in
            let idle: Bool = lock.withLock {
                if waiting[id] == nil {
                    waiting[id] = []
                    return true
                }
                waiting[id]?.append(caller)
                return false
            }
            if idle { startSync(id, for: [caller]) }
        }
    }

    /// One sync for `callers`, the first of whom gets what it says, and then
    /// one for those who asked meanwhile.
    private func startSync(_ id: UUID, for callers: [CheckedContinuation<OpenedFilesReport, Never>]) {
        queue(id).async {
            let report = self.syncNow(id)
            let next: [CheckedContinuation<OpenedFilesReport, Never>] = self.lock.withLock {
                let next = self.waiting[id] ?? []
                self.waiting[id] = next.isEmpty ? nil : []
                return next
            }
            for (n, caller) in callers.enumerated() {
                caller.resume(returning: n == 0 ? report : OpenedFilesReport())
            }
            if !next.isEmpty { self.startSync(id, for: next) }
        }
    }

    /// Those waiting for a sync of `id` that hasn't started, for tests.
    func waitingSyncs(_ id: UUID) -> Int {
        lock.withLock { waiting[id]?.count ?? 0 }
    }

    /// Those records, `syncLimit` at a time.
    func sync(_ ids: [UUID]) async -> OpenedFilesReport {
        var report = OpenedFilesReport()
        await withTaskGroup(of: OpenedFilesReport.self) { group in
            var waiting = ids.makeIterator()
            for _ in 0..<Self.syncLimit {
                guard let id = waiting.next() else { break }
                group.addTask { await self.sync(id) }
            }
            while let one = await group.next() {
                report.add(one)
                if let id = waiting.next() { group.addTask { await self.sync(id) } }
            }
        }
        return report
    }

    /// The records to sync on coming to the front or leaving: those showing
    /// one of `open`, and those whose copy isn't known to match its original.
    func idsToSync(open: [URL]) async -> [UUID] {
        let showing = Set(await ids(showing: open))
        return await run(on: workers) {
            self.records.filter { showing.contains($0.id) || self.isDirty($0) }.map(\.id)
        }
    }

    /// The records whose copy is one of `files`.
    func ids(showing files: [URL]) async -> [UUID] {
        await run(on: workers) {
            let paths = Set(files.map { AppURL.resolvedURL($0).path })
            let identities = Set(files.compactMap { try? Self.identity(of: $0) })
            return self.records.filter { record in
                guard !record.detached, let identity = record.identity else { return false }
                return identities.contains(identity) || paths.contains(AppURL.resolvedURL(self.copyURL(record)).path)
            }.map(\.id)
        }
    }

    private func isDirty(_ record: OpenedFile) -> Bool {
        if !heldSaves(record.id).isEmpty { return true }
        guard !record.detached, record.identity != nil else { return false }
        guard !record.writing, let data = try? Data(contentsOf: copyURL(record)) else { return true }
        return Self.digest(data) != record.baseline
    }

    private func resolveOriginal(_ record: OpenedFile) throws -> (url: URL, stale: Bool) {
        let found = try access.resolve(record.bookmark)
        // Deleted in Files: writing there would hide the edits.
        if found.url.pathComponents.contains(where: { $0.hasPrefix(".Trash") }) {
            throw CocoaError(.fileNoSuchFile)
        }
        return found
    }

    /// On the record's queue.
    private func syncNow(_ id: UUID) -> OpenedFilesReport {
        var report = OpenedFilesReport()
        guard var record = self.record(id) else { return report }
        for file in heldSaves(id) {
            do {
                let aside = try keepAside(Data(contentsOf: file), of: record)
                try FileManager.default.removeItem(at: file)
                report.messages.append(
                    "The save of “\(record.originalName)” that Ganymede was holding is now in "
                        + "“\(aside.lastPathComponent)” in the Ganymede folder.")
                report.addedToAppFolder = true
                record.reported = nil
                save(record, reportingTo: &report)
            } catch {
                failHeld(&record, file, report: &report)
                return report
            }
        }
        guard !record.detached, record.identity != nil else { return report }
        let name = record.originalName
        // Before the original is waited for, so a save's new inode is noted.
        do {
            guard try locate(id, report: &report) != nil else { return report }
        } catch {
            fail(&record, copy: name, error, report: &report)
            return report
        }
        let original: URL
        let stale: Bool
        do {
            (original, stale) = try resolveOriginal(record)
        } catch {
            fail(&record, unreachable: name, error, report: &report)
            return report
        }
        let accessing = access.startScope(original)
        defer { if accessing { access.stopScope(original) } }

        // Again if either side changes while this one is at work.
        for _ in 0..<5 {
            let copy: URL
            let ours: Data
            do {
                guard let found = try locate(id, report: &report) else { return report }
                copy = found
                ours = try Data(contentsOf: found)
            } catch {
                fail(&record, copy: name, error, report: &report)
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

            let pending = record.writing ? pendingWrites(id) : []
            switch OpenedFileSync.decide(copy: ours, original: theirs, baseline: record.baseline, pending: pending) {
            case .nothing, .adoptBaseline:
                succeed(&record, baseline: Self.digest(ours), report: &report)
                return report
            case .pullOriginal:
                do {
                    // A save since the copy was read is kept.
                    try replaceCopy(copy, with: theirs, of: record) { displaced in
                        guard displaced != ours, displaced != theirs else { return }
                        let aside = try keepAside(displaced, of: record)
                        report.messages.append(
                            "“\(record.originalName)” was saved in Ganymede while it was taking the original’s "
                                + "changes. That save is in “\(aside.lastPathComponent)” in the Ganymede folder.")
                        report.addedToAppFolder = true
                    }
                } catch let stranded as Stranded {
                    noteIdentity(id, at: copy, report: &report)
                    failHeld(&record, stranded.file, report: &report)
                    return report
                } catch {
                    if !FileManager.default.fileExists(atPath: copy.path) { continue }
                    fail(&record, "pull", "Ganymede couldn’t update its copy of “\(name)”: \(error.localizedDescription)", report: &report)
                    return report
                }
                noteIdentity(id, at: copy, report: &report)
                succeed(&record, baseline: Self.digest(theirs), report: &report)
                return report
            case .conflict:
                let aside: URL
                do {
                    aside = try keepAside(ours, of: record)
                    do {
                        // A save since the copy was read is the newer one.
                        try replaceCopy(copy, with: theirs, of: record) { displaced in
                            if displaced != ours { try displaced.write(to: aside, options: .atomic) }
                        }
                    } catch {
                        // Put back, the copy holds as much as `aside` does.
                        if !(error is Stranded) { try? FileManager.default.removeItem(at: aside) }
                        throw error
                    }
                } catch let stranded as Stranded {
                    noteIdentity(id, at: copy, report: &report)
                    failHeld(&record, stranded.file, report: &report)
                    report.addedToAppFolder = true
                    return report
                } catch {
                    if !FileManager.default.fileExists(atPath: copy.path) { continue }
                    fail(&record, "conflict", "“\(name)” changed both in Ganymede and where it came from, and Ganymede "
                        + "couldn’t keep both: \(error.localizedDescription)", report: &report)
                    return report
                }
                noteIdentity(id, at: copy, report: &report)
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
                            copy: ours, original: current, baseline: record.baseline,
                            pending: record.writing ? pendingWrites(id) : []
                        ) == .writeOriginal else { return nil }
                        try keepPending(id, ours, replacing: current, baseline: record.baseline)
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

    /// `data` in a hidden file next to `copy`, to be swapped with it.
    private func stage(_ data: Data, beside copy: URL) throws -> URL {
        let temp = copy.deletingLastPathComponent()
            .appendingPathComponent(".incoming-\(UUID().uuidString)", isDirectory: false)
        try data.write(to: temp)
        return temp
    }

    /// What was swapped out of the copy could neither be kept nor put back.
    private struct Stranded: Error {
        let file: URL
    }

    /// Swaps `data` into `copy` and hands what that displaced to `keep`. If
    /// `keep` fails, the swap is undone.
    private func replaceCopy(
        _ copy: URL, with data: Data, of record: OpenedFile, keeping keep: (Data) throws -> Void
    ) throws {
        let temp = try stage(data, beside: copy)
        do {
            try access.swap(temp, copy)
        } catch {
            try? FileManager.default.removeItem(at: temp)
            throw error
        }
        do {
            try keep(Data(contentsOf: temp))
        } catch {
            do {
                try access.swap(temp, copy)
                // A save between the two swaps is the newest: it stays.
                if let back = try? Data(contentsOf: temp), back != data { try access.swap(temp, copy) }
            } catch {
                throw Stranded(file: hold(temp, of: record))
            }
            try? FileManager.default.removeItem(at: temp)
            throw error
        }
        try? FileManager.default.removeItem(at: temp)
    }

    private func asideName(_ record: OpenedFile) -> String {
        "\((record.originalName as NSString).deletingPathExtension) (edited in Ganymede).ipynb"
    }

    /// Keeps Ganymede's side of a conflict in the app's folder.
    private func keepAside(_ data: Data, of record: OpenedFile) throws -> URL {
        try openQueue.sync {
            let aside = freeURL(in: appFolder, name: asideName(record))
            try FileManager.default.createDirectory(at: appFolder, withIntermediateDirectories: true)
            try data.write(to: aside, options: .atomic)
            return aside
        }
    }

    /// After the app itself replaced the copy.
    private func noteIdentity(_ id: UUID, at copy: URL, report: inout OpenedFilesReport) {
        guard let identity = try? Self.identity(of: copy) else { return }
        relocate(id, report: &report) { $0.identity = identity }
    }

    private func succeed(_ record: inout OpenedFile, baseline: String, report: inout OpenedFilesReport) {
        record.baseline = baseline
        record.writing = false
        record.reported = nil
        // The written bytes are kept until the baseline is on disk.
        if record == self.record(record.id) || save(record, reportingTo: &report) {
            removePending(record.id)
        }
    }

    private func fail(
        _ record: inout OpenedFile, copy name: String, _ error: Error, report: inout OpenedFilesReport
    ) {
        fail(&record, "copy", "Ganymede couldn’t read its copy of “\(name)”: \(error.localizedDescription)", report: &report)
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
        await run(on: workers) { self.pruneNow(references: references) }
    }

    private func pruneNow(references: [String]) -> OpenedFilesReport {
        var report = OpenedFilesReport()
        for id in records.map(\.id) {
            queue(id).sync { prune(id, references: references, report: &report) }
        }
        return report
    }

    /// On the record's queue.
    private func prune(_ id: UUID, references: [String], report: inout OpenedFilesReport) {
        guard let found = self.record(id), found.identity != nil,
              access.now().timeIntervalSince(found.lastOpened) > Self.pruneAge
        else { return }
        let copy: URL?
        do {
            copy = try locate(id, report: &report)
        } catch {
            return
        }
        // A write not known to be done: the copy may be all that is whole.
        guard let record = self.record(id), !record.writing, heldSaves(id).isEmpty,
              // By the end of the path: the container's part changes.
              !references.contains(where: { ("/" + $0).hasSuffix("/" + record.copy) })
        else { return }
        if let copy {
            // The original must hold the same bytes, read now.
            guard let data = try? Data(contentsOf: copy), Self.digest(data) == record.baseline,
                  (try? originalBytes(record)) == data
            else { return }
        }
        let folder = copyURL(record).deletingLastPathComponent()
        // Files a cell wrote beside the notebook are the person's.
        let left = ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [])
            .filter { !$0.hasPrefix(".") && $0 != copy?.lastPathComponent }
        // A detached record has nothing of its own left to remove with them.
        guard left.isEmpty || copy == nil else { return }
        do {
            if left.isEmpty, FileManager.default.fileExists(atPath: folder.path) {
                try FileManager.default.removeItem(at: folder)
            }
            removePending(id)
            try remove(id)
        } catch {
            report.messages.append(
                "Ganymede couldn’t remove an old copy of “\(record.originalName)”: \(error.localizedDescription)")
        }
    }

    private func originalBytes(_ record: OpenedFile) throws -> Data {
        let original = try resolveOriginal(record).url
        let accessing = access.startScope(original)
        defer { if accessing { access.stopScope(original) } }
        return try access.read(original)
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
    @ObservationIgnored private var watchers: [UUID: (folder: String, watcher: OpenedFileWatcher)] = [:]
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

    /// At launch: watches every copy (a restored tab or a recent opens one
    /// without `open`), writes back those that differ, and drops old ones.
    /// One a page shows syncs when it does.
    func start(references: [String]) async {
        guard !started else { return }
        started = true
        if let problem = store.takeLoadProblem() { tell(OpenedFilesReport(messages: [problem])) }
        for record in store.records { watch(record.id) }
        await writeBack(open: [])
        tell(await store.prune(references: references))
    }

    func open(_ url: URL, mounts: MountTable) async -> Result<URL, Error> {
        let opened = await store.open(url, mounts: mounts)
        // Again at each open: a copy made again may be in a new directory.
        if let id = opened.record { watch(id) }
        tell(opened.report)
        return opened.file
    }

    /// Syncs the records showing one of `open` and those with something to
    /// write, after `saves` have put it in the copies.
    func writeBack(open: [URL], after saves: [Task<Void, Never>] = []) async {
        for save in saves { await save.value }
        await sync(await store.idsToSync(open: open))
    }

    /// How long after a run the server may take to save the notebook: its
    /// room saves a second after the last edit.
    @ObservationIgnored var autosaveDelay: Duration = .seconds(2)

    /// A Shortcut ran `file` in the background: writes it back before the
    /// intent returns, after which iOS may suspend the app.
    func writeBack(savedTo file: URL) async {
        let copies = AppURL.resolvedURL(store.directory).path
        guard AppURL.contains(base: copies, AppURL.resolvedURL(file).path) else { return }
        try? await Task.sleep(for: autosaveDelay)
        // Not the others that differ: one whose original doesn't answer
        // would hold up the Shortcut.
        await sync(await store.ids(showing: [file]))
    }

    /// `files` came to be shown: they take what their originals hold now.
    func shown(_ files: [URL]) async {
        await sync(await store.ids(showing: files))
    }

    private func sync(_ ids: [UUID]) async {
        tell(await store.sync(ids))
        for id in ids { follow(id) }
    }

    /// The page reports a rename or move, in local paths.
    func moved(from: String, to: String) {
        changed(store.moved(from: from, to: to))
    }

    /// The page reports a delete, in a local path.
    func deleted(_ path: String) {
        changed(store.deleted(path))
    }

    private func changed(_ change: (ids: [UUID], report: OpenedFilesReport)) {
        tell(change.report)
        guard !change.ids.isEmpty else { return }
        for id in change.ids { follow(id) }
        Task { await sync(change.ids) }
    }

    func dismissMessage() {
        message = nil
    }

    /// Watches `id` again if its copy is in another directory now.
    private func follow(_ id: UUID) {
        guard let record = store.record(id), !record.detached else {
            watchers[id] = nil
            return
        }
        if watchers[id]?.folder != store.copyURL(record).deletingLastPathComponent().path { watch(id) }
    }

    private func watch(_ id: UUID) {
        guard !UITestHarness.withoutOpenedFileWatchers else { return }
        guard let record = store.record(id), !record.detached else {
            watchers[id] = nil
            return
        }
        let folder = store.copyURL(record).deletingLastPathComponent()
        let watcher = OpenedFileWatcher(directory: folder) { [weak self] in
            Task { @MainActor [weak self] in
                await self?.sync([id])
            }
        }
        watchers[id] = watcher.map { (folder.path, $0) }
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

    /// The server paths a scene's pages and editors show of this device: the
    /// iPad's loaded page tabs, or else the one page, and the text files open
    /// for editing.
    static func shownPaths(tabs: IPadTabStore?, page: String?, editors: [String]) -> [String] {
        var paths = editors
        if let tabs {
            for tab in tabs.allPageTabs where tab.isHydrated && tab.place == .thisDevice {
                if let path = tab.page.state.path ?? tab.target.notebookPath { paths.append(path) }
            }
        } else if let page {
            paths.append(page)
        }
        return Set(paths.map { IPadTabTarget.cleanPath($0) }).filter { !$0.isEmpty }.sorted()
    }

    /// What of `new` came to be shown since `old`; all of it the first time,
    /// when both are the same.
    nonisolated static func appeared(old: [String], new: [String]) -> [String] {
        old == new ? new : new.filter { !old.contains($0) }
    }
}
