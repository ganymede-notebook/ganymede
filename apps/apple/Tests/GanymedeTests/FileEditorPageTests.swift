import WebKit
import XCTest

/// The editor's real web view (#1502): starting again after its process
/// ended, the settings it follows, where its links go, and the container
/// that shows it.
@MainActor
final class FileEditorPageTests: XCTestCase {
    /// Stands in for `file.html`: it holds a text and records what the app
    /// calls. `marker` is lost when the page loads again.
    private static let standIn = """
    <!doctype html><title>Editor</title>
    <a id="web" href="https://ganymede-notebook.com/docs/">Docs</a>
    <a id="blank" href="https://ganymede-notebook.com/docs/blank" target="_blank">Blank</a>
    <a id="other" href="/index.html">Other</a>
    <a id="file" href="file:///etc/hosts" target="_blank">File</a>
    <script>
    let generation = 0, revision = 0, text = '';
    const post = message => window.webkit.messageHandlers.ganymedeFile.postMessage(message);
    window.calls = [];
    window.ganymedeSetTheme = setting => calls.push(`theme ${setting.theme}`);
    window.ganymedeSetCodeFont = () => calls.push('font');
    window.__ganymedeFile = {
      set(content) {
        generation = content.generation; revision = 0; text = content.text;
        return { accepted: true, revision };
      },
      text: () => ({ generation, revision, text }),
      setName() {},
      setReadOnly: on => calls.push(`read-only ${on}`),
      setWrap: on => calls.push(`wrap ${on}`),
      setEmmetTab: on => calls.push(`emmet ${on}`),
      command: name => calls.push(name),
    };
    window.type = added => {
      text += added; revision += 1;
      post({ type: 'text', generation, revision, text });
    };
    post({ type: 'ready' });
    </script>
    """

    private var directory: URL!
    private var file: URL!
    private var host: ServerHost!
    private var defaults: UserDefaults!
    private var suite: String!
    private let center = NotificationCenter()
    private var documents: [EditorDocument] = []

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let web = directory.appendingPathComponent("web")
        let files = directory.appendingPathComponent("files")
        for folder in [web, files] {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        }
        try "<!doctype html>".write(to: web.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        try Self.standIn.write(to: web.appendingPathComponent("file.html"), atomically: true, encoding: .utf8)
        file = files.appendingPathComponent("notes.txt")
        try "start\r\nend\r\n".write(to: file, atomically: true, encoding: .utf8)
        host = try ServerHost(config: [
            "root_dir": files.path,
            "static_dir": web.path,
            "cookie_secret_file": directory.appendingPathComponent("cookie_secret").path,
            "port": 0,
        ])
        suite = "FileEditorPageTests-\(UUID().uuidString)"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    }

    override func tearDown() async throws {
        for document in documents { document.close() }
        documents = []
        host.stop()
        defaults.removePersistentDomain(forName: suite)
        try? FileManager.default.removeItem(at: directory)
    }

    // macOS only, like the other tests that load a page: on the iOS simulator
    // these tests run in no app, where a web view may never load it.
    // `IOSWorkspaceUITests` opens the editor in the app.
    #if os(macOS)
    /// A document in its web view, once the page is ready.
    private func opened(
        root: URL? = nil, themeStore: ThemeStore? = nil
    ) async throws -> (EditorDocument, FileEditorPage) {
        let endpoint = try XCTUnwrap(ServerEndpoint(serverURL: host.url))
        let document = EditorDocument(EditorRequest(path: "notes.txt"), local: { endpoint })
        documents.append(document)
        await document.load()
        XCTAssertTrue(document.loaded, document.problem ?? "")
        let page = FileEditorPage(
            document: document, root: root ?? directory.appendingPathComponent("web"),
            themeStore: themeStore ?? ThemeStore(defaults: defaults, updatesGlobalSnapshot: false),
            defaults: defaults, notificationCenter: center)
        document.attach(page: page)
        try await waitUntil("the page is ready") { page.ready }
        return (document, page)
    }

    private struct TimedOut: Error, CustomStringConvertible {
        let what: String
        var description: String { "timed out: \(what)" }
    }

    // WebKit's processes can take over 20 s to start on GitHub's Macs.
    private static let limit: Duration = .seconds(60)

