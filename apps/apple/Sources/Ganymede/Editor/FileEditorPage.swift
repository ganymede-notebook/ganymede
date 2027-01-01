import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// What `file.html` posts to the `ganymedeFile` handler (#1502), as
/// `apps/web/src/lib/file-page.ts` sends it.
enum FilePageMessage: Equatable {
    case ready
    case edited(generation: Int, revision: Int)
    case text(EditorPageText)
    case save
    case history(canUndo: Bool, canRedo: Bool)
    /// Another file of the same server, where a definition is (#1570).
    case open(path: String, at: EditorPosition)
    /// What a language server's answer has to say to the person.
    case notice(String)
    /// The page's editor is being typed in, with its key row, or no longer
    /// (ganymede#1624).
    case typing(Bool)

    /// The message in `body` as WebKit hands it over; nil for anything else.
    init?(body: Any) {
        guard let body = body as? [String: Any], let type = body["type"] as? String else { return nil }
        switch type {
        case "ready":
            self = .ready
        case "edited":
            guard let generation = body["generation"] as? Int, let revision = body["revision"] as? Int
            else { return nil }
            self = .edited(generation: generation, revision: revision)
        case "text":
            guard let text = EditorPageText(body: body) else { return nil }
            self = .text(text)
        case "save":
            self = .save
        case "history":
            guard let canUndo = body["canUndo"] as? Bool, let canRedo = body["canRedo"] as? Bool
            else { return nil }
            self = .history(canUndo: canUndo, canRedo: canRedo)
        case "open":
            guard let path = body["path"] as? String,
                  let line = body["line"] as? Int, let character = body["character"] as? Int
            else { return nil }
            self = .open(path: path, at: EditorPosition(line: line, character: character))
        case "notice":
            guard let message = body["message"] as? String else { return nil }
            self = .notice(message)
        case "typing":
            guard let on = body["on"] as? Bool else { return nil }
            self = .typing(on)
        default:
            return nil
        }
    }
}

extension EditorPageText {
    /// `{ generation, revision, text }` as WebKit hands it over.
    init?(body: Any) {
        guard let body = body as? [String: Any],
              let generation = body["generation"] as? Int,
              let revision = body["revision"] as? Int,
              let text = body["text"] as? String
        else { return nil }
        self.init(generation: generation, revision: revision, text: text)
    }
}

extension Notification.Name {
    /// A switch of the cells' that the text editor follows changed.
    static let editorSwitchChanged = Notification.Name("GanymedeEditorSwitchChanged")
}

/// The cells' switches that text files follow too: Wrap Code (#1502), Expand
/// Emmet Abbreviations with Tab (#1526) and Show Type Errors (#1570). The app's notebook page keeps
/// them and tells the app in its `state` message; the editor's page has no
/// server, so no storage of the notebook page's.
enum EditorSwitch: String, CaseIterable {
    case wrapCode = "editorWrapCode"
    case emmetTab = "editorEmmetTab"
    case typeErrors = "editorTypeErrors"

    /// What it is until the person changes it.
    private var untouched: Bool { self != .wrapCode }

    func isOn(in defaults: UserDefaults) -> Bool {
        defaults.object(forKey: rawValue) as? Bool ?? untouched
    }

    /// Records what a notebook page says, `previous` being what it said
    /// before. A page's first word counts only when it was changed: one whose
    /// switch was never touched must not undo another's.
    func heard(
        _ on: Bool?, previous: Bool?, defaults: UserDefaults, center: NotificationCenter = .default
    ) {
        guard let on, on != previous, previous != nil || on != untouched, on != isOn(in: defaults) else { return }
        defaults.set(on, forKey: rawValue)
        center.post(name: .editorSwitchChanged, object: nil)
    }

    /// Records every switch in a notebook page's `state` message, `previous`
    /// being the state before it.
    static func heard(
        _ state: PageState, previous: PageState?, defaults: UserDefaults, center: NotificationCenter = .default
    ) {
        wrapCode.heard(state.wrapCode, previous: previous?.wrapCode, defaults: defaults, center: center)
        emmetTab.heard(state.emmetTab, previous: previous?.emmetTab, defaults: defaults, center: center)
        typeErrors.heard(state.typeErrors, previous: previous?.typeErrors, defaults: defaults, center: center)
    }

