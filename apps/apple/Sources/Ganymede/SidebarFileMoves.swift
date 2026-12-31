#if os(macOS)
import Foundation

/// What a rename or trash in a Mac window's sidebar means for the tabs of its
/// place, in every window and selected or not (#1226). Every move is
/// also kept until a page says it applied it (#1232).
@MainActor
struct SidebarFileMoves {
    /// The sidebar's place: server paths mean nothing in another.
    let place: Place
    /// This Mac's own server's root folder, which its paths are under; nil
    /// for the app's own server.
    let root: URL?
    /// The sidebar's window first.
    let controllers: [WorkspaceTabController]
    /// Where each move is kept until a page confirms it.
    let store: UnheardFileMoves
    /// When the file moved, for a page that hears of it late.
    var at = Date()
    /// Tells the app's kernels of a rename of a local file; a test's own.
    var onLocalMove: @MainActor (String, String) -> Void = { AppKernels.shared.moved(from: $0, to: $1) }

    static func everyWindow(first: WorkspaceTabController) -> [WorkspaceTabController] {
        [first] + WorkspaceTabs.allControllers.map(\.controller).filter { $0 !== first }
    }

    enum Rename {
        /// A page shows the notebook and can rename it: it saves its edits
        /// first and keeps its kernel. One that is read-only, or whose
        /// notebook hasn't opened, would refuse without a word.
        case throughPage(PageModel)
        /// A page would save its unsaved edits back to the old path.
        case blocked
        /// The sidebar renames the file, then calls `moved`.
        case direct
    }

    func renaming(_ entry: FolderEntry) -> Rename {
        if entry.isNotebook,
           let shower = tabs.first(where: {
               let state = $0.tab.page.state
               return state.path == entry.serverPath && state.notebookHasOpened && state.canRename
           }) {
            return .throughPage(shower.tab.page)
        }
        return openState(of: entry.serverPath).dirty ? .blocked : .direct
    }

    /// Whether a page shows `path` or something in it, whether one of those
    /// has unsaved edits, whether all of them are in other windows, and
    /// whether all are DuckDB consoles.
    func openState(of path: String) -> (holdsOpen: Bool, dirty: Bool, otherWindow: Bool, console: Bool) {
        let holders = tabs.filter {
            FolderEntry.path(shownPath($0.tab) ?? consoleFolder($0.tab), isAt: path)
        }
        return (
            !holders.isEmpty,
            holders.contains { $0.tab.page.state.dirty },
            !holders.isEmpty && !holders.contains { $0.controller === controllers.first },
            !holders.isEmpty && holders.allSatisfy { shownPath($0.tab) == nil }
        )
    }

    /// Tells each page of a rename and opens the new path in those that show
    /// the moved file, as `IPadTabStore.handleFileMoved` does. A tab whose
    /// web view isn't made yet loads the new path instead. A text file's tab
    /// goes on with the new path, its unsaved edits kept.
    func moved(from: String, to: String) {
        let id = store.record(place: place, root: root?.path, from: from, to: to, at: at)
        for (_, tab) in tabs {
            let moved = FolderEntry.path(shownPath(tab), movedFrom: from, to: to)
            let hydrated = tab.page.webView != nil
            // Before the `open`, which would find nothing kept for the new path.
            if hydrated { tab.page.fileMoved(from: from, to: to, in: place, at: at, id: id) }
            // A console tab's page moves its own folder along.
            if case .console(let folder, let id) = tab.effectiveTarget {
                if let moved = FolderEntry.path(FolderEntry.serverPath(folder), movedFrom: from, to: to) {
                    let target = WindowTarget.console(
                        folder: URL(fileURLWithPath: "/" + moved, isDirectory: true), id: id)
                    tab.target = target
                    if !hydrated { tab.loaded = target }
                }
                continue
            }
            guard let moved else { continue }
            if let target = WindowTarget.file(serverPath: moved, in: place) {
                tab.target = target
                if !hydrated { tab.loaded = target }
            }
            if hydrated { tab.page.run("open", arg: moved) }
        }
        for tab in controllers.flatMap(\.sessions).compactMap(\.editorTab)
        where tab.request.machine == place.machineID {
            if let moved = FolderEntry.path(tab.document.contentsPath, movedFrom: from, to: to) {
                tab.moved(to: moved)
            }
        }
    }

    /// Where `request`'s file is, which its tab's sidebar may not show; nil for
    /// a machine id that isn't valid.
    static func place(of request: EditorRequest, using resolver: (WindowTarget) -> Place) -> Place? {
        guard let machine = request.machine else { return .thisDevice }
        return WindowTarget.machine(machine, path: "/", isFolder: true).map(resolver)
    }

    /// The files of `place`, a machine's through the app's server.
    static func source(for place: Place, server: URL?, root: URL?) throws -> any FileSource {
        guard let id = place.machineID else { return LocalFileSource() }
        guard let server else { throw FileSourceError.serverStopped }
        return MachineFileSource(
            id: id, server: server, localRoot: MachineFileSource.localRoot(for: place, thisMacRoot: root))
    }