    private func waitUntil(_ what: String, _ condition: () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now + Self.limit
        while try await !condition() {
            guard ContinuousClock.now < deadline else { throw TimedOut(what: what) }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    /// What `start` hands its callback, or an error once `limit` has passed: a
    /// page that has stopped answering must not hold the tests for minutes.
    private func answer<Value: Sendable>(
        _ what: String, _ start: (@escaping @MainActor (Result<Value, any Error>) -> Void) -> Void
    ) async throws -> Value {
        try await withCheckedThrowingContinuation { continuation in
            var waiting: CheckedContinuation<Value, any Error>? = continuation
            let finish: @MainActor (Result<Value, any Error>) -> Void = { result in
                waiting?.resume(with: result)
                waiting = nil
            }
            start(finish)
            Task { @MainActor in
                try? await Task.sleep(for: Self.limit) // allow-sleep: the limit itself
                finish(.failure(TimedOut(what: what)))
            }
        }
    }

    /// `script`'s value as a string, so that no answer is null.
    private func ask(_ page: FileEditorPage, _ script: String) async throws -> String {
        try await answer("the page answers \(script)") { finish in
            page.webView.evaluateJavaScript("String(\(script))") { value, error in
                finish(error.map { .failure($0) } ?? .success(value as? String ?? ""))
            }
        }
    }

    private func calls(_ page: FileEditorPage) async throws -> [String] {
        try await ask(page, "calls.join('|')").split(separator: "|").map(String.init)
    }

    private func text(_ page: FileEditorPage) async throws -> String? {
        try await answer("the page gives its text") { finish in
            page.currentText { finish(.success($0?.text)) }
        }
    }

    // MARK: Recovery

    func testAPageWhoseProcessEndedLoadsAgainWithTheLastText() async throws {
        let (document, page) = try await opened()
        _ = try await ask(page, "window.marker = 'first'")
        _ = try await ask(page, "type('typed')")
        try await waitUntil("the text is heard") { document.dirty }

        page.webViewWebContentProcessDidTerminate(page.webView)

        XCTAssertFalse(page.ready)
        try await waitUntil("the page is ready again") { page.ready }
        let marker = try await ask(page, "window.marker")
        XCTAssertEqual(marker, "undefined", "the page loaded again")
        let shown = try await text(page)
        XCTAssertEqual(shown, "start\r\nend\r\ntyped")
        XCTAssertTrue(document.dirty)
    }

    func testAPageWhoseProcessEndedInTheBackgroundWaitsForTheForeground() async throws {
        let (_, page) = try await opened()
        _ = try await ask(page, "window.marker = 'first'")
        page.isBackgrounded = { true }

        page.webViewWebContentProcessDidTerminate(page.webView)
        try await Task.sleep(for: .milliseconds(400)) // allow-sleep: a load that must not start has no event to wait for

        XCTAssertFalse(page.ready)
        XCTAssertTrue(page.needsReload)
        let marker = try await ask(page, "window.marker")
        XCTAssertEqual(marker, "first", "it doesn't load in the background")

        page.reloadIfNeeded()
        try await waitUntil("the page is ready again") { page.ready }
        XCTAssertFalse(page.needsReload)
        let shown = try await text(page)
        XCTAssertEqual(shown, "start\r\nend\r\n")
    }

    /// A file that ends the process each time it is shown isn't loaded
    /// forever; Try Again loads it once more.
    func testAPageThatKeepsStoppingWaitsForTryAgain() async throws {
        let (document, page) = try await opened()
        for _ in 0..<2 {
            page.webViewWebContentProcessDidTerminate(page.webView)
            try await waitUntil("the page is ready again") { page.ready }
        }
        XCTAssertNil(document.problem)

        page.webViewWebContentProcessDidTerminate(page.webView)

        XCTAssertFalse(page.needsReload)
        XCTAssertNotNil(document.problem)
        try "theirs\n".write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.modificationDate: Date().addingTimeInterval(60)], ofItemAtPath: file.path)
        await document.checkForChanges()
        XCTAssertEqual(document.text, "theirs\n")
        XCTAssertNotNil(document.problem, "a read doesn't hide that the editor stopped")

        await document.retry()

        XCTAssertNil(document.problem)
        try await waitUntil("the page is ready again") { page.ready }
        let shown = try await text(page)
        XCTAssertEqual(shown, "theirs\n")
    }