    /// What the page reads as it loads.
    func pageScript(in defaults: UserDefaults) -> String {
        "window.\(global) = \(isOn(in: defaults));"
    }

    /// The same, told to a loaded page too.
    func updateScript(in defaults: UserDefaults) -> String {
        "\(pageScript(in: defaults)) window.__ganymedeFile?.\(setter)(\(isOn(in: defaults)));"
    }

    private var global: String {
        switch self {
        case .wrapCode: "ganymedeWrapCode"
        case .emmetTab: "ganymedeEmmetTab"
        case .typeErrors: "ganymedeTypeErrors"
        }
    }

    private var setter: String {
        switch self {
        case .wrapCode: "setWrap"
        case .emmetTab: "setEmmetTab"
        case .typeErrors: "setTypeErrors"
        }
    }
}

/// The editor page of one document (#1502): a web view of the bundled
/// `file.html`, which holds the text and nothing else. It has the bundle's
/// files and no server: no cookies, no token, and it stores nothing. What it
/// needs of its file's language servers it asks the app (`EditorLanguageServers`).
@MainActor
final class FileEditorPage: NSObject, EditorPage, WKNavigationDelegate {
    static let scheme = "ganymede-file"
    static let pageURL = URL(string: "\(scheme)://app/file.html")!
    static let handlerName = "ganymedeFile"
    static let serverHandlerName = "ganymedeServer"
    static let store = UUID(uuidString: "C1B0E7D4-3A62-4F19-8E5D-7B9A20C46F13")!

    let webView: FileEditorWebView
    let servers: EditorLanguageServers
    private weak var document: EditorDocument?
    private let themeStore: ThemeStore
    private let defaults: UserDefaults
    /// The page has posted `ready`, and its process hasn't ended since.
    private(set) var ready = false
    private(set) var canUndo = false
    private(set) var canRedo = false
    /// Whether the page's editor is being typed in, as the page says.
    private(set) var typing = false
    /// Whether the on-screen keyboard is up; nil until one has been seen to
    /// come or go, and always nil where the page isn't told (the iPad, the
    /// Mac), so the page measures for itself.
    private(set) var onScreenKeyboard: Bool?
    /// Whether this page follows the on-screen keyboard: the iPhone's, as
    /// `PageModel.followsOnScreenKeyboard`. Tests set it.
    #if os(iOS)
    var followsOnScreenKeyboard = UIDevice.current.userInterfaceIdiom == .phone
    #else
    var followsOnScreenKeyboard = false
    #endif
    /// Set while the form bar is reloaded, whose keyboard notifications are
    /// ignored (`PageModel.changesFormBar`).
    private var changesFormBar = false
    private var keyboardObservers: [NSObjectProtocol] = []
    private let notificationCenter: NotificationCenter
    /// Tells the page whether the keyboard is up; nil calls its script.
    /// Tests set it.
    var sendsKeyboard: (@MainActor (Bool) -> Void)?
    /// `focus()` came before the page could take it.
    private var wantsFocus = false
    private(set) var needsReload = false
    /// When the page's process ended lately; this many in `endsWindow` and
    /// it isn't loaded again unasked, since the file may be the cause.
    private var ends: [ContinuousClock.Instant] = []
    private static let endsAllowed = 3
    private static let endsWindow: Duration = .seconds(60)
    private var themeObserver: ThemeObserver?
    private var fontObserver: CodeFontObserver?
    private var switchObserver: ForegroundObserver?
    private var foregroundObserver: ForegroundObserver?
    /// The time, for `endsWindow`; tests set it.
    var now: () -> ContinuousClock.Instant = { ContinuousClock.now }
    var openExternally: (URL) -> Void = { url in
        #if os(macOS)
        NSWorkspace.shared.open(url)
        #else
        UIApplication.shared.open(url)
        #endif
    }
    var isBackgrounded: () -> Bool = {
        #if os(macOS)
        false
        #else
        UIApplication.shared.applicationState == .background
        #endif
    }

