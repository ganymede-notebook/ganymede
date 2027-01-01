#if os(macOS)
import AppKit
import SwiftUI
import XCTest

/// The Mac sidebar's rows at the interface's text size (#1451, #1518), hosted
/// at the sidebar's narrowest width.
@MainActor
final class SidebarSizeTests: XCTestCase {
    /// A kernel's row keeps room for its title: at a large size what stands
    /// after it goes, rather than cutting the title short.
    func testARunningKernelRowKeepsRoomForItsTitle() {
        let row = KernelRow(session: session, onOpenNotebook: { _ in })
        let standard = names(of: row, at: nil) { $0.contains("Deno") }
        XCTAssertTrue(standard.contains { $0.contains("Deno") }, "\(standard)")
        let large = names(of: row, at: CodeFont.maxSize) { $0.contains(session.title) }
        XCTAssertTrue(large.contains { $0.contains(session.title) }, "\(large)")
        XCTAssertFalse(large.contains { $0.contains("Deno") }, "\(large)")
    }

    func testARunningTerminalRowKeepsRoomForItsTitle() {
        let terminals = OpenTerminals()
        let title = "A long shell title for the build"
        terminals.update(OpenTerminals.Entry(id: UUID(), title: title, inPanel: false, reveal: {}, close: {}))
        let list = RunningList(terminals: terminals)
        let showsEnd = { (name: String) in name.contains("Tab") }
        let standard = names(of: list, at: nil, until: showsEnd)
        XCTAssertTrue(standard.contains(where: showsEnd), "\(standard)")
        let large = names(of: list, at: CodeFont.maxSize) { $0.contains(title) }
        XCTAssertTrue(large.contains { $0.contains(title) }, "\(large)")
        XCTAssertFalse(large.contains(where: showsEnd), "\(large)")
    }

    /// A large size may leave a row no room for the kernel and its memory, so
    /// the row's tooltip has them.
    func testAKernelRowsTooltipSaysWhatTheRowMayNot() throws {
        let row = KernelRow(session: session, onOpenNotebook: { _ in })
        let help = row.helpText
        let memory = try XCTUnwrap(session.memoryLabel)
        for part in [session.path, "Deno", PageState.statusLabel("busy"), memory] {
            XCTAssertTrue(help.contains(part), "\(part) is not in \(help)")
        }
        let shown = helps(of: row, at: CodeFont.maxSize) { $0.contains(help) }
        XCTAssertTrue(shown.contains(help), "\(shown)")
    }

    /// The Mac toolbar's title and save note can both be cut (#1561):
    /// pointing at them shows all of both.
    func testTheToolbarsTitleHelpHoldsTheTitleAndTheSaveNote() {
        func title(locked: Bool) -> NotebookToolbarTitle {
            NotebookToolbarTitle(
                title: "A title far too long for the room it has",
                header: HeaderStatus(
                    savedOn: "This Mac", runsOn: "This Mac", dirty: false, locked: locked,
                    kernel: "Python 3", language: "python", kernelMissing: false, status: "idle"),
                detailWidth: DetailColumnWidth(points: 400), sidebarShown: true,
                kernelName: "Python 3", extras: 0)
        }
        for (locked, help) in [
            (false, "A title far too long for the room it has"),
            (true, "A title far too long for the room it has\nLocked: changed on disk"),
        ] {
            let shown = helps(of: title(locked: locked), at: nil) { $0.contains(help) }
            XCTAssertTrue(shown.contains(help), "\(shown)")
        }
    }

    func testThePlaceMenuDropsItsBadgeWithoutRoom() {
        let title = PlaceMenuTitle(name: "studio", isOwnServer: true, reachable: true)
        for (size, width, badge) in [
            (nil, 200, true), (CodeFont.maxSize, 800, true), (CodeFont.maxSize, 200, false),
        ] as [(Double?, CGFloat, Bool)] {
            let shown = names(of: title, at: size, width: width) { $0 == "studio" }
            XCTAssertTrue(shown.contains("studio"), "\(shown)")
            XCTAssertEqual(shown.contains("This Mac"), badge, "at \(size ?? 0), \(width) wide: \(shown)")
        }
    }

    func testTheStartFolderNoticeStopsGrowing() {
        func height(_ size: Double) -> CGFloat {
            let row = StartFolderNoticeRow(
                message: "The start folder “analysis” is missing, so this shows the server's root.", dismiss: {})
            return NSHostingView(
                rootView: row.environment(\.interfaceFonts, InterfaceFonts(size: size))
                    .frame(width: 240)
                    .fixedSize(horizontal: false, vertical: true)
            ).fittingSize.height
        }
        XCTAssertGreaterThan(height(18), height(13) * 1.1)
        XCTAssertEqual(height(32), height(18), accuracy: 0.5)
    }