    func testStopsFarApartOrBeforeTryAgainDontCount() async throws {
        let (document, page) = try await opened()
        var now = ContinuousClock.now
        page.now = { now }
        func stop(after wait: Duration) async throws {
            now += wait
            page.webViewWebContentProcessDidTerminate(page.webView)
            guard document.problem == nil else { return }
            try await waitUntil("the page is ready again") { page.ready }
        }
        for _ in 0..<4 {
            try await stop(after: .seconds(40))
            XCTAssertNil(document.problem, "never three in a minute")
        }

        try await stop(after: .seconds(1))
        XCTAssertNotNil(document.problem)

        await document.retry()
        try await waitUntil("the page is ready again") { page.ready }
        try await stop(after: .seconds(1))
        XCTAssertNil(document.problem, "Try Again starts the count over")
    }

    // MARK: Settings

    func testALoadedPageTakesANewTheme() async throws {
        let store = ThemeStore(
            defaults: defaults, catalog: try ThemeTestSupport.loadCatalog(), updatesGlobalSnapshot: false)
        let (_, page) = try await opened(themeStore: store)
        store.setting = AppThemeSetting(theme: "solarized", appearance: .light)

        NotificationCenter.default.post(name: .appThemeChanged, object: nil)

        try await waitUntil("the theme is taken") { try await self.calls(page).contains("theme solarized") }
    }

    func testALoadedPageTakesANewCodeFont() async throws {
        let (_, page) = try await opened()

        NotificationCenter.default.post(name: .codeFontChanged, object: nil)

        try await waitUntil("the font is taken") { try await self.calls(page).contains("font") }
    }

    func testALoadedPageIsLockedWithItsFile() async throws {
        let (document, page) = try await opened()

        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: file.path)
        await document.checkForChanges()