    init(
        document: EditorDocument,
        root: URL,
        themeStore: ThemeStore? = nil,
        defaults: UserDefaults? = nil,
        notificationCenter: NotificationCenter = .default
    ) {
        self.document = document
        self.themeStore = themeStore ?? .shared
        self.defaults = defaults ?? UITestHarness.defaults
        self.notificationCenter = notificationCenter
        let config = WKWebViewConfiguration()
        // Its own store, as the kernel page has one, without the notebook
        // pages' login cookie.
        config.websiteDataStore = WKWebsiteDataStore(forIdentifier: Self.store)
        // A tab behind another is in no window, where WebKit suspends a page
        // by default: a save there still needs the page's text.
        config.preferences.inactiveSchedulingPolicy = .none
        config.setURLSchemeHandler(
            APIReferenceSchemeHandler(root: root, scheme: Self.scheme), forURLScheme: Self.scheme)
        webView = FileEditorWebView(frame: .zero, configuration: config)
        servers = EditorLanguageServers { [weak document] in document?.endpoint }
        super.init()
        servers.document = document
        servers.tell = { [weak self] event in self?.heard(event) }
        config.userContentController.addScriptMessageHandler(
            LanguageServerHandler(servers), contentWorld: .page, name: Self.serverHandlerName)
        config.userContentController.add(FilePageHandler(self), name: Self.handlerName)
        webView.page = self
        webView.navigationDelegate = self
        webView.isInspectable = true
        #if os(macOS)
        webView.setValue(false, forKey: "drawsBackground")
        webView.setAccessibilityIdentifier("editor-text-view")
        #else
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // The editor scrolls itself; the page is exactly the view's size.
        webView.scrollView.isScrollEnabled = false
        webView.allowsLinkPreview = false
        webView.accessibilityIdentifier = "editor-text-view"
        foregroundObserver = ForegroundObserver(
            name: UIApplication.didBecomeActiveNotification, center: notificationCenter
        ) { [weak self] in
            self?.reloadIfNeeded()
        }
        keyboardObservers = observeKeyboardOverlap(
            center: notificationCenter,
            window: { [weak self] in self?.webView.window },
            changed: { [weak self] overlap in self?.keyboardOverlapChanged(overlap) })
        #endif
        themeObserver = observeAppTheme { [weak self] in
            guard let self else { return }
            self.scriptsChanged(self.themeStore.updateScript)
        }
        fontObserver = observeCodeFont { [weak self] in
            self?.scriptsChanged(CodeFont.updateScript)
        }
        switchObserver = ForegroundObserver(name: .editorSwitchChanged, center: notificationCenter) { [weak self] in
            guard let self else { return }
            self.scriptsChanged(
                EditorSwitch.allCases.map { $0.updateScript(in: self.defaults) }.joined(separator: "\n"))
        }
        installScripts()
        webView.load(URLRequest(url: Self.pageURL))
    }

    // A page can go without `close()`.
    deinit {
        for token in keyboardObservers { notificationCenter.removeObserver(token) }
    }