    /// "No files" is a row by itself, whose font the list would replace.
    func testNoFilesFollowsTheSize() throws {
        let source = FileSearchTests.FakeSource(folders: ["": []], texts: [:])
        let folder = try XCTUnwrap(FolderEntry.machineURL("m1", path: ""))
        let contents = FolderContents(folder: folder, source: source, actions: actions, generation: 0)
        let standard = rowHeight(of: contents, at: nil)
        XCTAssertGreaterThan(standard, 0)
        XCTAssertGreaterThan(rowHeight(of: contents, at: CodeFont.maxSize), max(37, standard * 1.2))
    }

    /// A folder's error and the offline line wrap, at the standard size too.
    func testAFoldersErrorAndTheOfflineLineWrap() throws {
        let long = String(repeating: "studio upstairs ", count: 8)
        let folder = try XCTUnwrap(FolderEntry.machineURL("m1", path: ""))
        let error = FolderContents(
            folder: folder, source: FailingSource(message: long), actions: actions, generation: 0)
        // The Files list's own leading rows, the offline line first.
        let offline = FolderSidebarLeadingRows(
            reachable: false, machineName: long, serverStopped: false, notice: nil, onDismissNotice: {})
        for size in [nil, CodeFont.maxSize] as [Double?] {
            let line = rowHeight(of: SidebarCaptionLine(text: "Offline"), at: size)
            XCTAssertGreaterThan(line, 0)
            XCTAssertGreaterThan(rowHeight(of: offline, at: size), line * 2, "offline, at \(size ?? 0)")
            // The listing fails after the row first shows.
            XCTAssertGreaterThan(
                rowHeight(of: error, at: size, atLeast: line * 2), line * 2, "error, at \(size ?? 0)")
        }
    }

    /// Over the middle of a short list, Find's status at a large size covered
    /// the files' heading, so there it is a row under that heading.
    func testTheFindStatusIsARowUnderTheFilesHeading() throws {
        let status = FindLayout.Status.nothing(stoppedEarly: false)
        let list = FindResultsList(sections: [.notebook, .files], status: status, folderName: "Analysis") {
            Section {} header: { Text("In this notebook").interfaceHeader() }
        } files: {
            EmptyView()
        }

        func rows(at size: Double?) -> Int {
            let window = open(list, at: size, width: Self.width, height: 420)
            defer { window.close() }
            _ = pump(window, seconds: 0.5) { false }
            return descendants(NSTableView.self, of: window.contentView).first?.numberOfRows ?? 0
        }
        XCTAssertEqual(rows(at: CodeFont.maxSize), rows(at: nil) + 1)

        let large = frames(of: list, at: CodeFont.maxSize, height: 420) {
            $0["No matches"] != nil && $0["In Analysis"] != nil
        }
        let message = try XCTUnwrap(large["No matches"], "\(large.keys)")
        let heading = try XCTUnwrap(large["In Analysis"], "\(large.keys)")
        XCTAssertFalse(message.intersects(heading), "\(message) over \(heading)")
        // Screen coordinates, which count up.
        XCTAssertLessThanOrEqual(message.maxY, heading.minY + 1)

        let overlay = FindStatusOverlay(status: status)
        XCTAssertTrue(names(of: overlay, at: nil) { $0 == "No matches" }.contains("No matches"))
        XCTAssertFalse(names(of: overlay, at: CodeFont.maxSize, seconds: 0.5) { _ in false }.contains("No matches"))
    }

    // MARK: Fixtures

    /// The sidebar's narrowest width.
    private static let width: CGFloat = 180

    private let session = PageState.Session(
        id: "s1", path: "A notebook with a very long name.ipynb", kernel: "Deno", state: "busy",
        kernelID: "k1", memory: 64_000_000)

    private var actions: FolderActions {
        FolderActions(
            openPath: nil, isRunning: { _ in false }, isExpanded: { _ in .constant(false) }, select: { _ in },
            listed: { _, _ in }, open: { _ in }, openByClick: { _ in }, openInNewTab: { _ in },
            newNotebook: { _ in }, newTextFile: { _ in }, newFolder: { _ in }, reveal: { _ in }, rename: { _ in },
            duplicate: { _ in }, trash: { _ in })
    }

    /// A folder whose listing fails with `message`.
    private struct FailingSource: FileSource {
        let message: String

        func list(_ folder: URL) async throws -> [FolderEntry] {
            throw FileSourceError.server(status: 500, message: message)
        }
        func readText(_ url: URL) async throws -> String? { nil }
        func serverPath(_ url: URL) -> String { FolderEntry.serverPath(url) }
        func newFolder(in parent: URL) async throws -> URL { parent }
        func newTextFile(in parent: URL, named name: String) async throws -> URL { parent }
        func rename(_ url: URL, to name: String) async throws -> URL { url }
        func duplicate(_ url: URL) async throws -> URL { url }
        func delete(_ url: URL) async throws -> URL? { nil }
    }

    // MARK: Hosting