        try await waitUntil("the page is locked") { try await self.calls(page).contains("read-only true") }
    }

    func testALoadedPageTakesTheCellsSwitches() async throws {
        let (_, page) = try await opened()

        EditorSwitch.wrapCode.heard(true, previous: false, defaults: defaults, center: center)
        EditorSwitch.emmetTab.heard(false, previous: true, defaults: defaults, center: center)

        try await waitUntil("the switches are taken") {
            let calls = try await self.calls(page)
            return calls.contains("wrap true") && calls.contains("emmet false")
        }
    }
    #endif

    func testANotebookPagesStateSetsBothSwitches() {
        func state(wrap: Bool, emmet: Bool) -> PageState {
            var state = PageState()
            state.wrapCode = wrap
            state.emmetTab = emmet
            return state
        }
        let first = state(wrap: false, emmet: true)
        let changed = state(wrap: true, emmet: false)

        EditorSwitch.heard(first, previous: nil, defaults: defaults, center: center)
        XCTAssertFalse(EditorSwitch.wrapCode.isOn(in: defaults))
        XCTAssertTrue(EditorSwitch.emmetTab.isOn(in: defaults))

        EditorSwitch.heard(changed, previous: first, defaults: defaults, center: center)
        XCTAssertTrue(EditorSwitch.wrapCode.isOn(in: defaults))
        XCTAssertFalse(EditorSwitch.emmetTab.isOn(in: defaults))

        // Back to what they were untouched: counts, since `previous` differs.
        EditorSwitch.heard(first, previous: changed, defaults: defaults, center: center)
        XCTAssertFalse(EditorSwitch.wrapCode.isOn(in: defaults))
        XCTAssertTrue(EditorSwitch.emmetTab.isOn(in: defaults))
    }

    #if os(macOS)
    /// From the message a notebook page sends to what a text file's page is
    /// told: both switches, by the names the page gives them.
    func testANotebookPagesMessageReachesTheEditor() async throws {
        let (_, page) = try await opened()
        let body: [String: Any] = [
            "path": "Io.ipynb", "dirty": false, "kernelMissing": false, "trusted": true,
            "kernels": [Any](), "backend": NSNull(), "wrapCode": true, "emmetTab": false,
        ]
        let state = try XCTUnwrap(PageState(body: body))

        PageModel().update(state, defaults: defaults, center: center)

        XCTAssertTrue(EditorSwitch.wrapCode.isOn(in: defaults))
        XCTAssertFalse(EditorSwitch.emmetTab.isOn(in: defaults))
        try await waitUntil("the switches are taken") {
            let calls = try await self.calls(page)
            return calls.contains("wrap true") && calls.contains("emmet false")
        }
    }

    // MARK: Navigation

    func testThePageStaysAndOnlyWebLinksOpenOutside() async throws {
        let (_, page) = try await opened()
        var outside: [String] = []
        page.openExternally = { outside.append($0.absoluteString) }
        _ = try await ask(page, "window.marker = 'first'")

        for leave in [
            "location.reload()",
            "document.getElementById('other').click()",
            "location.assign('/index.html')",
            "document.getElementById('file').click()",
        ] {
            _ = try await ask(page, leave)
            try await Task.sleep(for: .milliseconds(250))
            let marker = try await ask(page, "window.marker")
            XCTAssertEqual(marker, "first", leave)
            XCTAssertEqual(page.webView.url, FileEditorPage.pageURL, leave)
        }
        page.webView.reload()
        try await Task.sleep(for: .milliseconds(250)) // allow-sleep: a refused reload has no event to wait for
        let marker = try await ask(page, "window.marker")
        XCTAssertEqual(marker, "first", "WebKit's own reload")
        XCTAssertEqual(outside, [])

        _ = try await ask(page, "document.getElementById('web').click()")
        try await waitUntil("the link opens outside") { outside.count == 1 }
        _ = try await ask(page, "document.getElementById('blank').click()")
        try await waitUntil("the new-window link opens outside") { outside.count == 2 }
        XCTAssertEqual(
            outside, ["https://ganymede-notebook.com/docs/", "https://ganymede-notebook.com/docs/blank"])
        XCTAssertEqual(page.webView.url, FileEditorPage.pageURL)
    }
    #endif

    // MARK: The container

    #if os(macOS)
    private typealias Window = NSWindow
    private func window(showing container: FileEditorContainer? = nil) -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        if let container { window.contentView?.addSubview(container) }
        return window
    }
    #else
    private typealias Window = UIWindow
    private func window(showing container: FileEditorContainer? = nil) -> UIWindow {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        if let container { window.addSubview(container) }
        return window
    }
    #endif

    /// A page that isn't loaded: the container only moves its view.
    private func unloadedPage() -> FileEditorPage {
        let document = EditorDocument(EditorRequest(path: "notes.txt"), local: { nil })
        documents.append(document)
        let page = FileEditorPage(
            document: document, root: directory.appendingPathComponent("web"),
            themeStore: ThemeStore(defaults: defaults, updatesGlobalSnapshot: false),
            defaults: defaults, notificationCenter: center)
        document.attach(page: page)
        return page
    }

    private func container(_ page: FileEditorPage) -> FileEditorContainer {
        let container = FileEditorContainer(frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        container.page = page
        return container
    }

    #if os(iOS)
    // MARK: The keyboard (#1568)

    /// A shown container whose page says it is ready, though none was loaded.
    private func readyContainer() -> (FileEditorContainer, FileEditorPage, UIWindow) {
        let page = unloadedPage()
        let container = container(page)
        let window = window(showing: container)
        window.isHidden = false
        page.handle(["type": "ready"], isMainFrame: true)
        return (container, page, window)
    }

    /// Whether the editor has the keyboard, once the container's own tasks ran.
    private func hasKeyboard(_ container: FileEditorContainer) async -> Bool {
        for _ in 0..<3 { await Task { @MainActor in }.value }
        return PageWebView.firstResponderView(in: container) != nil
    }

    func testAnEditorThatHadTheKeyboardTakesItWhenItsTabIsBack() async {
        let (container, page, window) = readyContainer()
        XCTAssertTrue(page.webView.becomeFirstResponder())

        container.hidesFromAccessibility = true
        var has = await hasKeyboard(container)
        XCTAssertFalse(has, "A tab that is left gives it up")
        container.hidesFromAccessibility = false
        has = await hasKeyboard(container)
        XCTAssertTrue(has, "It is back with no tap")
        window.isHidden = true
    }

    /// Such as the sidebar's field, tapped while another tab was shown.
    func testAnEditorLeavesTheKeyboardWithAnotherViewOnScreen() async {
        let (container, page, window) = readyContainer()
        let field = UITextField(frame: CGRect(x: 0, y: 0, width: 100, height: 30))
        window.addSubview(field)
        container.currentFirstResponder = { field }
        for hidden in [false, true] {
            XCTAssertTrue(page.webView.becomeFirstResponder())
            container.hidesFromAccessibility = true
            _ = await hasKeyboard(container)
            field.alpha = hidden ? 0 : 1
            container.hidesFromAccessibility = false
            let has = await hasKeyboard(container)
            XCTAssertEqual(has, hidden, "a field that is \(hidden ? "off" : "on") screen")
        }
        window.isHidden = true
    }

    func testAnEditorStillLoadingDoesNotTakeTheKeyboardLater() async {
        let page = unloadedPage()
        let container = container(page)
        let window = window(showing: container)
        window.isHidden = false
        XCTAssertTrue(page.webView.becomeFirstResponder())
        container.hidesFromAccessibility = true
        _ = await hasKeyboard(container)
        container.hidesFromAccessibility = false
        _ = await hasKeyboard(container)
        page.handle(["type": "ready"], isMainFrame: true)
        let has = await hasKeyboard(container)
        XCTAssertFalse(has)
        window.isHidden = true
    }

    func testAnEditorWithoutTheKeyboardDoesNotTakeItWhenItsTabIsBack() async {
        let (container, page, window) = readyContainer()
        // It had the keyboard the last time its tab was left, not this time.
        XCTAssertTrue(page.webView.becomeFirstResponder())
        container.hidesFromAccessibility = true
        _ = await hasKeyboard(container)
        container.hidesFromAccessibility = false
        _ = await hasKeyboard(container)
        page.webView.endEditing(true)

        container.hidesFromAccessibility = true
        container.hidesFromAccessibility = false
        let has = await hasKeyboard(container)
        XCTAssertFalse(has)
        window.isHidden = true
    }
    #endif

    #if os(macOS)
    func testAHiddenTabsPageIsOutOfTheAccessibilityTree() {
        let container = container(unloadedPage())
        let window = window(showing: container)
        XCTAssertFalse(container.isAccessibilityHidden())

        container.hidesFromAccessibility = true
        XCTAssertTrue(container.isAccessibilityHidden())
        XCTAssertEqual(container.accessibilityChildren()?.count, 0)
        withExtendedLifetime(window) {}
    }
    #endif

    func testAContainerTakesThePageAsItComesOnScreen() {
        let page = unloadedPage()
        let first = container(page)
        XCTAssertNil(page.webView.superview, "not before it is on screen")

        let one = window(showing: first)
        XCTAssertIdentical(page.webView.superview, first)
        XCTAssertEqual(page.webView.frame, first.bounds)

        // The tab moves to another window.
        let second = container(page)
        let two = window(showing: second)
        XCTAssertIdentical(page.webView.superview, second)
        withExtendedLifetime([one, two] as [Window]) {}
    }

    func testAContainerTakesThePageBackOnlyFromOneOffScreen() {
        let page = unloadedPage()
        let first = container(page), second = container(page)
        let one = window(showing: first), two = window(showing: second)
        XCTAssertIdentical(page.webView.superview, second)

        first.adoptIfFree()
        XCTAssertIdentical(page.webView.superview, second, "it is on screen there")

        second.removeFromSuperview()
        first.adoptIfFree()
        XCTAssertIdentical(page.webView.superview, first)

        first.removeFromSuperview()
        second.adoptIfFree()
        XCTAssertIdentical(page.webView.superview, first, "neither is on screen")
        withExtendedLifetime([one, two] as [Window]) {}
    }

    func testAContainerGivenAnotherPageShowsOnlyThatOne() {
        let old = unloadedPage(), new = unloadedPage()
        let shown = container(old)
        let one = window(showing: shown)

        shown.page = new

        XCTAssertNil(old.webView.superview)
        XCTAssertEqual(shown.subviews, [new.webView])
        withExtendedLifetime(one) {}
    }

    #if os(macOS)
    func testTheEditMenusUndoAndRedoFollowThePagesHistory() async throws {
        let (_, page) = try await opened()
        let shown = container(page)
        let undo = NSMenuItem(title: "Undo", action: #selector(FileEditorContainer.undo(_:)), keyEquivalent: "")
        let redo = NSMenuItem(title: "Redo", action: #selector(FileEditorContainer.redo(_:)), keyEquivalent: "")
        func enabled() -> [Bool] { [undo, redo].map(shown.validateMenuItem) }
        XCTAssertEqual(enabled(), [false, false])

        for (canUndo, canRedo) in [(true, false), (false, true), (true, true)] {
            let message = "{ type: 'history', canUndo: \(canUndo), canRedo: \(canRedo) }"
            _ = try await ask(page, "post(\(message))")
            try await waitUntil("the menu follows \(message)") { enabled() == [canUndo, canRedo] }
        }

        shown.undo(nil)
        shown.redo(nil)
        try await waitUntil("the page undoes and redoes") {
            try await self.calls(page) == ["undo", "redo"]
        }
    }

    // MARK: Tabs

    private func editorTab(in controller: WorkspaceTabController, root: URL) throws -> (UUID, StandInPage) {
        let id = controller.addEditorTab(
            request: EditorRequest(path: root.appendingPathComponent("notes.txt").path),
            machineName: nil, sidebarRoot: root)
        let document = try XCTUnwrap(controller.sessions.first { $0.id == id }?.editorTab?.document)
        let page = StandInPage(document)
        document.attach(page: page)
        return (id, page)
    }

    func testClosingAMacTabTearsItsPageDown() throws {
        let root = URL(fileURLWithPath: "/Users/tester/Project", isDirectory: true)
        let controller = WorkspaceTabController(target: .folder(root), root: root)
        let (id, page) = try editorTab(in: controller, root: root)

        XCTAssertTrue(controller.removeSession(id))

        XCTAssertTrue(page.closed)
    }

    /// The page was typed in and the document hasn't heard: a move to another
    /// window asks, so the new window's edited dot is right.
    func testATabMovedToAnotherWindowBringsItsNewestText() async throws {
        try await assertMoveAsksForTheText { source, id, target, windows in
            WorkspaceTabHandoff().transferSession(
                sessionID: id, from: source, sourceWindow: windows[0], to: target, targetWindow: windows[1], at: nil)
        }
    }

    func testATabDraggedOutToItsOwnWindowBringsItsNewestText() async throws {
        let root = URL(fileURLWithPath: "/Users/tester/Project", isDirectory: true)
        let controller = WorkspaceTabController(target: .folder(root), root: root)
        _ = controller.addEditorTab(
            request: EditorRequest(path: root.appendingPathComponent("other.txt").path),
            machineName: nil, sidebarRoot: root)
        let (id, page) = try editorTab(in: controller, root: root)
        let document = try XCTUnwrap(controller.sessions.first { $0.id == id }?.editorTab?.document)
        page.type("typed", tell: false)
        let handoff = WorkspaceTabHandoff()

        XCTAssertTrue(handoff.detachToNewWindow(sessionID: id, from: controller) { _ in })

        try await waitUntil("the moved tab has the text") { document.dirty && document.text == "typed" }
        XCTAssertFalse(page.closed)
        if let pending = handoff.pending { handoff.take(pending) }
    }

    func testMergingWindowsBringsATabsNewestText() async throws {
        try await assertMoveAsksForTheText { _, _, _, windows in
            WorkspaceTabHandoff().mergeAllWindows(into: windows[1])
        }
    }

    private func assertMoveAsksForTheText(
        _ move: (WorkspaceTabController, UUID, WorkspaceTabController, [NSWindow]) -> Bool,
        line: UInt = #line
    ) async throws {
        let root = URL(fileURLWithPath: "/Users/tester/Project", isDirectory: true)
        let windows = [window(), window()]
        let controllers = windows.map { window in
            let controller = WorkspaceTabController(target: .folder(root), root: root)
            controller.attach(to: window)
            WorkspaceTabs.join(window)
            WorkspaceTabs.registerController(controller, for: window)
            return controller
        }
        defer {
            for (window, controller) in zip(windows, controllers) {
                WorkspaceTabs.unregisterController(controller, for: window)
                _ = WorkspaceTabs.windows.closing(window)
                window.orderOut(nil)
            }
        }
        let (id, page) = try editorTab(in: controllers[0], root: root)
        page.type("typed", tell: false)

        XCTAssertTrue(move(controllers[0], id, controllers[1], windows), line: line)

        let moved = try XCTUnwrap(controllers[1].sessions.first { $0.id == id }?.editorTab?.document, line: line)
        try await waitUntil("the moved tab has the text") { moved.dirty && moved.text == "typed" }
        XCTAssertFalse(page.closed, line: line)
    }
    #endif

    // MARK: The key row (ganymede#1624)

    func testTheTypingMessageIsRead() {
        XCTAssertEqual(FilePageMessage(body: ["type": "typing", "on": true]), .typing(true))
        XCTAssertEqual(FilePageMessage(body: ["type": "typing", "on": false]), .typing(false))
        XCTAssertNil(FilePageMessage(body: ["type": "typing"]))
    }

    /// A ready page as the iPhone's is, and what it is told of the keyboard.
    private func phonePage() -> (FileEditorPage, Told) {
        let page = unloadedPage()
        let told = Told()
        page.followsOnScreenKeyboard = true
        page.sendsKeyboard = { told.keyboard.append($0) }
        page.handle(["type": "ready"], isMainFrame: true)
        return (page, told)
    }

    @MainActor
    private final class Told {
        var keyboard: [Bool] = []
    }

    private func typing(_ page: FileEditorPage, _ on: Bool) {
        page.handle(["type": "typing", "on": on], isMainFrame: true)
    }

    func testThePageIsToldOfTheKeyboardWhenReadyAndOnChange() {
        let (page, told) = phonePage()
        XCTAssertEqual(told.keyboard, [false], "none seen yet")
        page.keyboardOverlapChanged(346)
        page.keyboardOverlapChanged(300)
        page.keyboardOverlapChanged(55)
        XCTAssertEqual(told.keyboard, [false, true, false])
        page.keyboardOverlapChanged(346)
        // Loaded again.
        told.keyboard = []
        page.handle(["type": "ready"], isMainFrame: true)
        XCTAssertEqual(told.keyboard, [true])
    }

    func testAPageThatDoesNotFollowTheKeyboardIsToldNothing() {
        let (page, told) = phonePage()
        page.followsOnScreenKeyboard = false
        told.keyboard = []
        typing(page, true)
        page.keyboardOverlapChanged(346)
        page.handle(["type": "ready"], isMainFrame: true)
        XCTAssertNil(page.onScreenKeyboard)
        XCTAssertEqual(told.keyboard, [])
        #if os(iOS)
        XCTAssertFalse(page.webView.hidesFormBar, "the iPad keeps its bar")
        #endif
    }

    #if os(iOS)
    func testTheFormBarGoesWhileTypingUnderTheKeyboard() {
        let (page, _) = phonePage()
        typing(page, true)
        XCTAssertFalse(page.webView.hidesFormBar, "a hardware keyboard keeps its bar")
        page.keyboardOverlapChanged(346)
        XCTAssertTrue(page.webView.hidesFormBar)
        XCTAssertNil(page.webView.inputAccessoryView)
        // The keyboard going, as in a rotation, leaves it out.
        page.keyboardOverlapChanged(0)
        XCTAssertTrue(page.webView.hidesFormBar)
        // Typing ending brings it back, as for the find field.
        typing(page, false)
        XCTAssertFalse(page.webView.hidesFormBar)
        page.keyboardOverlapChanged(346)
        XCTAssertFalse(page.webView.hidesFormBar, "the keyboard is another field's")
        typing(page, true)
        XCTAssertTrue(page.webView.hidesFormBar)
    }

    /// From the notification to the page: the observers `init` adds.
    func testTheKeyboardsNotificationReachesThePage() {
        let (page, told) = phonePage()
        let window = UIWindow(frame: UIScreen.main.bounds)
        page.webView.frame = window.bounds
        window.addSubview(page.webView)
        let frame = CGRect(x: 0, y: window.frame.maxY - 346, width: window.frame.width, height: 346)
        center.post(
            name: UIResponder.keyboardWillShowNotification, object: nil,
            userInfo: [UIResponder.keyboardFrameEndUserInfoKey: frame])
        let deadline = Date().addingTimeInterval(2)
        while page.onScreenKeyboard == nil, Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertEqual(page.onScreenKeyboard, true)
        XCTAssertEqual(told.keyboard, [false, true])
        page.webView.removeFromSuperview()
        withExtendedLifetime(window) {}
    }

    /// Reloading the form bar sends keyboard notifications with the frame of
    /// a moment, which must not read as the keyboard going.
    func testReloadingTheFormBarIsNotTheKeyboardGoing() {
        final class Content: UIView {
            var onReload: (() -> Void)?
            var reloads = 0
            override var canBecomeFirstResponder: Bool { true }
            override func reloadInputViews() {
                reloads += 1
                super.reloadInputViews()
                if reloads < 20 { onReload?() }
            }
        }
        let (page, told) = phonePage()
        let window = UIWindow(frame: UIScreen.main.bounds)
        let content = Content()
        page.webView.frame = window.bounds
        page.webView.scrollView.addSubview(content)
        window.addSubview(page.webView)
        window.isHidden = false
        typing(page, true)
        XCTAssertTrue(content.becomeFirstResponder())
        content.reloads = 0
        content.onReload = { page.keyboardOverlapChanged(68) }
        page.keyboardOverlapChanged(346)
        XCTAssertEqual(content.reloads, 1)
        XCTAssertTrue(page.webView.hidesFormBar)
        XCTAssertEqual(page.onScreenKeyboard, true)
        XCTAssertEqual(told.keyboard, [false, true])
        content.onReload = nil
        content.resignFirstResponder()
        content.removeFromSuperview()
        page.webView.removeFromSuperview()
        window.isHidden = true
    }

    func testAPageThatLoadsAgainIsNotBeingTypedIn() {
        let (page, _) = phonePage()
        typing(page, true)
        page.keyboardOverlapChanged(346)
        page.webViewWebContentProcessDidTerminate(page.webView)
        XCTAssertFalse(page.typing)
        XCTAssertFalse(page.webView.hidesFormBar)
    }

    /// A page can go without `close()`; its observers go with it.
    func testAPageThatGoesTakesItsKeyboardObserversWithIt() {
        final class Center: NotificationCenter, @unchecked Sendable {
            var keyboard: [NSObjectProtocol] = []
            override func addObserver(
                forName name: NSNotification.Name?, object obj: Any?, queue: OperationQueue?,
                using block: @escaping @Sendable (Notification) -> Void
            ) -> NSObjectProtocol {
                let token = super.addObserver(forName: name, object: obj, queue: queue, using: block)
                if name?.rawValue.contains("Keyboard") == true { keyboard.append(token) }
                return token
            }
            override func removeObserver(_ observer: Any) {
                keyboard.removeAll { $0 === observer as AnyObject }
                super.removeObserver(observer)
            }
        }
        let center = Center()
        autoreleasepool {
            let document = EditorDocument(EditorRequest(path: "notes.txt"), local: { nil })
            let page = FileEditorPage(
                document: document, root: directory.appendingPathComponent("web"),
                themeStore: ThemeStore(defaults: defaults, updatesGlobalSnapshot: false),
                defaults: defaults, notificationCenter: center)
            XCTAssertEqual(center.keyboard.count, 3)
            withExtendedLifetime(page) {}
        }
        let deadline = Date().addingTimeInterval(5)
        while !center.keyboard.isEmpty, Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertEqual(center.keyboard.count, 0)
    }

    func testAClosedPageNoLongerFollowsTheKeyboard() {
        let (page, _) = phonePage()
        page.keyboardOverlapChanged(346)
        page.close()
        center.post(name: UIResponder.keyboardWillHideNotification, object: nil)
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(page.onScreenKeyboard, true)
    }
    #endif

    #if os(macOS)
    // MARK: The built page

    /// The editor as the app bundles it.
    func testTheBuiltEditorShowsEditsAndGivesItsText() async throws {
        let built = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // GanymedeTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // apple
            .appendingPathComponent("build/web", isDirectory: true)
        guard FileManager.default.fileExists(atPath: built.appendingPathComponent("file.html").path) else {
            throw XCTSkip("apps/apple/build/web/file.html not built yet: run apps/apple/scripts/bootstrap.sh")
        }
        let (document, page) = try await opened(root: built)
        page.webView.frame = CGRect(x: 0, y: 0, width: 640, height: 480)
        try await waitUntil("the text is shown") {
            try await self.ask(page, "document.querySelector('.cm-content')?.innerText").contains("start")
        }
        XCTAssertNil(document.problem)
        let first = try await text(page)
        XCTAssertEqual(first, "start\r\nend\r\n")
        XCTAssertFalse(document.dirty)

        _ = try await ask(page, """
        document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Tab', code: 'Tab', keyCode: 9, bubbles: true, cancelable: true }))
        """)
        try await waitUntil("the edit is heard") { document.dirty }
        try await waitUntil("the page can undo") { page.canUndo }
        let edited = try await unwrap(text(page))
        XCTAssertNotEqual(edited, "start\r\nend\r\n")
        XCTAssertEqual(edited.trimmingCharacters(in: .whitespaces), "start\r\nend\r\n")

        page.command("undo")
        try await waitUntil("the page can redo") { page.canRedo }
        let undone = try await text(page)
        XCTAssertEqual(undone, "start\r\nend\r\n")
    }

    private func unwrap(_ text: String?) throws -> String { try XCTUnwrap(text) }
    #endif
}