    /// What the page reads as it loads: theme, code font and the cells' switches.
    private func installScripts() {
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(themeStore.pageScript)
        controller.addUserScript(CodeFont.pageScript)
        controller.addUserScript(WKUserScript(
            source: EditorSwitch.allCases.map { $0.pageScript(in: defaults) }.joined(separator: "\n"),
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    /// A setting changed: later loads and the loaded page take it.
    private func scriptsChanged(_ update: String) {
        installScripts()
        run(update)
    }

    private func run(_ script: String) {
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: EditorPage

    func show(_ content: EditorPageContent, reply: @escaping @MainActor (EditorPageShown?) -> Void) {
        // Not loaded yet: the document gives its text on `ready`.
        guard ready else { return reply(EditorPageShown(accepted: true, revision: 0)) }
        var object: [String: Any] = [
            "text": content.text,
            "name": content.name,
            "path": content.path,
            "readOnly": content.readOnly,
            "generation": content.generation,
        ]
        if let revision = content.unlessEditedAfter { object["unlessEditedAfter"] = revision }
        webView.callAsyncJavaScript(
            "return window.__ganymedeFile.set(content)",
            arguments: ["content": object], in: nil, in: .page
        ) { result in
            guard case .success(let value) = result,
                  let answer = value as? [String: Any],
                  let accepted = answer["accepted"] as? Bool,
                  let revision = answer["revision"] as? Int
            else { return reply(nil) }
            reply(EditorPageShown(accepted: accepted, revision: revision))
        }
    }

    func currentText(reply: @escaping @MainActor (EditorPageText?) -> Void) {
        guard ready else { return reply(nil) }
        // The completion-handler form: the async one traps on a null answer.
        webView.callAsyncJavaScript(
            "return window.__ganymedeFile.text()", arguments: [:], in: nil, in: .page
        ) { result in
            guard case .success(let value) = result else { return reply(nil) }
            reply(EditorPageText(body: value))
        }
    }

    func setName(_ name: String, path: String) {
        call("setName(name, path)", ["name": name, "path": path])
    }

    func setReadOnly(_ readOnly: Bool) {
        call("setReadOnly(on)", ["on": readOnly])
    }

    func saved() {
        call("saved()", [:])
    }

    func reveal(_ position: EditorPosition) {
        call("reveal({ line, character })", ["line": position.line, "character": position.character])
        // The cursor shows only in the editor with the keyboard.
        focus()
    }

    /// Calls the page, in turn with the others, for no answer.
    private func call(_ function: String, _ arguments: [String: Any]) {
        guard ready else { return }
        webView.callAsyncJavaScript(
            "window.__ganymedeFile.\(function)", arguments: arguments, in: nil, in: .page, completionHandler: nil)
    }

    private func heard(_ event: LanguageSocketEvent) {
        call("socket(event)", ["event": event.body])
    }

    func disconnect() {
        servers.closeAll()
    }

    func close() {
        servers.closeAll()
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: Self.serverHandlerName, contentWorld: .page)
        webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.handlerName)
        themeObserver = nil
        fontObserver = nil
        switchObserver = nil
        foregroundObserver = nil
        for token in keyboardObservers { notificationCenter.removeObserver(token) }
        keyboardObservers = []
        ready = false
        webView.stopLoading()
        webView.removeFromSuperview()
    }

    // MARK: Commands

    /// Runs one of the page's commands: `undo`, `redo`, `find`,
    /// `find-next`, `find-previous` or `focus`.
    func command(_ name: String) {
        guard ready else { return }
        run("window.__ganymedeFile?.command('\(name)')")
    }

    /// Edit › Find…: the find field takes the keyboard, so the page does.
    func find() {
        #if os(macOS)
        webView.window?.makeFirstResponder(webView)
        #endif
        command("find")
    }

    /// Gives the editor the keyboard, now or once it is on screen and ready.
    func focus() {
        wantsFocus = true
        focusIfWanted()
    }

    func focusIfWanted() {
        guard wantsFocus, ready, let window = webView.window else { return }
        wantsFocus = false
        #if os(macOS)
        window.makeFirstResponder(webView)
        #else
        _ = window
        _ = webView.becomeFirstResponder()
        #endif
        command("focus")
    }

    // MARK: The on-screen keyboard

    /// The keyboard now covers `overlap` points of the window.
    func keyboardOverlapChanged(_ overlap: CGFloat) {
        guard followsOnScreenKeyboard, !changesFormBar else { return }
        let up = PhoneEditingChrome.keyboardUp(overlap: overlap)
        guard up != onScreenKeyboard else { return }
        onScreenKeyboard = up
        // Once the page is ready; until then, `ready` sends it.
        tellKeyboard()
        applyFormBar()
    }

    private func tellKeyboard() {
        guard ready, followsOnScreenKeyboard else { return }
        let up = onScreenKeyboard == true
        if let sendsKeyboard { return sendsKeyboard(up) }
        call("keyboard(on)", ["on": up])
    }

    private func typingChanged(_ on: Bool) {
        typing = on
        applyFormBar()
    }

    /// The system's form bar goes while the page's key row shows, and comes
    /// back when typing ends, not when only the keyboard goes
    /// (`PageModel.applyFormBar`, which says why).
    private func applyFormBar() {
        #if os(iOS)
        if webView.hidesFormBar, typing, onScreenKeyboard == false { return }
        changesFormBar = true
        defer { changesFormBar = false }
        webView.hidesFormBar = typing && onScreenKeyboard == true
        #endif
    }

    // MARK: Messages

    func handle(_ body: Any, isMainFrame: Bool) {
        guard isMainFrame, let message = FilePageMessage(body: body), let document else { return }
        switch message {
        case .ready:
            // A page before this one had its own.
            servers.closeAll()
            ready = true
            canUndo = false
            canRedo = false
            typingChanged(false)
            tellKeyboard()
            document.pageReady()
            focusIfWanted()
        case .edited(let generation, let revision):
            document.edited(generation: generation, revision: revision)
        case .text(let text):
            document.received(text)
        case .save:
            Task { await document.saveAsked() }
        case .history(let canUndo, let canRedo):
            self.canUndo = canUndo
            self.canRedo = canRedo
        case .open(let path, let position):
            document.open(path, at: position)
        case .notice(let message):
            document.notice = message
        case .typing(let on):
            typingChanged(on)
        }
    }

    // MARK: Navigation

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let url = navigationAction.request.url
        // Only this app loads the page; a reload would lose cursor and undo.
        if url == Self.pageURL, navigationAction.targetFrame?.isMainFrame == true,
           navigationAction.navigationType != .reload {
            return decisionHandler(.allow)
        }
        if navigationAction.navigationType == .linkActivated, let url,
           APIReferenceResources.isExternalNavigableURL(url) {
            openExternally(url)
        }
        decisionHandler(.cancel)
    }

    // MARK: Recovery

    /// The page's process ended: load it again, which gets the last text the
    /// document has. In the background that waits for the foreground.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ready = false
        typingChanged(false)
        servers.closeAll()
        let now = self.now()
        ends = ends.filter { now - $0 < Self.endsWindow } + [now]
        guard ends.count < Self.endsAllowed else {
            document?.pageStopped()
            return
        }
        needsReload = true
        if !isBackgrounded() { reloadIfNeeded() }
    }

