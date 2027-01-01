import WebKit
import XCTest
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// When the page counts as ready for commands (#205, #640).
@MainActor
final class PageModelTests: XCTestCase {
    private var connected: PageState {
        var state = PageState()
        state.backend = PageState.Backend(label: "Ganymede", detail: "local server")
        return state
    }

    func testAStateWithABackendMakesThePageReady() {
        let page = PageModel()
        page.update(PageState())
        XCTAssertFalse(page.ready, "no backend yet")
        page.update(connected)
        XCTAssertTrue(page.ready)
    }

    // MARK: A notebook held until shown (#1225)

    private var openScript: String { PageCommand.script("open", arg: "a.ipynb") }

    private var showingNotebook: PageState {
        var state = connected
        state.path = "a.ipynb"
        state.notebookOpen = true
        return state
    }

    /// A page that records what it is sent.
    private func recordingPage() -> (PageModel, () -> [String]) {
        final class Sent { var scripts: [String] = [] }
        let sent = Sent()
        let page = PageModel()
        page.scriptRunner = { sent.scripts.append($0) }
        return (page, { sent.scripts.filter { $0 == PageCommand.script("open", arg: "a.ipynb") } })
    }

    func testAHeldNotebookIsOpenedOnceWhenThePageConnects() {
        let (page, opens) = recordingPage()
        page.openUntilShown("a.ipynb")
        XCTAssertEqual(page.askedOpen, "a.ipynb")
        // A first start that failed: the next one's page takes it.
        page.reset(forStart: 0)
        XCTAssertEqual(opens(), [])
        page.update(connected)
        XCTAssertEqual(opens(), [openScript])
    }

    func testAHeldNotebookIsAskedForAgainUntilItShows() {
        let (page, opens) = recordingPage()
        page.openUntilShown("a.ipynb")
        page.update(connected)
        page.webContentProcessDidTerminate()
        page.update(connected)
        XCTAssertEqual(opens(), [openScript, openScript])
        page.update(showingNotebook)
        XCTAssertNil(page.heldOpen)
        page.webContentProcessDidTerminate()
        page.update(connected)
        XCTAssertEqual(opens(), [openScript, openScript])
    }

    func testAnotherOpenTakesAHeldNotebooksPlace() {
        let (page, opens) = recordingPage()
        page.openUntilShown("a.ipynb")
        page.run("open", arg: "b.ipynb")
        XCTAssertNil(page.heldOpen)
        XCTAssertEqual(page.askedOpen, "b.ipynb")
        page.update(connected)
        page.webContentProcessDidTerminate()
        page.update(connected)
        XCTAssertEqual(opens().count, 1)
    }

    func testANewNotebookOrConsoleTakesAHeldNotebooksPlace() {
        for command in ["new-notebook", "open-console", "new-duckdb-console"] {
            let (page, opens) = recordingPage()
            page.openUntilShown("a.ipynb")
            page.run(command, arg: "Ganymede")
            XCTAssertNil(page.heldOpen, command)
            XCTAssertNil(page.askedOpen, command)
            page.update(connected)
            page.webContentProcessDidTerminate()
            page.update(connected)
            XCTAssertEqual(opens().count, 1, command)
        }
    }

    func testAHeldNotebookIsNotThePersonsCommand() {
        let page = PageModel()
        page.openUntilShown("a.ipynb")
        XCTAssertFalse(page.usedByPerson)
        page.run("open", arg: "b.ipynb")
        XCTAssertTrue(page.usedByPerson)
    }

    func testAnOldServersPageDoesNotEndTheHold() {
        let (page, opens) = recordingPage()
        page.openUntilShown("a.ipynb")
        page.reset(forStart: 1)
        page.update(showingNotebook)
        XCTAssertEqual(page.heldOpen, "a.ipynb")
        XCTAssertEqual(opens(), [])
    }

    func testAShownDataFileEndsTheHold() {
        let page = PageModel()
        page.openUntilShown("t.csv")
        var state = connected
        state.path = "t.csv"
        page.update(state)
        XCTAssertNil(page.heldOpen)
    }

    func testACancelledHeldNotebookIsNotSent() {
        let (page, opens) = recordingPage()
        page.openUntilShown("a.ipynb")
        page.cancelHeldOpen()
        page.update(connected)
        XCTAssertEqual(opens(), [])
    }

    func testAForgottenPageHasNothingAsked() {
        let page = PageModel()
        page.openUntilShown("a.ipynb")
        page.forgetPage()
        XCTAssertNil(page.askedOpen)
        XCTAssertNil(page.heldOpen)
        XCTAssertEqual(page.pendingCount, 0)
    }

    // MARK: Server stopped (#1464)

    private func stoppedState(_ stopped: Bool?) -> PageState {
        var state = connected
        state.serverStopped = stopped
        return state
    }

    /// A page of a machine the reachability watches, with a probe that never
    /// answers so only the test's own records show.
    private func machinePage(
        _ place: Place?, id: String
    ) -> (page: PageModel, reachability: PlaceReachability) {
        let reachability = PlaceReachability(
            probe: { _, _ in
                try? await Task.sleep(nanoseconds: 100_000_000_000)
                return false
            },
            sleep: { _ in }
        )
        reachability.watch([.machine(id)], on: URL(string: "http://127.0.0.1:8123/?token=abc")!)
        let page = PageModel()
        page.place = place
        page.reachability = reachability
        return (page, reachability)
    }

    func testAPageTellsTheSharedReachabilityByDefault() {
        XCTAssertTrue(PageModel().reachability === PlaceReachability.shared)
    }

    func testAPageReportingItsServerStoppedMarksItsMachineOnChangeOnly() {
        let id = "3F2B8C1E-AAAA-4BBB-8CCC-0123456789AB"
        let (page, reachability) = machinePage(.machine(id), id: id)
        defer { reachability.watch([], on: nil) }
        page.update(stoppedState(nil))
        XCTAssertFalse(reachability.isServerStopped(.machine(id)))
        page.update(stoppedState(true))
        XCTAssertTrue(reachability.isServerStopped(.machine(id)))
        // A poll answers; the page posting the same state again isn't a change.
        reachability.recorded(true, for: id)
        page.update(stoppedState(true))
        XCTAssertFalse(reachability.isServerStopped(.machine(id)))
    }

    func testAPageThatReportedStoppedThenLiveClearsItWithoutAPoll() {
        let id = "3F2B8C1E-AAAA-4BBB-8CCC-0123456789AB"
        let (page, reachability) = machinePage(.machine(id), id: id)
        defer { reachability.watch([], on: nil) }
        page.update(stoppedState(true))
        XCTAssertTrue(reachability.isServerStopped(.machine(id)))
        page.update(stoppedState(false))
        XCTAssertFalse(reachability.isServerStopped(.machine(id)))
    }