    /// The sidebar's rename of `entry`. `moves` is asked for before the move,
    /// for the place, and again once the file has moved, for the tabs there
    /// are by then.
    static func rename(
        _ entry: FolderEntry, to name: String, source: any FileSource, moves: () -> SidebarFileMoves
    ) async throws {
        try await rename(entry.url, at: entry.serverPath, to: name, source: source, moves: moves)
    }

    /// `from` is read before the move, as `Place.rename` reads the local path:
    /// for a file under /private/var or /private/tmp that is gone,
    /// `standardizedFileURL` gives another path.
    private static func rename(
        _ url: URL, at from: String, to name: String, source: any FileSource, moves: () -> SidebarFileMoves
    ) async throws {
        let before = moves()
        let to = try await Place.rename(
            url, at: from, to: name, in: before.place, source: source, thisMacRoot: before.root,
            onMove: before.onLocalMove)
        moves().moved(from: from, to: to)
    }

    /// The sidebar's Move to Trash or Delete of `entry`.
    static func trash(
        _ entry: FolderEntry, source: any FileSource, moves: () -> SidebarFileMoves
    ) async throws {
        let path = entry.serverPath  // Before it is gone, as in `rename`.
        try await source.delete(entry.url)
        moves().trashed(path)
    }

    /// File > Rename… of an open text file: `name` in its own folder, which
    /// every tab and sidebar then shows.
    func rename(_ document: EditorDocument, to name: String, source: any FileSource) async throws {
        let from = document.contentsPath
        let url: URL
        if let machine = place.machineID {
            guard let there = FolderEntry.machineURL(machine, path: from) else { throw FileSourceError.badMachine(machine) }
            url = there
        } else {
            url = URL(fileURLWithPath: "/" + from)
        }
        try await Self.rename(url, at: from, to: name, source: source, moves: { self })
        NotificationCenter.default.post(name: Self.renamedElsewhere, object: nil)
    }

    /// A file was renamed from outside the sidebars, which list it again.
    static let renamedElsewhere = Notification.Name("SidebarFileMoves.renamedElsewhere")

    /// Tells each page of a trash, and closes the file in those that show it.
    /// A tab whose web view isn't made yet is closed, unless it is its
    /// window's last. So is a console's, whose page has nothing else to show;
    /// a window's last shows the folder that held the trashed one.
    func trashed(_ path: String) {
        // Before the tabs that show it close.
        let id = store.record(place: place, root: root?.path, from: path, to: nil, at: at)
        for (controller, tab) in tabs {
            if case .console(let folder, _) = tab.effectiveTarget {
                if tab.page.webView != nil { tab.page.fileMoved(from: path, to: nil, in: place, at: at, id: id) }
                guard FolderEntry.path(FolderEntry.serverPath(folder), isAt: path) else { continue }
                if !controller.removeSession(tab.id) {
                    let trashed = URL(fileURLWithPath: "/" + path, isDirectory: true)
                    let holder = WindowTarget.folder(trashed.deletingLastPathComponent())
                    tab.target = holder
                    tab.loaded = holder
                }
                continue
            }
            let holds = FolderEntry.path(shownPath(tab), isAt: path)
            if tab.page.webView != nil {
                tab.page.fileMoved(from: path, to: nil, in: place, at: at, id: id)
                if holds { tab.page.run("close") }
            } else if holds, !controller.removeSession(tab.id) {
                tab.page.run("close")
            }
        }
    }

    /// Each window's selected tab comes before its others.
    private var tabs: [(controller: WorkspaceTabController, tab: PageTabState)] {
        controllers.flatMap { controller -> [(controller: WorkspaceTabController, tab: PageTabState)] in
            let selected = controller.activePage
            let others = controller.sessions.compactMap(\.pageTab).filter { $0 !== selected }
            return ([selected].compactMap { $0 } + others)
                .filter { ($0.loadedPlace ?? $0.effectiveTarget.place) == place }
                .map { (controller: controller, tab: $0) }
        }
    }

    /// The folder of the DuckDB console the tab's page shows, in a tab of its
    /// own or not.
    private func consoleFolder(_ tab: PageTabState) -> String? {
        if case .console(let folder, _) = tab.effectiveTarget { return FolderEntry.serverPath(folder) }
        let state = tab.page.state
        guard state.path == nil, let shown = state.console else { return nil }
        return state.consoles?.first { $0.id == shown.id }?.folder
    }

    /// The server path the tab's page shows, or will once it has loaded.
    private func shownPath(_ tab: PageTabState) -> String? {
        if let path = tab.page.state.path { return path }
        guard !tab.page.ready else { return nil }
        switch tab.effectiveTarget {
        case .file(let url): return FolderEntry.serverPath(url)
        case .machineFile(_, let path): return path
        default: return nil
        }
    }
}
#endif