    func reload() {
        ends = []
        needsReload = true
        reloadIfNeeded()
    }

    func reloadIfNeeded() {
        guard needsReload else { return }
        needsReload = false
        typingChanged(false)
        installScripts()
        webView.load(URLRequest(url: Self.pageURL))
    }
}

/// The `ganymedeFile` handler; weak, since the content controller keeps its
/// handlers.
@MainActor
private final class FilePageHandler: NSObject, WKScriptMessageHandler {
    weak var page: FileEditorPage?

    init(_ page: FileEditorPage) {
        self.page = page
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        page?.handle(message.body, isMainFrame: message.frameInfo.isMainFrame)
    }
}

/// The editor page's web view, with what the system asks of a text view.
/// Cut, Copy, Paste and Select All are WebKit's own.
final class FileEditorWebView: WKWebView {
    weak var page: FileEditorPage?

    #if os(macOS)
    /// Items of a web page's menu that mean nothing in an editor.
    private static let pageMenuItems: Set<String> = [
        "WKMenuItemIdentifierReload", "WKMenuItemIdentifierGoBack", "WKMenuItemIdentifierGoForward",
    ]

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        for item in menu.items where Self.pageMenuItems.contains(item.identifier?.rawValue ?? "") {
            menu.removeItem(item)
        }
    }
    #else
    /// Whether the system's form bar (the arrows and checkmark over the
    /// keyboard) is left out while the page's key row shows (ganymede#1624),
    /// as `PageWebView.hidesFormBar` does for cells.
    var hidesFormBar = false {
        didSet {
            guard hidesFormBar != oldValue else { return }
            PageWebView.firstResponderView(in: self)?.reloadInputViews()
        }
    }

    override var inputAccessoryView: UIView? {
        hidesFormBar ? nil : super.inputAccessoryView
    }

    // The menu bar's Find (`IPadPageButton.findInFirstResponder`) goes up the
    // responder chain to here; the page has its own find panel.
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        let find: [Selector] = [
            #selector(UIResponderStandardEditActions.find(_:)),
            #selector(UIResponderStandardEditActions.findNext(_:)),
            #selector(UIResponderStandardEditActions.findPrevious(_:)),
        ]
        if find.contains(action) { return page?.ready == true }
        // The editor makes some edits itself (Return, paired brackets, Emmet),
        // which WebKit's own undo doesn't know.
        if action == #selector(undo(_:)) { return page?.canUndo == true }
        if action == #selector(redo(_:)) { return page?.canRedo == true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func find(_ sender: Any?) { page?.command("find") }
    override func findNext(_ sender: Any?) { page?.command("find-next") }
    override func findPrevious(_ sender: Any?) { page?.command("find-previous") }
    @objc func undo(_ sender: Any?) { page?.command("undo") }
    @objc func redo(_ sender: Any?) { page?.command("redo") }
    #endif
}