    func testAStateWithoutServerStoppedIsNoNewsNotBack() {
        let id = "3F2B8C1E-AAAA-4BBB-8CCC-0123456789AB"
        let (page, reachability) = machinePage(.machine(id), id: id)
        defer { reachability.watch([], on: nil) }
        page.update(stoppedState(true))
        // A reloaded page's first state, or a closed notebook: nothing.
        page.update(stoppedState(nil))
        XCTAssertTrue(reachability.isServerStopped(.machine(id)))
        page.update(stoppedState(false))
        XCTAssertFalse(reachability.isServerStopped(.machine(id)))
    }

    func testANewPageNeverReportedStoppedSoItsLiveRoomClearsNothing() {
        let id = "3F2B8C1E-AAAA-4BBB-8CCC-0123456789AB"
        let (page, reachability) = machinePage(.machine(id), id: id)
        defer { reachability.watch([], on: nil) }
        page.update(stoppedState(true))
        XCTAssertTrue(reachability.isServerStopped(.machine(id)))
        // Another place's page loads into the same model.
        page.forgetPage()
        let load = NSObject()
        page.loadStarted(load, start: 1)
        page.committed(load)
        page.update(stoppedState(false))
        XCTAssertTrue(reachability.isServerStopped(.machine(id)), "its false isn't \"back\"")
    }

    func testAPageWithoutAMachinePlaceMarksNothing() {
        let id = "3F2B8C1E-AAAA-4BBB-8CCC-0123456789AB"
        let places: [Place?] = [nil, .thisDevice]
        for place in places {
            let (page, reachability) = machinePage(place, id: id)
            page.update(stoppedState(true))
            XCTAssertFalse(reachability.isServerStopped(.machine(id)))
            reachability.watch([], on: nil)
        }
    }

    // MARK: The on-screen keyboard (ganymede#1241)

    private var editing: PageState {
        var state = connected
        state.path = "Io.ipynb"
        state.editingCell = true
        return state
    }

    private func keyboard(_ arg: String) -> String { PageCommand.script("on-screen-keyboard", arg: arg) }

    /// A page as the iPhone's is, whose scripts are collected.
    private func phonePage() -> (page: PageModel, sent: Sent) {
        let page = PageModel()
        let sent = Sent()
        page.followsOnScreenKeyboard = true
        page.scriptRunner = { sent.scripts.append($0) }
        return (page, sent)
    }

    func testAReadyPageIsToldWhetherTheKeyboardIsUpOnChangeOnly() {
        let (page, sent) = phonePage()
        page.update(connected)
        sent.scripts = []
        page.keyboardOverlapChanged(346)
        page.keyboardOverlapChanged(300)
        page.keyboardOverlapChanged(55)
        XCTAssertEqual(sent.scripts, [keyboard("on"), keyboard("off")])
    }

    func testAPageThatBecomesReadyIsToldTheKeyboardIsUp() {
        let (page, sent) = phonePage()
        page.keyboardOverlapChanged(346)
        XCTAssertTrue(page.pendingCommands.isEmpty)
        page.webView = sent.web
        page.update(connected)
        XCTAssertEqual(sent.scripts.filter { $0.contains("on-screen-keyboard") }, [keyboard("on")])
        // And again when it is loaded again.
        sent.scripts = []
        page.committed(nil)
        page.update(connected)
        XCTAssertEqual(sent.scripts.filter { $0.contains("on-screen-keyboard") }, [keyboard("on")])
    }

    func testAPageThatBecomesReadyIsToldOffBeforeAnyKeyboard() {
        let (page, sent) = phonePage()
        page.update(connected)
        XCTAssertEqual(sent.scripts.filter { $0.contains("on-screen-keyboard") }, [keyboard("off")])
        XCTAssertNil(page.onScreenKeyboard, "none seen")
        XCTAssertFalse(page.usedByPerson, "the app's own command")
        page.keyboardOverlapChanged(346)
        XCTAssertFalse(page.usedByPerson)
    }

    func testAPageThatDoesNotFollowTheKeyboardIsToldNothingWhenReady() {
        let (page, sent) = phonePage()
        page.followsOnScreenKeyboard = false
        page.update(connected)
        XCTAssertFalse(sent.scripts.contains { $0.contains("on-screen-keyboard") })
    }

    func testTheBarsGoWhileACellIsEditedUnderTheKeyboard() {
        let (page, _) = phonePage()
        page.update(editing)
        XCTAssertTrue(page.showsPhoneBars, "no keyboard yet")
        page.keyboardOverlapChanged(346)
        XCTAssertFalse(page.showsPhoneBars)
        var other = editing
        other.editingCell = false
        page.update(other)
        XCTAssertTrue(page.showsPhoneBars, "the keyboard is another field's")
        page.update(editing)
        page.keyboardOverlapChanged(0)
        XCTAssertTrue(page.showsPhoneBars)
    }

    func testAPageThatDoesNotFollowTheKeyboardIsUnaffected() {
        let (page, sent) = phonePage()
        page.followsOnScreenKeyboard = false
        page.update(editing)
        sent.scripts = []
        page.keyboardOverlapChanged(346)
        XCTAssertNil(page.onScreenKeyboard)
        XCTAssertTrue(page.showsPhoneBars)
        XCTAssertTrue(sent.scripts.isEmpty)
    }