    private func open(_ view: some View, at size: Double?, width: CGFloat, height: CGFloat) -> NSWindow {
        let root = view
            // As `followingInterfaceSize` does: the list replaces a row's font
            // only when it is the list's own.
            .interfaceText()
            .environment(\.sidebarRowSize, .small)
            .environment(\.interfaceFonts, InterfaceFonts(size: size))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: height),
            styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: root)
        window.setContentSize(NSSize(width: width, height: height))
        window.orderFront(nil)
        return window
    }

    /// The height of the first row of a list holding `row`, once it is at
    /// least `atLeast` or after a moment.
    private func rowHeight(of row: some View, at size: Double?, atLeast: CGFloat = .infinity) -> CGFloat {
        let window = open(List { row }.listStyle(.sidebar), at: size, width: Self.width, height: 600)
        defer { window.close() }
        var height: CGFloat = 0
        let read = {
            let table = self.descendants(NSTableView.self, of: window.contentView).first
            height = table.flatMap { $0.numberOfRows > 0 ? $0.rect(ofRow: 0).height : nil } ?? 0
        }
        _ = pump(window) { read(); return height > 0 }
        _ = pump(window, seconds: atLeast.isFinite ? 5 : 0.3) { read(); return height >= atLeast }
        read()
        return height
    }

    /// The screen frames of what `view` shows, by label, text or title, once
    /// `done` or after `seconds`.
    private func frames(
        of view: some View, at size: Double?, width: CGFloat = 180, height: CGFloat = 300,
        seconds: TimeInterval = 5, until done: ([String: CGRect]) -> Bool
    ) -> [String: CGRect] {
        read(
            view, at: size, width: width, height: height, seconds: seconds, from: [:],
            add: { element, found in
                let names = ["accessibilityLabel", "accessibilityValue", "accessibilityTitle"]
                    .compactMap { string($0, of: element) }
                if let name = names.first(where: { !$0.isEmpty }),
                   let frame = value("accessibilityFrame", of: element) as? NSValue {
                    found[name] = frame.rectValue
                }
            },
            until: done)
    }

    /// The accessibility help of what `view` shows, which `.help` sets, once
    /// `done` or after five seconds.
    private func helps(of view: some View, at size: Double?, until done: (Set<String>) -> Bool) -> Set<String> {
        read(
            view, at: size, width: Self.width, height: 300, seconds: 5, from: [],
            add: { element, found in
                if let help = string("accessibilityHelp", of: element) { found.insert(help) }
            },
            until: done)
    }

    /// Gathers from each accessibility element of `view`, hosted, until `done`
    /// or after `seconds`.
    private func read<Found>(
        _ view: some View, at size: Double?, width: CGFloat, height: CGFloat, seconds: TimeInterval,
        from empty: Found, add: (NSObject, inout Found) -> Void, until done: (Found) -> Bool
    ) -> Found {
        let window = open(view, at: size, width: width, height: height)
        defer { window.close() }
        // SwiftUI makes most accessibility elements only for a client.
        let setValue = NSSelectorFromString("accessibilitySetValue:forAttribute:")
        defer { NSApplication.shared.perform(setValue, with: false, with: "AXEnhancedUserInterface") }
        NSApplication.shared.perform(setValue, with: true, with: "AXEnhancedUserInterface")
        var found = empty
        _ = pump(window, seconds: seconds) {
            found = empty
            // A list's cells are hosts of their own.
            for host in descendants(NSView.self, of: window.contentView)
            where String(describing: Swift.type(of: host)).contains("HostingView") {
                visit(host) { add($0, &found) }
            }
            return done(found)
        }
        return found
    }

    /// The names of what `view` shows, once one matches `done`.
    private func names(
        of view: some View, at size: Double?, width: CGFloat = 180, seconds: TimeInterval = 5,
        until done: (String) -> Bool
    ) -> [String] {
        Array(frames(of: view, at: size, width: width, seconds: seconds) { $0.keys.contains(where: done) }.keys)
    }

    private func visit(_ element: NSObject, _ body: (NSObject) -> Void) {
        body(element)
        for child in value("accessibilityChildren", of: element) as? [NSObject] ?? [] { visit(child, body) }
    }

    private func value(_ key: String, of element: NSObject) -> Any? {
        element.responds(to: NSSelectorFromString(key)) ? element.value(forKey: key) : nil
    }

    private func string(_ key: String, of element: NSObject) -> String? {
        let found = value(key, of: element)
        return found as? String ?? (found as? NSAttributedString)?.string
    }

    /// Runs the run loop until `done`, for `seconds` at most.
    private func pump(_ window: NSWindow, seconds: TimeInterval = 5, until done: () -> Bool) -> Bool {
        let limit = Date().addingTimeInterval(seconds)
        repeat {
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            if done() { return true }
        } while Date() < limit
        return false
    }

    private func descendants<Found: NSView>(_ type: Found.Type, of view: NSView?) -> [Found] {
        guard let view else { return [] }
        let own = (view as? Found).map { [$0] } ?? []
        return own + view.subviews.flatMap { descendants(type, of: $0) }
    }
}
#endif