/// Where a document's web view is shown. The web view is the document's: a
/// container takes it when it comes on screen, so a tab switch or a move to
/// another window keeps the page as it is.
#if os(macOS)
final class FileEditorContainer: NSView, NSMenuItemValidation {
    var page: FileEditorPage? {
        didSet {
            guard page !== oldValue else { return }
            if let old = oldValue?.webView, old.superview === self { old.removeFromSuperview() }
            if window != nil { adopt() }
        }
    }

    /// True while its tab isn't selected: the tab host's
    /// `accessibilityHidden` doesn't reach the web view in here.
    var hidesFromAccessibility = false

    override func isAccessibilityHidden() -> Bool {
        hidesFromAccessibility || super.isAccessibilityHidden()
    }

    override func accessibilityChildren() -> [Any]? {
        hidesFromAccessibility ? [] : super.accessibilityChildren()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { adopt() }
    }

    /// Takes the web view from wherever it was.
    func adopt() {
        guard let page else { return }
        let view = page.webView
        if view.superview !== self {
            view.frame = bounds
            view.autoresizingMask = [.width, .height]
            addSubview(view)
        }
        page.focusIfWanted()
    }

    /// Takes the web view back if no container on screen has it.
    func adoptIfFree() {
        guard window != nil, let view = page?.webView, view.superview?.window == nil else { return }
        adopt()
    }

    // Edit > Undo and Redo: the web view passes them up to here, and the
    // editor's own history answers.
    @objc func undo(_ sender: Any?) { page?.command("undo") }
    @objc func redo(_ sender: Any?) { page?.command("redo") }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(undo(_:)) { return page?.canUndo == true }
        if item.action == #selector(redo(_:)) { return page?.canRedo == true }
        return true
    }
}
#else
final class FileEditorContainer: UIView {
    var page: FileEditorPage? {
        didSet {
            guard page !== oldValue else { return }
            if let old = oldValue?.webView, old.superview === self { old.removeFromSuperview() }
            if window != nil { adopt() }
        }
    }

    /// True while its iPad tab isn't selected: an empty
    /// `accessibilityElements` takes the page out of the tree (#1227).
    var hidesFromAccessibility = false {
        didSet {
            guard hidesFromAccessibility != oldValue else { return }
            accessibilityElements = hidesFromAccessibility ? [] : nil
            if hidesFromAccessibility {
                hadKeyboard = PageWebView.firstResponderView(in: self) != nil
                page?.webView.endEditingOnceHidden()
            } else if hadKeyboard {
                hadKeyboard = false
                takeKeyboardIfFree()
            }
        }
    }

    /// The editor was being typed in as its tab was left.
    private var hadKeyboard = false

    /// What has the keyboard; tests, which run in no app, give their own.
    var currentFirstResponder: @MainActor () -> UIResponder? = PageWebView.currentFirstResponder

    /// Goes on typing where the tab was left, with no tap (#1568), unless
    /// another view on screen has the keyboard. Not within SwiftUI's update.
    /// A page still loading isn't asked: it would take the keyboard once it is
    /// ready, whatever has it by then.
    private func takeKeyboardIfFree() {
        Task { @MainActor [weak self] in
            guard let self, !self.hidesFromAccessibility, let page = self.page, page.ready else { return }
            if let view = self.currentFirstResponder() as? UIView, !PageWebView.isOffScreen(view) { return }
            page.focus()
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { adopt() }
    }

    /// Takes the web view from wherever it was.
    func adopt() {
        guard let page else { return }
        let view = page.webView
        if view.superview !== self {
            view.frame = bounds
            view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            addSubview(view)
        }
        page.focusIfWanted()
    }

    /// Takes the web view back if no container on screen has it.
    func adoptIfFree() {
        guard window != nil, let view = page?.webView, view.superview?.window == nil else { return }
        adopt()
    }
}
#endif

extension EditorDocument {
    /// This document's editor page, made the first time it is shown.
    func filePage() -> FileEditorPage {
        if let page = page as? FileEditorPage { return page }
        // A build without `web/` shows an empty editor; the bundle check
        // fails a build without `file.html`.
        let page = FileEditorPage(
            document: self, root: APIReferenceResources.bundledRoot() ?? Bundle.main.bundleURL)
        attach(page: page)
        return page
    }
}