    #if os(iOS)
    func testTheWebViewsFormBarGoesWithTheBars() {
        let (page, _) = phonePage()
        let web = PageWebView(frame: .zero, configuration: WKWebViewConfiguration())
        page.webView = web
        page.update(editing)
        XCTAssertFalse(web.hidesFormBar, "a hardware keyboard keeps its bar")
        page.keyboardOverlapChanged(346)
        XCTAssertTrue(web.hidesFormBar)
        XCTAssertNil(web.inputAccessoryView)
        // Editing ends with the keyboard still up: the form bar is back.
        var done = editing
        done.editingCell = false
        page.update(done)
        XCTAssertFalse(web.hidesFormBar)
        page.update(editing)
        XCTAssertTrue(web.hidesFormBar)
        // A web view assigned while the bar is hidden starts without it.
        let next = PageWebView(frame: .zero, configuration: WKWebViewConfiguration())
        page.webView = next
        XCTAssertTrue(next.hidesFormBar)
        // The keyboard going, as in a rotation, brings back the app's bars
        // only; the form bar waits for the editing to end.
        NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil)
        let deadline = Date().addingTimeInterval(60)
        while page.onScreenKeyboard != false, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        XCTAssertEqual(page.onScreenKeyboard, false)
        XCTAssertTrue(page.showsPhoneBars)
        XCTAssertTrue(next.hidesFormBar)
        page.keyboardOverlapChanged(346)
        XCTAssertTrue(next.hidesFormBar)
        page.keyboardOverlapChanged(0)
        page.update(done)
        XCTAssertFalse(next.hidesFormBar)
        withExtendedLifetime((web, next)) {}
    }

    /// WebKit's content view turns down actions it doesn't know, so an action
    /// sent to the first responder ends up at the web view. The form bar has
    /// to be reloaded on the view that has the keyboard (ganymede#1241).
    func testTheFormBarIsReloadedOnTheViewWithTheKeyboard() {
        final class Content: UIView {
            var reloads = 0
            override var canBecomeFirstResponder: Bool { true }
            override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool { false }
            override func reloadInputViews() {
                reloads += 1
                super.reloadInputViews()
            }
        }
        let window = UIWindow(frame: UIScreen.main.bounds)
        let web = PageWebView(frame: window.bounds, configuration: WKWebViewConfiguration())
        let content = Content()
        web.scrollView.addSubview(content)
        window.addSubview(web)
        window.isHidden = false
        XCTAssertNil(PageWebView.firstResponderView(in: web))
        XCTAssertTrue(content.becomeFirstResponder())
        XCTAssertTrue(PageWebView.firstResponderView(in: web) === content)
        let before = content.reloads
        web.hidesFormBar = true
        XCTAssertEqual(content.reloads, before + 1)
        content.resignFirstResponder()
        window.isHidden = true
    }

    /// Reloading the form bar posts keyboard notifications before it
    /// returns, some with the bar's frame alone. They must not turn the bar
    /// back, which would reload it again without end (ganymede#1241).
    func testFramesPostedWhileTheFormBarReloadsAreIgnored() {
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
        let (page, _) = phonePage()
        let window = UIWindow(frame: UIScreen.main.bounds)
        let web = PageWebView(frame: window.bounds, configuration: WKWebViewConfiguration())
        let content = Content()
        web.scrollView.addSubview(content)
        window.addSubview(web)
        window.isHidden = false
        page.webView = web
        page.update(editing)
        XCTAssertTrue(content.becomeFirstResponder())
        content.reloads = 0
        content.onReload = { page.keyboardOverlapChanged(68) }
        page.keyboardOverlapChanged(346)
        XCTAssertEqual(content.reloads, 1)
        XCTAssertTrue(web.hidesFormBar)
        XCTAssertEqual(page.onScreenKeyboard, true)
        content.onReload = nil
        content.resignFirstResponder()
        window.isHidden = true
    }

    /// A press goes to the page from a web view on screen, on the iPhone too
    /// (it never claims the keyboard), and not from a parked one or an
    /// unselected tab's (ganymede#1273).
    func testTheWebViewTakesPressesOnScreenAndNotParked() {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let web = PageWebView(frame: window.bounds, configuration: WKWebViewConfiguration())
        XCTAssertFalse(web.claimsKeyboard)
        XCTAssertFalse(web.takesPresses, "in no window")
        window.addSubview(web)
        window.isHidden = false
        XCTAssertTrue(web.takesPresses)
        web.claimsKeyboard = true
        XCTAssertTrue(web.takesPresses)
        web.claimsKeyboard = false
        // As `WebViewStore.parking` is.
        let parking = UIView(frame: window.bounds)
        parking.alpha = 0
        window.addSubview(parking)
        parking.addSubview(web)
        XCTAssertFalse(web.takesPresses, "parked")
        window.addSubview(web)
        XCTAssertTrue(web.takesPresses)
        web.isSelectedTab = false
        XCTAssertFalse(web.takesPresses, "an unselected tab's")
        window.isHidden = true
    }

    /// A cell that was being typed in is edited again when its iPad tab is
    /// back and the page takes the keyboard (#1568).
    func testACellBeingTypedInIsEditedAgainWhenItsTabIsBack() {
        let (page, sent) = phonePage()
        let window = UIWindow(frame: UIScreen.main.bounds)
        let web = PageWebView(frame: window.bounds, configuration: WKWebViewConfiguration())
        web.claimsKeyboard = true
        window.addSubview(web)
        window.isHidden = false
        page.webView = web
        page.update(editing)
        let refocus = ["command-mode", "edit-mode"].map { PageCommand.script($0) }
        func leaveAndReturn() {
            page.tabSelected = false
            XCTAssertNil(web.onClaim)
            page.tabSelected = true
        }

        XCTAssertTrue(web.becomeFirstResponder())
        leaveAndReturn()
        XCTAssertEqual(sent.scripts.filter(refocus.contains), [], "not before the page has the keyboard")
        web.onClaim?()
        web.onClaim = nil  // As the claim does.
        XCTAssertEqual(sent.scripts.filter(refocus.contains), refocus)

        // Another view has the keyboard when the tab is back, and gives it
        // up later: the cell isn't edited then.
        XCTAssertTrue(web.becomeFirstResponder())
        leaveAndReturn()
        XCTAssertNotNil(web.onClaim)
        web.removeFromSuperview()
        web.claimKeyboardIfFree()
        XCTAssertNil(web.onClaim)
        window.addSubview(web)

        // The sidebar's field had it when the tab was left.
        web.resignFirstResponder()
        leaveAndReturn()
        XCTAssertNil(web.onClaim)

        // Command mode stays command mode.
        XCTAssertTrue(web.becomeFirstResponder())
        var command = editing
        command.editingCell = false
        page.update(command)
        leaveAndReturn()
        XCTAssertNil(web.onClaim)
        window.isHidden = true
    }

    func testTheFormBarGoesWhileThePagesTextEditorIsTypedIn() {
        let (page, _) = phonePage()
        let web = PageWebView(frame: .zero, configuration: WKWebViewConfiguration())
        page.webView = web
        var typing = connected
        typing.editingText = true
        page.update(typing)
        XCTAssertFalse(web.hidesFormBar, "a hardware keyboard keeps its bar")
        page.keyboardOverlapChanged(346)
        XCTAssertTrue(web.hidesFormBar)
        XCTAssertTrue(page.showsPhoneBars, "the app's bars stay")
        // The keyboard going leaves it out.
        page.keyboardOverlapChanged(0)
        XCTAssertTrue(web.hidesFormBar)
        var done = typing
        done.editingText = false
        page.update(done)
        XCTAssertFalse(web.hidesFormBar)
        page.keyboardOverlapChanged(346)
        XCTAssertFalse(web.hidesFormBar, "the keyboard is another field's")
    }

    /// The notification's frame is the screen's; the web view's window says
    /// how much of itself that covers.
    func testTheKeyboardsNotificationIsMeasuredAgainstTheWebViewsWindow() {
        let (page, _) = phonePage()
        let window = UIWindow(frame: UIScreen.main.bounds)
        let web = PageWebView(frame: window.bounds, configuration: WKWebViewConfiguration())
        window.addSubview(web)
        page.webView = web
        let frame = CGRect(x: 0, y: window.frame.maxY - 346, width: window.frame.width, height: 346)
        NotificationCenter.default.post(
            name: UIResponder.keyboardWillShowNotification, object: nil,
            userInfo: [UIResponder.keyboardFrameEndUserInfoKey: frame])
        let deadline = Date().addingTimeInterval(60)
        while page.onScreenKeyboard == nil, Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        XCTAssertEqual(page.onScreenKeyboard, true)
        withExtendedLifetime(window) {}
    }
    #endif

    // MARK: Window activity (#1391)

    private func off() -> String { PageCommand.script("window-active", arg: "off") }
    private func on() -> String { PageCommand.script("window-active", arg: "on") }

    /// A ready page whose scripts are collected, in a window the test says is
    /// active or not (`active`); a test host has no key window to rely on.
    private func readyPage(active: Bool = true) -> (page: PageModel, sent: Sent) {
        let page = PageModel()
        let sent = Sent()
        page.scriptRunner = { sent.scripts.append($0) }
        page.windowActivityProbe = { sent.windowActive }
        sent.windowActive = active
        page.webView = sent.web  // `webView` is weak; `sent` keeps it
        page.update(connected)
        return (page, sent)
    }

    private final class Sent {
        var scripts: [String] = []
        var windowActive = true
        let web = WKWebView()
        var activity: [String] { scripts.filter { $0.contains("window-active") } }
    }

    /// Posts `name` and waits for the page's observer, which runs on the main queue.
    private func post(_ name: Notification.Name, until done: () -> Bool) {
        NotificationCenter.default.post(name: name, object: nil)
        let deadline = Date().addingTimeInterval(60)
        while !done(), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
    }

    #if os(macOS)
    private let resign = NSWindow.didResignKeyNotification
    private let becomeActive = NSWindow.didBecomeKeyNotification
    #else
    private let resign = UIScene.willDeactivateNotification
    private let becomeActive = UIScene.didActivateNotification
    #endif

    /// The page can't tell its window's activity from `document.hasFocus()`,
    /// which follows the first responder, so the app tells it when it connects.
    func testAPageIsToldItsWindowsActivityWhenItConnects() {
        XCTAssertEqual(readyPage(active: true).sent.activity, [on()])
        XCTAssertEqual(readyPage(active: false).sent.activity, [off()])
    }

    /// The sidebar's renames and trashes reach this device's and this Mac's
    /// own server's pages, whose paths are this Mac's files (#1226).
    func testAMovedFileIsToldToALocalPageAlone() {
        let at = Date(timeIntervalSince1970: 5)
        let renamed = PageCommand.script("file-moved", arg: PageState.fileMoved(from: "a", to: "b", at: at))
        let trashed = PageCommand.script("file-moved", arg: PageState.fileMoved(from: "a", to: nil, at: at))
        for place in [Place.thisDevice, .thisMac("this-mac")] {
            let page = PageModel()
            page.fileMoved(from: "a", to: "b", in: place, at: at)
            page.fileMoved(from: "a", to: nil, in: place, at: at)
            XCTAssertEqual(page.pendingCommands, [renamed, trashed])
        }
        let machine = PageModel()
        machine.fileMoved(from: "a", to: "b", in: .machine("mini"))
        XCTAssertEqual(machine.pendingCommands, [])
    }

    func testAPageNotYetReadyHasTheCommandQueued() {
        let page = PageModel()
        page.scriptRunner = { _ in XCTFail("nothing is sent before the page connects") }
        page.windowActivityProbe = { true }
        page.sendWindowActivity()
        XCTAssertEqual(page.pendingCount, 0, "not queued either: it is told when it connects")
    }

    func testAPageWithoutAWebViewIsToldNothing() {
        let page = PageModel()
        page.update(connected)
        XCTAssertFalse(page.pendingCommands.contains { $0.contains("window-active") })
    }

    func testAWindowThatLosesItsActivityTellsThePageOff() {
        let (page, sent) = readyPage(active: true)
        sent.windowActive = false
        post(resign) { sent.activity.count == 2 }
        XCTAssertEqual(sent.activity, [on(), off()])
        withExtendedLifetime(page) {}
    }

    #if os(iOS)
    /// `willDeactivate` arrives while the scene still says it is active.
    func testASceneThatIsLeavingTellsThePageOffWhileItStillReportsActive() {
        let (page, sent) = readyPage(active: true)
        post(resign) { sent.activity.count == 2 }
        XCTAssertEqual(sent.activity, [on(), off()])
        withExtendedLifetime(page) {}
    }
    #endif

    func testAWindowThatBecomesActiveTellsThePageOn() {
        let (page, sent) = readyPage(active: false)
        sent.windowActive = true
        post(becomeActive) { sent.activity.count == 2 }
        XCTAssertEqual(sent.activity, [off(), on()])
        withExtendedLifetime(page) {}
    }

    /// The tab hosts keep an unselected tab's web view in the window, hidden
    /// by opacity only, so selecting another tab tells the page it is not in view.
    func testSelectingAnotherTabTellsThePageOffAndSelectingItOnAgain() {
        let (page, sent) = readyPage(active: true)
        XCTAssertTrue(page.windowIsActive)
        page.tabSelected = false
        XCTAssertFalse(page.windowIsActive, "the window is active, the tab is not")
        XCTAssertEqual(sent.activity, [on(), off()])
        page.tabSelected = true
        XCTAssertEqual(sent.activity, [on(), off(), on()])
        page.tabSelected = true
        XCTAssertEqual(sent.activity.count, 3, "no change, nothing sent")
    }

    func testAnInactiveWindowKeepsASelectedTabOff() {
        let (page, sent) = readyPage(active: false)
        page.tabSelected = false
        page.tabSelected = true
        XCTAssertEqual(sent.activity.last, off())
    }

    #if os(iOS)
    /// The iPad's keyboard goes with the selected tab: the page's web view
    /// follows its tab's selection, also when it is made after the tab was
    /// left (while the server starts, say) (#1217, #1347).
    func testThePagesWebViewFollowsItsTabsSelection() {
        let page = PageModel()
        page.tabSelected = false
        let web = PageWebView(frame: .zero, configuration: WKWebViewConfiguration())
        page.webView = web
        XCTAssertFalse(web.isSelectedTab, "made after its tab was left, it starts unselected")
        page.tabSelected = true
        XCTAssertTrue(web.isSelectedTab)
        page.tabSelected = false
        XCTAssertFalse(web.isSelectedTab)
        page.webView = nil
        withExtendedLifetime(web) {}
    }
    #endif

    func testAPageStopsListeningWhenItIsGone() {
        let sent = Sent()
        weak var weakPage: PageModel?
        // A pool of its own: Foundation and WebKit can hand back the page
        // autoreleased (the weak page table, for one), which would keep it
        // alive until the test's own pool drains after it returns (#1442).
        autoreleasepool {
            let web = WKWebView()
            let page = PageModel()
            weakPage = page
            page.scriptRunner = { sent.scripts.append($0) }
            page.webView = web
            page.update(connected)
            sent.scripts = []
        }
        XCTAssertNil(weakPage, "the observers don't keep the page alive")
        NotificationCenter.default.post(name: resign, object: nil)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertTrue(sent.scripts.isEmpty)
    }

    func testANewWebViewReplacesTheObserversAndNilRemovesThem() {
        let (page, sent) = readyPage(active: true)
        let web = WKWebView()
        page.webView = web
        sent.scripts = []
        post(resign) { sent.activity.count == 1 }
        XCTAssertEqual(sent.activity.count, 1, "one observer set, not two")
        page.webView = nil
        sent.scripts = []
        NotificationCenter.default.post(name: resign, object: nil)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertTrue(sent.activity.isEmpty, "no web view, no observers")
        withExtendedLifetime(web) {}
    }

    /// The reference's Insert into a waking iPad tab waits for the tab's
    /// notebook to open, not only for the page to connect (#1211): a
    /// connected page that shows no notebook yet, or is still opening the
    /// one at its path, would refuse it. The answer is the page's.
    func testACommandForTheNotebookWaitsUntilANotebookOpens() async {
        let page = PageModel()
        var calls: [String] = []
        page.commandCall = { id, _ in calls.append(id); return true }

        let answer = Task { await page.commandWhenNotebookOpens("insert-snippet", arg: "{}") }
        await settle { page.awaitingNotebookCount == 1 }
        XCTAssertEqual(page.awaitingNotebookCount, 1)

        page.update(connected)
        XCTAssertTrue(page.ready)
        XCTAssertEqual(page.awaitingNotebookCount, 1, "connected, but no notebook yet")
        XCTAssertTrue(calls.isEmpty)

        var opening = connected
        opening.path = "Ganymede/alpha.ipynb"
        opening.notebookOpen = false
        page.update(opening)
        XCTAssertEqual(page.awaitingNotebookCount, 1, "the page has the path, but its notebook is still opening")
        XCTAssertTrue(calls.isEmpty)

        var open = opening
        open.notebookOpen = true
        page.update(open)
        let took = await answer.value
        XCTAssertTrue(took)
        XCTAssertEqual(calls, ["insert-snippet"])
        XCTAssertEqual(page.awaitingNotebookCount, 0)
    }

    /// A woken notebook that opens as the journal, or read-only (#839),
    /// takes no edits: the held command answers false then, and doesn't
    /// land when the notebook is switched to editable cells later (#1211).
    func testACommandForTheNotebookAnswersFalseWhenItOpensTakingNoEdits() async {
        for (label, takesNoEdits) in [
            ("journal", { (s: inout PageState) in s.journal = true }),
            ("read-only", { (s: inout PageState) in s.readOnly = true }),
        ] {
            let page = PageModel()
            var calls: [String] = []
            page.commandCall = { id, _ in calls.append(id); return true }
            let answer = Task { await page.commandWhenNotebookOpens("insert-snippet", arg: "{}") }
            await settle { page.awaitingNotebookCount == 1 }

            var opened = connected
            opened.path = "Ganymede/alpha.ipynb"
            opened.notebookOpen = true
            takesNoEdits(&opened)
            page.update(opened)
            let took = await answer.value
            XCTAssertFalse(took, label)
            XCTAssertEqual(page.awaitingNotebookCount, 0, label)

            var editable = connected
            editable.path = "Ganymede/alpha.ipynb"
            editable.notebookOpen = true
            page.update(editable)
            XCTAssertTrue(calls.isEmpty, "\(label), then editable: the insert doesn't land")
        }
    }

    func testACommandForTheNotebookRunsAtOnceWhenOneIsOpenAndReportsARefusal() async {
        let page = PageModel()
        var open = connected
        open.path = "Ganymede/alpha.ipynb"
        open.notebookOpen = true
        page.update(open)
        page.commandCall = { _, _ in false }
        let took = await page.commandWhenNotebookOpens("insert-snippet", arg: "{}")
        XCTAssertFalse(took, "the page's refusal comes back")
    }

    func testForgettingThePageAnswersFalseForCommandsWaitingForANotebook() async {
        let page = PageModel()
        page.commandCall = { _, _ in true }
        let answer = Task { await page.commandWhenNotebookOpens("insert-snippet", arg: "{}") }
        await settle { page.awaitingNotebookCount == 1 }
        page.forgetPage()
        let took = await answer.value
        XCTAssertFalse(took)
        XCTAssertEqual(page.awaitingNotebookCount, 0)
    }

    func testANotebookThatNeverOpensAnswersFalseAfterTheTimeout() async {
        let page = PageModel()
        page.commandCall = { _, _ in true }
        let took = await page.commandWhenNotebookOpens("insert-snippet", arg: "{}", timeout: .milliseconds(50))
        XCTAssertFalse(took)
        XCTAssertEqual(page.awaitingNotebookCount, 0)
    }

    // MARK: - A page that never answers (#1487)

    private var openNotebook: PageState {
        var state = connected
        state.path = "Ganymede/alpha.ipynb"
        state.notebookOpen = true
        return state
    }

    /// A suspended or stuck page answers nothing: the command is false once
    /// its limit and grace pass, and the page's answer arriving after that
    /// does nothing.
    func testACommandThePageNeverAnswersIsFalseAfterTheLimit() async {
        let page = PageModel()
        page.update(openNotebook)
        var held: CheckedContinuation<Bool, Never>?
        var returned = false
        page.commandCall = { _, _ in
            let value: Bool = await withCheckedContinuation { held = $0 }
            returned = true
            return value
        }
        let took = await page.commandWhenNotebookOpens(
            "insert-snippet", arg: "{}", answerWithin: .milliseconds(20), grace: .milliseconds(10))
        XCTAssertFalse(took)
        XCTAssertNotNil(held, "the page was sent the command")

        held?.resume(returning: true)
        await settle { returned }
        XCTAssertTrue(returned, "the late answer arrived, and resumed nothing twice")
    }

    func testACommandSentWhenTheNotebookOpensHasTheSameLimit() async {
        let page = PageModel()
        var held: CheckedContinuation<Bool, Never>?
        page.commandCall = { _, _ in await withCheckedContinuation { held = $0 } }
        let answer = Task {
            await page.commandWhenNotebookOpens(
                "insert-snippet", arg: "{}", answerWithin: .milliseconds(20), grace: .milliseconds(10))
        }
        await settle { page.awaitingNotebookCount == 1 }
        page.update(openNotebook)
        let took = await answer.value
        XCTAssertFalse(took)
        XCTAssertNotNil(held, "the page was sent the command")
        held?.resume(returning: true)
    }

    /// `timeout` is the wait for a notebook only: it doesn't cut off a command
    /// the page already has, which would report a refusal for a cell that may
    /// still be inserted.
    func testTheWaitForANotebookDoesNotCutOffACommandAlreadySent() async throws {
        let page = PageModel()
        var held: CheckedContinuation<Bool, Never>?
        page.commandCall = { _, _ in await withCheckedContinuation { held = $0 } }
        let answer = Task {
            await page.commandWhenNotebookOpens("insert-snippet", arg: "{}", timeout: .seconds(1))
        }
        await settle { page.awaitingNotebookCount == 1 }
        page.update(openNotebook)
        await settle { held != nil }
        try await Task.sleep(for: .milliseconds(1500)) // allow-sleep: outlasts the wait for a notebook
        held?.resume(returning: true)
        let took = await answer.value
        XCTAssertTrue(took)
    }

    /// The limit is `answerWithin` and `grace` together: an answer later than
    /// either one alone, but inside their sum, counts.
    func testAnAnswerAfterAnswerWithinButInsideTheGraceCounts() async {
        let took = await slowAnswer(answerWithin: .milliseconds(20), grace: .seconds(5))
        XCTAssertTrue(took)
    }

    func testAnAnswerAfterTheGraceButInsideAnswerWithinCounts() async {
        let took = await slowAnswer(answerWithin: .seconds(5), grace: .milliseconds(1))
        XCTAssertTrue(took)
    }

    /// A command on a page that answers true after about 100 ms.
    private func slowAnswer(answerWithin: Duration, grace: Duration) async -> Bool {
        let page = PageModel()
        page.update(openNotebook)
        page.commandCall = { _, _ in
            try? await Task.sleep(for: .milliseconds(100)) // allow-sleep: a page that takes a while to answer
            return true
        }
        return await page.commandWhenNotebookOpens(
            "insert-snippet", arg: "{}", answerWithin: answerWithin, grace: grace)
    }

    // MARK: - What is logged for a command (#1487)

    func testStepsOfACommandThePageTakes() async {
        let page = PageModel()
        page.update(openNotebook)
        var steps: [PageModel.CommandStep] = []
        page.onCommandStep = { steps.append($0) }
        page.commandCall = { _, _ in true }
        let took = await page.commandWhenNotebookOpens(
            "insert-snippet", arg: "{}", answerWithin: .milliseconds(200), grace: .milliseconds(10))
        XCTAssertTrue(took)
        try? await Task.sleep(for: .milliseconds(400)) // allow-sleep: outlasts the limit to show it logs nothing
        XCTAssertEqual(steps, [.sent(limit: .milliseconds(200)), .answered(true)])
    }

    func testStepsOfACommandWhoseNotebookNeverOpens() async {
        let page = PageModel()
        var steps: [PageModel.CommandStep] = []
        page.onCommandStep = { steps.append($0) }
        page.commandCall = { _, _ in true }
        let took = await page.commandWhenNotebookOpens("insert-snippet", arg: "{}", timeout: .milliseconds(50))
        XCTAssertFalse(took)
        XCTAssertEqual(steps, [.waiting, .neverOpened])
    }

    func testStepsOfACommandWhoseNotebookOpensAsTheJournal() async {
        let page = PageModel()
        var steps: [PageModel.CommandStep] = []
        page.onCommandStep = { steps.append($0) }
        page.commandCall = { _, _ in true }
        let answer = Task { await page.commandWhenNotebookOpens("insert-snippet", arg: "{}") }
        await settle { page.awaitingNotebookCount == 1 }
        var journal = openNotebook
        journal.journal = true
        page.update(journal)
        let took = await answer.value
        XCTAssertFalse(took)
        XCTAssertEqual(steps, [.waiting, .dropped])
    }

    func testStepsOfACommandWhosePageIsForgotten() async {
        let page = PageModel()
        var steps: [PageModel.CommandStep] = []
        page.onCommandStep = { steps.append($0) }
        page.commandCall = { _, _ in true }
        let answer = Task { await page.commandWhenNotebookOpens("insert-snippet", arg: "{}") }
        await settle { page.awaitingNotebookCount == 1 }
        page.forgetPage()
        let took = await answer.value
        XCTAssertFalse(took)
        XCTAssertEqual(steps, [.waiting, .dropped])
    }

    func testStepsOfACommandThePageNeverAnswers() async {
        let page = PageModel()
        var steps: [PageModel.CommandStep] = []
        page.onCommandStep = { steps.append($0) }
        var held: CheckedContinuation<Bool, Never>?
        page.commandCall = { _, _ in await withCheckedContinuation { held = $0 } }
        let answer = Task {
            await page.commandWhenNotebookOpens(
                "insert-snippet", arg: "{}", answerWithin: .milliseconds(20), grace: .milliseconds(10))
        }
        await settle { page.awaitingNotebookCount == 1 }
        page.update(openNotebook)
        let took = await answer.value
        XCTAssertFalse(took)
        let sent = PageModel.CommandStep.sent(limit: .milliseconds(20))
        XCTAssertEqual(steps, [.waiting, sent, .noAnswer])

        held?.resume(returning: true)
        await settle { steps.count == 4 }
        XCTAssertEqual(steps, [.waiting, sent, .noAnswer, .answeredLate(true)])
    }

    /// Longer than the page's own wait for the room (`EDITABLE_WAIT_MS`, 10 s),
    /// and short enough that the person still learns it failed.
    func testTheAnswerLimitOutlastsThePagesWaitForTheRoom() {
        XCTAssertGreaterThan(PageModel.answerLimit, .seconds(10))
        XCTAssertLessThanOrEqual(PageModel.answerLimit, .seconds(20))
    }

    func testACommandForTheNotebookGetsTheAnswerLimit() async {
        let page = PageModel()
        page.update(openNotebook)
        var steps: [PageModel.CommandStep] = []
        page.onCommandStep = { steps.append($0) }
        page.commandCall = { _, _ in true }
        let took = await page.commandWhenNotebookOpens("insert-snippet", arg: "{}")
        XCTAssertTrue(took)
        XCTAssertEqual(steps, [.sent(limit: PageModel.answerLimit), .answered(true)])
    }

    func testTheLoggedLineOfEachCommandStep() {
        let steps: [PageModel.CommandStep] = [
            .waiting, .sent(limit: nil), .notReady, .neverOpened, .dropped, .noAnswer,
            .answered(true), .answeredLate(false),
        ]
        XCTAssertEqual(steps.map { $0.line("insert-snippet") }, [
            "insert-snippet: waiting for a notebook to open",
            "insert-snippet: sent to the page",
            "insert-snippet: not sent, the page isn't ready",
            "insert-snippet: no notebook opened in time",
            "insert-snippet: dropped, the notebook takes no edits or the page was forgotten",
            "insert-snippet: page gave no answer in time",
            "insert-snippet: page answered true",
            "insert-snippet: page answered false after the limit",
        ])
    }

    func testTheCommandsDeadlineIsTheLimitAfterItIsSent() {
        let sent = Date(timeIntervalSince1970: 1_000)
        XCTAssertEqual(PageModel.commandDeadline(sent: sent, answerWithin: .seconds(15)), 1_015_000)
        XCTAssertEqual(PageModel.commandDeadline(sent: sent, answerWithin: .milliseconds(250)), 1_000_250)
    }

    #if os(macOS)
    /// Through a real web view: the page is handed the deadline as `command`'s
    /// third argument, on `Date.now()`'s clock, and a page whose promise never
    /// settles is false after the limit.
    func testTheWebViewsPageIsHandedTheDeadlineAndAStuckOneTimesOut() async throws {
        let web = WKWebView(frame: .zero)
        web.loadHTMLString(
            "<script>window.ganymede = { command: async (id, arg, before) => {"
                + " window.got = before - Date.now(); return true } }</script>",
            baseURL: nil
        )
        var loaded = false
        let deadline = Date().addingTimeInterval(60)
        while !loaded, Date() < deadline {
            let type = try? await web.evaluateJavaScript("typeof window.ganymede") as? String
            loaded = type == "object"
            if !loaded { try await Task.sleep(for: .milliseconds(10)) } // allow-sleep: polls for the page load
        }
        XCTAssertTrue(loaded)
        let page = PageModel()
        page.webView = web
        page.update(connected)

        let took = await page.command("insert-snippet", arg: "{}", answerWithin: .seconds(60))
        XCTAssertTrue(took)
        let left = try await web.evaluateJavaScript("window.got") as? Double
        XCTAssertGreaterThan(left ?? 0, 30_000)
        XCTAssertLessThanOrEqual(left ?? .infinity, 60_000)

        _ = try await web.evaluateJavaScript("window.ganymede.command = () => new Promise(() => {}); 'stuck'")
        let stuck = await page.command(
            "insert-snippet", arg: "{}", answerWithin: .milliseconds(20), grace: .milliseconds(10))
        XCTAssertFalse(stuck)
    }
    #endif

    /// Lets queued main-actor work run until `condition` holds (or 60 s pass).
    private func settle(_ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(60)
        while !condition(), Date() < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    func testAResetForTheStartThePageHasWaitsOnlyForItsNextState() {
        let page = PageModel()
        page.update(connected)
        page.reset(forStart: 0)
        XCTAssertFalse(page.ready)
        page.update(connected)
        XCTAssertTrue(page.ready)
    }

    func testTheOldPageStateCountsForNothingUntilTheNewStartsPageCommits() {
        let page = PageModel()
        let first = NSObject()
        page.loadStarted(first, start: 1)
        page.committed(first)
        page.update(connected)
        XCTAssertTrue(page.ready)
        page.reset(forStart: 2)
        XCTAssertFalse(page.ready)
        // The parked old page posts again before the new page commits.
        page.update(connected)
        XCTAssertFalse(page.ready, "the old page's state makes nothing ready")
        let second = NSObject()
        page.loadStarted(second, start: 2)
        page.committed(second)
        XCTAssertFalse(page.ready, "a commit alone isn't ready")
        page.update(connected)
        XCTAssertTrue(page.ready, "the new start's page is")
    }

    func testForgettingThePageDropsItsStateAndWaitsForTheNewPagesCommit() {
        let page = PageModel()
        let first = NSObject()
        page.loadStarted(first, start: 1)
        page.committed(first)
        var shown = connected
        shown.path = "old/Io.ipynb"
        page.update(shown)
        XCTAssertTrue(page.ready)
        XCTAssertEqual(page.state.path, "old/Io.ipynb")
        // The scene switches place: the old place's notebook is gone, and
        // the old page, still posting, makes nothing ready.
        page.forgetPage()
        XCTAssertNil(page.state.path)
        XCTAssertFalse(page.ready)
        page.update(shown)
        XCTAssertFalse(page.ready, "the old place's page makes nothing ready")
        let second = NSObject()
        page.loadStarted(second, start: 1)
        page.committed(second)
        page.update(connected)
        XCTAssertTrue(page.ready, "the new place's page, once it commits and reports")
    }

    func testForgettingThePageDropsTheLoadThatWasUnderWay() {
        let page = PageModel()
        let old = NSObject()
        page.loadStarted(old, start: 1)
        page.forgetPage()
        page.committed(old)
        page.update(connected)
        XCTAssertFalse(page.ready, "the old place's load committing late is not the new page")
    }

    func testForgettingThePageDropsCommandsWaitingForTheOldPage() {
        let page = PageModel()
        page.run("open", arg: "old/Io.ipynb")
        XCTAssertEqual(page.pendingCount, 1)
        page.forgetPage()
        XCTAssertEqual(page.pendingCount, 0)
        let new = NSObject()
        page.loadStarted(new, start: 0)
        page.committed(new)
        page.update(connected)
        XCTAssertTrue(page.ready)
        XCTAssertEqual(page.pendingCount, 0, "the old command was not kept for the new page")
    }

    func testAStatePostedAfterForgettingThePageIsIgnoredUntilTheNewPageCommits() {
        let page = PageModel()
        page.forgetPage()
        var stale = connected
        stale.path = "old/Io.ipynb"
        page.update(stale)
        XCTAssertNil(page.state.path, "the dropped page can't write the shared model")
        XCTAssertFalse(page.ready)
        let new = NSObject()
        page.loadStarted(new, start: 0)
        page.committed(new)
        page.update(connected)
        XCTAssertTrue(page.ready)
    }

    func testALoadForTheOldServerThatCommitsLateDoesNotCount() {
        let page = PageModel()
        // The old server's page is still loading when the restart begins.
        let old = NSObject()
        page.loadStarted(old, start: 1)
        page.reset(forStart: 2)
        page.committed(old)
        page.update(connected)
        XCTAssertFalse(page.ready, "the old load's page is not the new server's")
        page.committed(nil)
        page.committed(NSObject())
        page.update(connected)
        XCTAssertFalse(page.ready, "nor a navigation the app didn't start")
        let new = NSObject()
        page.loadStarted(new, start: 2)
        page.committed(new)
        page.update(connected)
        XCTAssertTrue(page.ready)
    }

    func testTheRestartMayBeSeenAfterItsPageLoads() {
        let page = PageModel()
        // A quick start: the page loads for start 2 before the view hears
        // of start 2, and hears of it twice.
        let load = NSObject()
        page.loadStarted(load, start: 2)
        page.committed(load)
        page.reset(forStart: 2)
        page.reset(forStart: 2)
        page.update(connected)
        XCTAssertTrue(page.ready, "a later reset for the same start doesn't wait again")
    }

    func testAnOlderStartHeardLateDoesNotLowerTheBar() {
        let page = PageModel()
        let load = NSObject()
        page.loadStarted(load, start: 2)
        page.committed(load)
        page.reset(forStart: 3)
        page.reset(forStart: 2)
        page.update(connected)
        XCTAssertFalse(page.ready, "still waiting for start 3's page")
    }

    func testAnotherNavigationCommittingWhileTheAppLoadsDoesNotTakeItsStart() {
        let page = PageModel()
        page.reset(forStart: 2)
        let load = NSObject()
        page.loadStarted(load, start: 2)
        // The old page reloads itself and commits before the app's load.
        page.committed(NSObject())
        page.update(connected)
        XCTAssertFalse(page.ready, "the other page isn't start 2's")
        page.committed(load)
        page.update(connected)
        XCTAssertTrue(page.ready)
    }

    func testACommitMakesAReadyPageWaitForItsState() {
        let page = PageModel()
        page.update(connected)
        // A reload, with no server change.
        page.committed(NSObject())
        XCTAssertFalse(page.ready, "commands wait for the reloaded page's state")
        page.update(connected)
        XCTAssertTrue(page.ready, "a reload keeps the page's start")
    }

    func testOnlyTheAppsOwnLoadFailingIsLoadedAgain() {
        let page = PageModel()
        let load = NSObject()
        page.loadStarted(load, start: 1)
        XCTAssertFalse(page.loadFailed(NSObject()), "another navigation")
        XCTAssertFalse(page.loadFailed(nil))
        XCTAssertTrue(page.loadFailed(load))
        XCTAssertFalse(page.loadFailed(load), "once")
        // A failed load's late commit doesn't count either.
        page.reset(forStart: 1)
        page.committed(load)
        page.update(connected)
        XCTAssertFalse(page.ready)
    }

    func testARestartLoadsThePageAgainEvenOnTheSameURL() {
        var loads = PageLoads()
        let url = URL(string: "http://127.0.0.1:8888/")!
        XCTAssertTrue(loads.shouldLoad(url, start: 1))
        XCTAssertFalse(loads.shouldLoad(url, start: 1), "already loaded")
        XCTAssertTrue(loads.shouldLoad(url, start: 2), "a new start, same port")
        XCTAssertTrue(loads.shouldLoad(URL(string: "http://127.0.0.1:9999/")!, start: 2), "a new URL")
        loads.forget()
        XCTAssertTrue(loads.shouldLoad(url, start: 2), "forgotten: loads again")
    }

    func testAFailedLoadIsStartedAgainOnce() {
        var loads = PageLoads()
        XCTAssertNil(loads.retry(), "nothing loaded")
        let url = URL(string: "http://127.0.0.1:8888/")!
        _ = loads.shouldLoad(url, start: 3)
        let again = loads.retry()
        XCTAssertEqual(again?.url, url)
        XCTAssertEqual(again?.start, 3)
        XCTAssertNil(loads.retry(), "a server that doesn't answer isn't asked forever")
        _ = loads.shouldLoad(url, start: 4)
        XCTAssertNotNil(loads.retry(), "each new load may be retried once")
        XCTAssertNotNil(loads.retry(cancelled: true), "a load another navigation cancelled, always")
        XCTAssertNotNil(loads.retry(cancelled: true))
        XCTAssertNil(loads.retry(), "the once for other failures is still spent")
    }

    func testAWindowWithNoPageStillLoads() {
        // A machine's window has no PageModel (#720).
        var loaded = 0
        PageModel.startLoad({ loaded += 1; return NSObject() }, on: nil, start: 1)
        XCTAssertEqual(loaded, 1)
    }

    func testAWindowWithAPageLoadsOnceAndTellsThePage() {
        let page = PageModel()
        page.reset(forStart: 2)
        let token = NSObject()
        var loaded = 0
        PageModel.startLoad({ loaded += 1; return token }, on: page, start: 2)
        XCTAssertEqual(loaded, 1)
        page.committed(token)
        page.update(connected)
        XCTAssertTrue(page.ready, "the page's start is the load's")
    }

    func testWatchingMemoryCountsWatchersAndResendsOnReload() {
        let page = PageModel()
        XCTAssertEqual(page.memoryWatchers, 0)
        page.watchMemory(true)
        XCTAssertEqual(page.memoryWatchers, 1)
        XCTAssertEqual(page.pendingCount, 1)
        page.watchMemory(true)
        XCTAssertEqual(page.memoryWatchers, 2)
        XCTAssertEqual(page.pendingCount, 1, "already watching")
        page.watchMemory(false)
        XCTAssertEqual(page.memoryWatchers, 1)
        XCTAssertEqual(page.pendingCount, 1, "still watched by another view")
        // Pending watch-memory isn't duplicated before it flushes, and a new
        // page after forgetPage (or a flushed reload) receives it once ready.
        page.committed(NSObject())
        page.update(connected)
        XCTAssertEqual(page.pendingCount, 1, "watch-memory on already pending")
        page.forgetPage()
        XCTAssertEqual(page.memoryWatchers, 1, "watchers survive page change")
        XCTAssertEqual(page.pendingCount, 0)
        let next = NSObject()
        page.loadStarted(next, start: 0)
        page.committed(next)
        page.update(connected)
        XCTAssertEqual(page.pendingCount, 1, "new page told watch-memory on")
        page.watchMemory(false)
        XCTAssertEqual(page.memoryWatchers, 0)
        XCTAssertEqual(page.pendingCount, 2)
        page.forgetPage()
        let finalLoad = NSObject()
        page.loadStarted(finalLoad, start: 0)
        page.committed(finalLoad)
        page.update(connected)
        XCTAssertEqual(page.pendingCount, 0, "no watch-memory once nobody watches")
    }

    func testTerminationClearsReadinessAndUnreachableDirtyPageFailsSave() async {
        let page = PageModel()
        var dirtyState = connected
        dirtyState.dirty = true
        dirtyState.path = "work/Orbits.ipynb"
        page.update(dirtyState)
        XCTAssertTrue(page.ready)
        XCTAssertEqual(page.notebookDisplayName, "Orbits.ipynb")

        page.webContentProcessDidTerminate()
        XCTAssertFalse(page.ready)

        let outcome = await page.save()
        XCTAssertEqual(outcome, .failed)

        var cleanState = connected
        cleanState.dirty = false
        page.forgetPage()
        page.update(cleanState)
        let cleanOutcome = await page.save()
        XCTAssertEqual(cleanOutcome, .saved)
    }
}
