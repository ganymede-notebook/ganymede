#if os(macOS)
import AppKit
import XCTest

/// The lifecycle of this Mac's checks (#883), with the world they ask
/// faked: one check out at a time, the check asked for while one is out,
/// the check that began before the trust was dropped, and the watches that
/// end a remote's trust with the process that earned it.
final class ThisMacChecksTests: XCTestCase {
    private let pid: Int32 = 4242

    private func server(
        port: Int = 8888, token: String = "a-token", root: String = "/Users/me/work", pid: Int32? = nil
    ) -> ThisMacServer {
        ThisMacServer(
            pid: pid ?? self.pid, url: URL(string: "http://127.0.0.1:\(port)/")!, token: token,
            root: URL(fileURLWithPath: root, isDirectory: true), version: "0.17.0")
    }

    private func remote(port: Int = 8888) -> Remote {
        Remote(name: "here", serverURL: "http://127.0.0.1:\(port)")
    }

    /// The checks, matched against `remotes` as the app matches them: each
    /// remote with the server it names, on its address and with its token.
    @MainActor
    private func checks(_ world: FakeWorld, remotes: [Remote], token: String = "a-token") -> ThisMacChecks {
        let checks = ThisMacChecks(world: world)
        checks.remotes = { remotes }
        checks.token = { _ in token }
        return checks
    }

    /// What a check asks, answered by the test: the servers it finds, the
    /// info files' dates, and whether a check is held before it answers so
    /// a test can ask for another.
    @MainActor
    private final class FakeWorld: ThisMacCheckWorld {
        /// What a check finds, read when it answers. When `scanResult` is set
        /// it is returned directly; otherwise `now` is wrapped as verified
        /// servers.
        var now: [ThisMacServer] = []
        /// Verified bundled helpers with a version mismatch (#912).
        var mismatched: [ThisMacServer] = []
        /// Whether the background server LaunchAgent is enabled (#912).
        var isBackgroundServerEnabled = false
        /// The background server's stale process, as launchd names it (#1424),
        /// and how many times a check asked.
        var stale: StaleBackgroundServerCheck = .notStale(jobPID: nil)
        var staleAsked = 0
        /// What a check that wants the kernel providers is answered instead
        /// of `stale`, as for a server with no provider socket
        /// (ganymede#1302), and what each check asked.
        var providersOff: StaleBackgroundServerCheck?
        var staleWants: [Bool] = []
        /// The MCP settings' write each check asked about, and what one that
        /// asks about a server older than it is answered (ganymede#1343).
        var settingsAsked: [Date?] = []
        var settingsOld: StaleBackgroundServerCheck?
        var canCheckBackgroundServer = true
        var staleHeld = false
        var staleGates: [CheckedContinuation<Void, Never>] = []
        /// What each look at the server's process answers while a restart in
        /// place is waited for: `starts` in turn, then `start`.
        var starts: [BackgroundServerStart] = []
        var start: BackgroundServerStart = .running(started: "s2")
        var startAsks = 0
        /// Explicit scan result override for failure-notice tests (#887).
        var scanResult: ThisMacScanResult?
        /// The runtime directory's `jpserver-*.json` files and their dates.
        var dates: [String: Date] = [:]
        /// How many checks asked for the servers, how many a window asked
        /// for here and now, and how many process watches were cancelled.
        var asked = 0
        var askedNow = 0
        var cancelled = 0
        /// Whether a check waits before it answers, and the gates the held
        /// checks wait on.
        var held = false
        var gates: [CheckedContinuation<Void, Never>] = []
        /// Each verified pid's exit, as the app would be told of it.
        var exits: [(pid: Int32, exit: @MainActor () -> Void)] = []
        /// The runtime directory's watch, if one was taken.
        var directoryChange: (@MainActor () -> Void)?
        var directoryWatches = 0
        var debounce: Duration = .zero

        func scan() async -> ThisMacScanResult {
            asked += 1
            if held { await withCheckedContinuation { gates.append($0) } }
            return scanResult ?? ThisMacScanResult(verified: now, mismatched: mismatched)
        }

        func scanNow() -> ThisMacScanResult {
            askedNow += 1
            return scanResult ?? ThisMacScanResult(verified: now, mismatched: mismatched)
        }

        func staleBackgroundServer(
            wantsKernelProviders: Bool, settingsWritten: Date?
        ) async -> StaleBackgroundServerCheck {
            staleAsked += 1
            staleWants.append(wantsKernelProviders)
            settingsAsked.append(settingsWritten)
            if staleHeld { await withCheckedContinuation { staleGates.append($0) } }
            if settingsWritten != nil, let settingsOld { return settingsOld }
            if wantsKernelProviders, let providersOff { return providersOff }
            return stale
        }

        func serverStart(pid: Int32) -> BackgroundServerStart {
            startAsks += 1
            return starts.isEmpty ? start : starts.removeFirst()
        }

        func watch(pid: Int32, exit: @escaping @MainActor @Sendable () -> Void) -> any ThisMacWatch {
            exits.append((pid, { exit() }))
            return Watch { [weak self] in self?.cancelled += 1 }
        }

        func watchRuntimeDirectory(
            _ change: @escaping @MainActor @Sendable () -> Void
        ) -> (any ThisMacWatch)? {
            directoryWatches += 1
            directoryChange = { change() }
            return Watch { [weak self] in self?.cancelled += 1 }
        }

        func infoFileDates() -> [String: Date] { dates }

        /// Lets every held check answer.
        func release() {
            held = false
            let waiting = gates
            gates = []
            for gate in waiting { gate.resume() }
        }

        /// Tells the app a write was made in the runtime directory.
        func changed() { directoryChange?() }

        /// Ends the verified server's process.
        func exit(_ pid: Int32) {
            for watch in exits where watch.pid == pid { watch.exit() }
        }
    }

    /// A watch the fake world hands out, which counts its cancellation.
    @MainActor
    private final class Watch: ThisMacWatch {
        private let onCancel: @MainActor () -> Void

        init(_ onCancel: @escaping @MainActor () -> Void) { self.onCancel = onCancel }

        func cancel() { onCancel() }
    }

    /// Polls `check` until it is true: a check runs in a task of its own.
    @MainActor
    private func eventually(_ what: String, _ check: () -> Bool) async {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            if check() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("timed out waiting for \(what)")
    }

    // MARK: one check at a time

    /// One check is out at a time, and one asked for while it is out runs
    /// once more when it ends — not once for each asking (#883).
    @MainActor
    func testOneCheckIsOutAtATimeAndTheCheckAskedForDuringItRunsAfter() async throws {
        let world = FakeWorld()
        world.now = [server()]
        let here = remote()
        let checks = checks(world, remotes: [here])
        world.held = true
        checks.refresh()
        try await eventually("the check to reach the world") { world.gates.count == 1 }
        // Asked for again and again while it is out: one more runs, once.
        checks.refresh()
        checks.refresh()
        checks.refresh()
        XCTAssertEqual(world.asked, 1)
        XCTAssertTrue(checks.servers.isEmpty)
        world.release()
        await checks.waitForChecks()
        XCTAssertEqual(world.asked, 2)
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
        XCTAssertEqual(world.askedNow, 0)
    }

    /// A check that began before the trust was dropped names mounts that are
    /// gone: its answer applies nothing (#883).
    @MainActor
    func testACheckThatBeganBeforeTheTrustWasDroppedAppliesNothing() async throws {
        let world = FakeWorld()
        world.now = [server()]
        let here = remote()
        let checks = checks(world, remotes: [here])
        world.held = true
        checks.refresh()
        try await eventually("the check to reach the world") { world.gates.count == 1 }
        // The app's server stopped while that check was out.
        checks.stopTrust()
        world.release()
        await checks.waitForChecks()
        XCTAssertTrue(checks.servers.isEmpty)
        // And the next check, after the drop, does apply.
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
    }

    // MARK: the trust

    /// The trust goes with the server it was verified for: nothing mounted,
    /// nothing of this Mac's own (#883). `AppModel.stopServer`,
    /// `stopForQuit`, a restart's `start()` and `syncMachines`' no-server
    /// path all call this.
    @MainActor
    func testTheTrustGoesWithTheServerItWasVerifiedFor() async {
        let world = FakeWorld()
        world.now = [server()]
        let here = remote()
        let checks = checks(world, remotes: [here])
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
        XCTAssertEqual(world.exits.map(\.pid), [pid])
        let generation = checks.generation
        checks.stopTrust()
        XCTAssertTrue(checks.servers.isEmpty)
        // Its process and the runtime directory aren't watched any more, and
        // what a check that is out finds belongs to the server that stopped.
        XCTAssertEqual(world.cancelled, 2)
        XCTAssertGreaterThan(checks.generation, generation)
        // Trust comes again from a check, not from the watches that ended.
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
    }

    /// The verified server's process ended: its remote is a machine again at
    /// once, and the runtime directory is read again for a server that took
    /// its place (#883).
    @MainActor
    func testAProcessExitEndsItsRemotesTrustAndAsksAgain() async {
        let world = FakeWorld()
        world.now = [server()]
        let here = remote()
        let checks = checks(world, remotes: [here])
        checks.refresh()
        await checks.waitForChecks()
        let asked = world.asked
        // The server is gone, and then its process ends.
        world.now = []
        world.exit(pid)
        XCTAssertTrue(checks.servers.isEmpty)
        await eventually("the next check") { world.asked > asked }
        await checks.waitForChecks()
        XCTAssertTrue(checks.servers.isEmpty)
        // An exit reported for a pid the server no longer has ends nothing:
        // a server that took its place keeps its trust.
        world.now = [server(pid: 5252)]
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
        checks.processExited(id: here.id.uuidString, pid: pid)
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
    }

    /// Editing a trusted remote — another address or token, which is another
    /// server the app would send its token to — drops its trust before its
    /// mount is made again (#883).
    @MainActor
    func testForgettingOneRemoteLeavesTheOthersTrusted() async {
        let world = FakeWorld()
        let here = remote()
        let mini = remote(port: 9999)
        world.now = [server(), server(port: 9999, token: "b-token", pid: 4343)]
        let checks = ThisMacChecks(world: world)
        checks.remotes = { [here, mini] }
        checks.token = { $0 == here.id ? "a-token" : "b-token" }
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString, mini.id.uuidString])
        // The remote saved again with another token: its server isn't the
        // one that was verified.
        checks.forget(here.id.uuidString)
        XCTAssertEqual(checks.servers.ids, [mini.id.uuidString])
        XCTAssertNil(checks.servers.root(for: .thisMac(here.id.uuidString)))
        // The edit is applied by the next check, which drops it for good.
        world.now = [server(), server(port: 9999, token: "b-token", pid: 4343)]
        checks.token = { $0 == here.id ? "another" : "b-token" }
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.ids, [mini.id.uuidString])
    }

    // MARK: a window's check

    /// A check made here and now, before a window's first load, applies at
    /// once and drops the check that is out: that one names mounts from
    /// before the window asked (#883).
    @MainActor
    func testACheckMadeHereAndNowAppliesAtOnceAndDropsTheOneThatIsOut() async throws {
        let world = FakeWorld()
        let here = remote()
        let checks = checks(world, remotes: [here])
        world.held = true
        checks.refresh()
        try await eventually("the check to reach the world") { world.gates.count == 1 }
        world.now = [server()]
        checks.checkNow()
        XCTAssertEqual(world.askedNow, 1)
        // What it found applies before the page is loaded, without waiting
        // for the check that is out.
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
        // The mounts changed while that check was out: its answer is older
        // than the one that was applied, and applies nothing.
        world.now = []
        world.release()
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
    }

    /// A check asked for while the dropped one was out still runs once it
    /// ends (#883): the window's check drops what the old one found, not
    /// the asking that came after it.
    @MainActor
    func testTheCheckAskedForWhileADroppedOneWasOutStillRuns() async throws {
        let world = FakeWorld()
        let here = remote()
        let checks = checks(world, remotes: [here])
        world.held = true
        checks.refresh()
        try await eventually("the check to reach the world") { world.gates.count == 1 }
        // Asked for again while that one is out, then a window's check.
        checks.refresh()
        world.now = [server()]
        checks.checkNow()
        world.release()
        await checks.waitForChecks()
        XCTAssertEqual(world.asked, 2)
        XCTAssertEqual(checks.servers.ids, [here.id.uuidString])
    }

    // MARK: Open Recent

    /// A this-Mac window's Open Recent lists the notebooks under its
    /// server's root, by their paths there, and opens one in a new tab
    /// through the mount as a machine's target (#883). This device's lists
    /// them all, by their own paths.
    func testAThisMacWindowsRecentsAreTheOnesUnderItsRoot() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let root = dir.appendingPathComponent("work", isDirectory: true)
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent("notes"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let inside = root.appendingPathComponent("notes/Io.ipynb")
        let outside = dir.appendingPathComponent("elsewhere.ipynb")
        let entries = RecentEntry.entries([inside, outside, root], root: root)
        XCTAssertEqual(entries.map(\.path), ["notes/Io.ipynb"])
        XCTAssertEqual(entries.map(\.url), [inside])
        let id = remote().id.uuidString
        XCTAssertEqual(
            entries.first?.tabTarget(in: .thisMac(id)),
            WindowTarget.machine(id, path: "notes/Io.ipynb", isFolder: false))
        // This device's window: every recent, by its own path, and a new tab
        // is this device's file.
        let all = RecentEntry.entries([inside, outside], root: nil)
        XCTAssertEqual(all.map(\.url), [inside, outside])
        XCTAssertEqual(all.first?.tabTarget(in: .thisDevice), WindowTarget(opening: inside))
    }

    // MARK: the runtime directory

    /// A write in the runtime directory sends a check when the
    /// `jpserver-*.json` files or their dates changed, and no check for a
    /// kernel's own `kernel-*.json` write, which is no info file (#883).
    @MainActor
    func testOnlyTheServerInfoFilesSendACheck() async {
        let world = FakeWorld()
        let start = Date(timeIntervalSince1970: 1_000)
        world.dates = ["jpserver-4242.json": start]
        world.now = [server()]
        let here = remote()
        let checks = checks(world, remotes: [here])
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(world.directoryWatches, 1)
        let asked = world.asked
        // A kernel's write: the info files are as they were.
        world.changed()
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(world.asked, asked)
        // A server's info file changed.
        world.dates = ["jpserver-4242.json": start.addingTimeInterval(60)]
        world.changed()
        await eventually("the check the changed info file sends") { world.asked > asked }
        await checks.waitForChecks()
        // Another info file: a server started.
        let afterChange = world.asked
        world.dates["jpserver-4343.json"] = start
        world.changed()
        await eventually("the check the new info file sends") { world.asked > afterChange }
        await checks.waitForChecks()
    }

    /// A few writes come with one action: the system waits for them rather
    /// than checking for each.
    @MainActor
    func testTheRuntimeDirectorysWritesAreDebounced() {
        XCTAssertEqual(SystemThisMacCheckWorld().debounce, .milliseconds(500))
    }

    // MARK: trust failure notice lifecycle (#887)

    /// A failing loopback remote carries a notice naming the failed check,
    /// clears once the server verifies and upgrades to This Mac, reappears if
    /// the server later downgrades, and is cleared by `forget` and `stopTrust`.
    /// A non-loopback remote never gets a notice.
    @MainActor
    func testNoticeAppearsOnFailureClearsOnUpgradeAndNeverShowsForOtherComputers() async {
        let world = FakeWorld()
        let here = remote()
        let mini = Remote(name: "mini", serverURL: "http://mac-mini:8888")
        let hereID = here.id.uuidString
        let miniID = mini.id.uuidString

        world.scanResult = ThisMacScanResult(entries: [
            ThisMacScanEntry(
                url: URL(string: "http://127.0.0.1:8888/")!, hostname: "127.0.0.1",
                port: 8888, token: "a-token", isRunning: true,
                failure: .versionMismatch(server: "0.16.0", app: "0.17.0")),
        ])
        let checks = checks(world, remotes: [here, mini])
        checks.refresh()
        await checks.waitForChecks()

        XCTAssertEqual(
            checks.servers.failure(for: .machine(hereID)),
            .versionMismatch(server: "0.16.0", app: "0.17.0"))
        XCTAssertNotNil(checks.servers.notice(for: .machine(hereID)))
        XCTAssertNil(checks.servers.notice(for: .machine(miniID)))

        // Server is restarted at the matching version -> upgraded to This Mac, notice clears.
        world.scanResult = nil
        world.now = [server()]
        checks.refresh()
        await checks.waitForChecks()

        XCTAssertEqual(checks.servers.ids, [hereID])
        XCTAssertNil(checks.servers.notice(for: .thisMac(hereID)))
        XCTAssertNil(checks.servers.notice(for: .machine(hereID)))

        // Server exits and is replaced by one bound to 0.0.0.0 -> downgraded, notice returns.
        world.scanResult = ThisMacScanResult(entries: [
            ThisMacScanEntry(
                url: URL(string: "http://localhost:8888/")!, hostname: "0.0.0.0",
                port: 8888, token: "a-token", isRunning: true, failure: .wildcardBind),
        ])
        let asked = world.asked
        world.exit(pid)
        await eventually("re-check after exit") { world.asked > asked }
        await checks.waitForChecks()
        XCTAssertEqual(checks.servers.failure(for: .machine(hereID)), .wildcardBind)
        XCTAssertNotNil(checks.servers.notice(for: .machine(hereID)))

        // Editing the remote clears the stale failure immediately (`forget`).
        checks.forget(hereID)
        XCTAssertNil(checks.servers.notice(for: .machine(hereID)))

        // Re-populate failure, then verify `stopTrust` clears it too.
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertNotNil(checks.servers.notice(for: .machine(hereID)))
        checks.stopTrust()
        XCTAssertNil(checks.servers.notice(for: .machine(hereID)))
    }

    // MARK: A stale background server (#1424)

    private func staleServer(pid: Int32 = 5151) -> StaleBackgroundServer {
        StaleBackgroundServer(
            pid: pid, url: URL(string: "http://127.0.0.1:62026/")!, token: "old-token",
            root: URL(fileURLWithPath: "/Users/me", isDirectory: true),
            runningVersion: "0.20.0", bundledVersion: "0.21.0", reason: .versionChanged)
    }

    /// What the stale server's handling does: the kernels and terminals it
    /// answers, what the person answers, the server's answers to a restart in
    /// place, and what ran.
    @MainActor
    private final class StaleLog {
        var kernels: Int?
        var busy = false
        var terminals: Int? = 0
        var answer = false
        /// Answers for the first questions, before `answer`.
        var answers: [Bool] = []
        var kernelAsks: [Int32] = []
        var prompts: [(pid: Int32, question: StaleServerQuestion)] = []
        var questions: [StaleServerQuestion] { prompts.map { $0.question } }
        var restarts = 0
        /// `end_kernels` of each restart in place asked for.
        var posts: [Bool] = []
        var postAnswers: [RestartInPlaceAnswer] = []
        /// Whether an accepted restart in place makes the server current.
        var takes = true
        var outcomes: [RestartInPlaceOutcome] = []
        var restartedPIDs: [Int32] = []
    }

    @MainActor
    private func staleChecks(
        _ world: FakeWorld, _ log: StaleLog, restart: KernelProviderRestart? = nil,
        settings: MCPSettingsRestart? = nil
    ) -> ThisMacChecks {
        let checks = ThisMacChecks(world: world, providerRestart: restart, settingsRestart: settings)
        checks.kernelList = { stale in
            log.kernelAsks.append(stale.pid)
            return log.kernels.map { StaleServerKernels(count: $0, busy: log.busy) }
        }
        checks.terminalCount = { _ in log.terminals }
        checks.askToRestart = { stale, question in
            log.prompts.append((stale.pid, question))
            return log.answers.isEmpty ? log.answer : log.answers.removeFirst()
        }
        checks.postRestart = { stale, endKernels in
            log.posts.append(endKernels)
            let answer: RestartInPlaceAnswer =
                log.postAnswers.isEmpty ? .accepted : log.postAnswers.removeFirst()
            if answer == .accepted, log.takes {
                world.stale = .notStale(jobPID: stale.pid)
                world.providersOff = nil
                world.settingsOld = nil
            }
            return answer
        }
        checks.restartBackgroundServerInPlace = { stillNeeded, perform in
            guard await stillNeeded() else { return .skipped }
            let outcome = await perform()
            log.outcomes.append(outcome)
            return outcome
        }
        checks.onServerRestartedInPlace = { log.restartedPIDs.append($0) }
        checks.restartBackgroundServer = { stillNeeded in
            // Runs the restart's turn check as the real restart does.
            guard await stillNeeded() else { return false }
            log.restarts += 1
            return true
        }
        return checks
    }

    @MainActor
    func testStaleServerWithNoKernelsRestartsWithoutAsking() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.restarts, 1)
        XCTAssertTrue(log.prompts.isEmpty)
        // The restart is followed by a check for the new server.
        XCTAssertGreaterThanOrEqual(world.asked, 2)
    }

    @MainActor
    func testStaleServerWithKernelsAsksAndRestartsOnlyWhenTheAnswerIsYes() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 2
        log.answer = false
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.map { $0.pid }, [5151])
        XCTAssertEqual(log.questions, [.restart(kernels: 2, terminals: 0)])
        XCTAssertEqual(log.restarts, 0, "Later leaves it running")

        // Another stale process, another question; this one is answered yes.
        world.stale = .stale(staleServer(pid: 6262))
        log.answer = true
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.map { $0.pid }, [5151, 6262])
        XCTAssertEqual(log.restarts, 1)
    }

    @MainActor
    func testStaleServerWhoseKernelsCantBeListedAsks() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = nil
        log.answer = true
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.count, 1)
        XCTAssertEqual(log.questions, [.restart(kernels: nil, terminals: 0)])
        XCTAssertEqual(log.restarts, 1)
    }

    @MainActor
    func testTheSameStalePIDIsHandledOncePerRun() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 1
        log.answer = false
        let checks = staleChecks(world, log)

        for _ in 0..<3 {
            checks.refresh()
            await checks.waitForChecks()
        }
        XCTAssertEqual(log.kernelAsks, [5151])
        XCTAssertEqual(log.prompts.count, 1)
        XCTAssertEqual(checks.handledStalePIDs, [5151])

        // Once the process is gone it is forgotten, so a reused pid is new.
        world.stale = .notStale(jobPID: nil)
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertTrue(checks.handledStalePIDs.isEmpty)
        world.stale = .stale(staleServer())
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.count, 2)
    }

    @MainActor
    func testACheckThatCouldntTellDoesNotMakeAHandledProcessNew() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer(pid: 5001))
        let log = StaleLog()
        log.kernels = 2
        log.answer = false // Later
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.map { $0.pid }, [5001])

        // A launchctl timeout or an unreadable info file, then a normal check.
        world.stale = .unknown
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.handledStalePIDs, [5001])
        world.stale = .stale(staleServer(pid: 5001))
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.map { $0.pid }, [5001], "asked once per process")
    }

    @MainActor
    func testACompletedCheckThatNamesTheSameJobPIDKeepsItHandled() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer(pid: 5001))
        let log = StaleLog()
        log.kernels = 2
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        // The process is current for one check (say, the file was briefly
        // newer), but launchd still names it.
        world.stale = .notStale(jobPID: 5001)
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.handledStalePIDs, [5001])
        world.stale = .stale(staleServer(pid: 5001))
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.map { $0.pid }, [5001])
    }

    @MainActor
    func testACompletedCheckThatNamesNoJobOrAnotherOneForgetsTheProcess() async {
        let completed: [StaleBackgroundServerCheck] = [.notStale(jobPID: nil), .notStale(jobPID: 6002)]
        for check in completed {
            let world = FakeWorld()
            world.isBackgroundServerEnabled = true
            world.stale = .stale(staleServer(pid: 5001))
            let log = StaleLog()
            log.kernels = 2
            let checks = staleChecks(world, log)

            checks.refresh()
            await checks.waitForChecks()
            world.stale = check
            checks.refresh()
            await checks.waitForChecks()
            XCTAssertEqual(checks.handledStalePIDs, Set<Int32>(), "\(check)")
            world.stale = .stale(staleServer(pid: 5001))
            checks.refresh()
            await checks.waitForChecks()
            XCTAssertEqual(log.prompts.map { $0.pid }, [5001, 5001], "\(check)")
        }
    }

    @MainActor
    func testNothingHappensToAStaleServerWhenTheBackgroundServerIsOff() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = false
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(world.staleAsked, 0)
        XCTAssertTrue(log.kernelAsks.isEmpty)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertEqual(log.restarts, 0)
    }

    @MainActor
    func testAYesRestartsOnlyWhileTheSameProcessIsStillTheJobsStaleOne() async {
        // While the question is open the job's server stops being stale (the
        // person restarted it themselves), or another process runs the job.
        let replacements: [StaleBackgroundServerCheck] = [.notStale(jobPID: nil), .stale(staleServer(pid: 7777))]
        for replacement in replacements {
            let world = FakeWorld()
            world.isBackgroundServerEnabled = true
            world.stale = .stale(staleServer())
            let log = StaleLog()
            log.kernels = 2
            let checks = staleChecks(world, log)
            checks.askToRestart = { stale, question in
                log.prompts.append((stale.pid, question))
                // Yes to the first question only; a different stale process
                // is a new question, answered Later here.
                guard stale.pid == 5151 else { return false }
                world.stale = replacement
                return true
            }

            checks.refresh()
            await checks.waitForChecks()
            XCTAssertEqual(log.prompts.first?.pid, 5151)
            XCTAssertEqual(log.restarts, 0, "replaced by \(String(describing: replacement))")
        }
    }

    @MainActor
    func testAYesAfterTheBackgroundServerWasTurnedOffDoesNotRestart() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 2
        let checks = staleChecks(world, log)
        checks.askToRestart = { stale, question in
            log.prompts.append((stale.pid, question))
            world.isBackgroundServerEnabled = false
            return true
        }

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.count, 1)
        XCTAssertEqual(log.restarts, 0)
    }

    @MainActor
    func testAYesRestartsWhenTheSameProcessIsStillStale() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 2
        log.answer = true
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.restarts, 1)
        // Once for the check and once to confirm the answer.
        XCTAssertGreaterThanOrEqual(world.staleAsked, 2)
    }

    @MainActor
    func testHandledStalePIDsAreForgottenWhenTheBackgroundServerIsTurnedOff() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 1
        let checks = staleChecks(world, log)

        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(checks.handledStalePIDs, [5151])

        world.isBackgroundServerEnabled = false
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertTrue(checks.handledStalePIDs.isEmpty)

        // Turned on again, the same pid is asked about afresh.
        world.isBackgroundServerEnabled = true
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.count, 2)
    }

    @MainActor
    func testTheAppModelsHookupReplacesTheDefaults() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let checks = ThisMacChecks(world: world)
        checks.kernelList = { _ in StaleServerKernels(count: 0, busy: false) }
        checks.terminalCount = { _ in 0 }
        XCTAssertFalse(checks.isStaleServerHandlingConfigured)
        // Unconfigured, nothing restarts and nobody is asked.
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertNil(checks.askToRestart)
        XCTAssertNil(checks.restartBackgroundServer)

        var restarts = 0
        checks.configureStaleServerHandling(
            restart: { stillNeeded in
                restarts += 1
                return await stillNeeded()
            },
            restartInPlace: { _, _ in .covered })
        XCTAssertTrue(checks.isStaleServerHandlingConfigured)
        XCTAssertNotNil(checks.askToRestart)
        let restart = checks.restartBackgroundServer
        let restarted = await restart?({ true })
        XCTAssertEqual(restarted, true)
        XCTAssertEqual(restarts, 1)
    }

    @MainActor
    func testTheRestartIsOnlyStillNeededWhileTheSameProcessIsStaleAndTheServerEnabled() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let checks = ThisMacChecks(world: world)
        checks.kernelList = { _ in StaleServerKernels(count: 0, busy: false) }
        checks.terminalCount = { _ in 0 }
        var answers: [Bool] = []
        checks.configureStaleServerHandling(restart: { stillNeeded in
            // The restart's turn: the job's process changes, then the
            // server is turned off, while the restart waited.
            answers.append(await stillNeeded())
            world.stale = .stale(self.staleServer(pid: 7777))
            answers.append(await stillNeeded())
            world.stale = .notStale(jobPID: nil)
            answers.append(await stillNeeded())
            world.stale = .stale(self.staleServer())
            world.isBackgroundServerEnabled = false
            answers.append(await stillNeeded())
            return false
        }, restartInPlace: { _, _ in .covered })
        checks.refresh()
        await checks.waitForChecks()
        XCTAssertEqual(answers, [true, false, false, false])
    }

    func testAppModelConfiguresTheStaleServerHandling() throws {
        let source = try String(
            contentsOf: URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent() // GanymedeTests
                .deletingLastPathComponent() // Tests
                .deletingLastPathComponent() // apple
                .appendingPathComponent("Sources/Ganymede/AppModel.swift"),
            encoding: .utf8)
        // Comments don't count: a commented-out call must fail this, whether
        // by `//` lines or a `/* ... */` span.
        let uncommented = source.replacingOccurrences(
            of: #"/\*[\s\S]*?\*/"#, with: "", options: .regularExpression)
        let lines = uncommented.split(whereSeparator: \.isNewline).map {
            $0.trimmingCharacters(in: .whitespaces)
        }
        let code = lines.filter { !$0.hasPrefix("//") }
        XCTAssertTrue(code.contains { $0.hasPrefix("thisMacChecks.configureStaleServerHandling") })
        XCTAssertTrue(code.contains { $0.contains("mcpSettings.restartForUpdate(") })
        XCTAssertTrue(code.contains { $0.hasPrefix("assert(thisMacChecks.isStaleServerHandlingConfigured") })
    }

    // MARK: A background server with no kernel provider socket (ganymede#1302)

    private func providerlessServer(pid: Int32 = 5151) -> StaleBackgroundServer {
        var stale = staleServer(pid: pid)
        stale.runningVersion = "0.21.0"
        stale.reason = .kernelProvidersOff
        return stale
    }

    /// The job's server is current and has no provider socket.
    @MainActor
    private func providerlessWorld() -> FakeWorld {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .notStale(jobPID: 5151)
        world.providersOff = .stale(providerlessServer())
        return world
    }

    @MainActor
    private func check(_ checks: ThisMacChecks, times: Int = 1) async {
        for _ in 0..<times {
            checks.refresh()
            await checks.waitForChecks()
        }
    }

    @MainActor
    func testAServerWithNoProviderSocketIsLeftAloneWhenNoRestartIsOwed() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)

        await check(checks)
        XCTAssertEqual(world.staleWants, [false])
        XCTAssertEqual(log.restarts, 0)
    }

    @MainActor
    func testAnOwedRestartHappensAtOnceWithNoKernelsAndOnlyOnce() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)
        // The new server can't open the socket either.
        checks.restartBackgroundServer = { stillNeeded in
            guard await stillNeeded() else { return false }
            log.restarts += 1
            world.stale = .notStale(jobPID: 6262)
            world.providersOff = .stale(self.providerlessServer(pid: 6262))
            return true
        }
        checks.providerRestart.owe()

        await check(checks, times: 3)
        XCTAssertEqual(log.restarts, 1)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertFalse(checks.providerRestart.isOwed)
        XCTAssertEqual(world.staleWants.last, false)
    }

    @MainActor
    func testAServerWithKernelsIsAskedAboutAndLaterSettlesTheRestart() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 2
        log.answer = false
        let checks = staleChecks(world, log)
        checks.providerRestart.owe()

        await check(checks, times: 3)
        XCTAssertEqual(log.prompts.map { $0.pid }, [5151])
        XCTAssertEqual(log.restarts, 0)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    @MainActor
    func testLaterKeepsARestartOwedWhileTheQuestionWasOpen() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 2
        let checks = staleChecks(world, log)
        var questions = 0
        checks.askToRestart = { _, _ in
            questions += 1
            checks.providerRestart.owe()
            return false
        }
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertEqual(questions, 1)
        XCTAssertEqual(log.restarts, 0)
        XCTAssertTrue(checks.providerRestart.isOwed)
    }

    @MainActor
    func testAYesChecksAgainAsTheFirstCheckAskedWhateverIsOwedByThen() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 2
        let checks = staleChecks(world, log)
        checks.askToRestart = { _, _ in
            checks.providerRestart.settle()
            return true
        }
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertEqual(log.restarts, 1)
        XCTAssertEqual(Array(world.staleWants.prefix(2)), [true, true])
    }

    @MainActor
    func testACheckThatCouldntTellKeepsTheRestartOwed() async {
        let world = providerlessWorld()
        world.providersOff = .unknown
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertTrue(checks.providerRestart.isOwed)
        XCTAssertEqual(log.restarts, 0)

        world.providersOff = .stale(providerlessServer())
        await check(checks)
        XCTAssertEqual(log.restarts, 1)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    @MainActor
    func testARecheckThatCouldntTellTriesTheSameProcessAgainAtTheNextCheck() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)
        var recheckFails = true
        checks.restartBackgroundServer = { stillNeeded in
            if recheckFails { world.providersOff = .unknown }
            guard await stillNeeded() else { return false }
            log.restarts += 1
            return true
        }
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertEqual(log.restarts, 0)
        XCTAssertTrue(checks.providerRestart.isOwed)
        XCTAssertTrue(checks.handledStalePIDs.isEmpty)
        // The check and its recheck: no other is asked for on the spot.
        XCTAssertEqual(world.staleAsked, 2)

        recheckFails = false
        world.providersOff = .stale(providerlessServer())
        await check(checks)
        XCTAssertEqual(log.restarts, 1)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    /// #1366: with no other check coming, the restart was dropped.
    @MainActor
    func testAFullRestartWhoseRecheckCouldntTellIsTriedAgain() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 1
        log.answer = true
        let checks = staleChecks(world, log)
        checks.retryDelay = .milliseconds(100)
        let turn = checks.restartBackgroundServer
        var first = true
        checks.restartBackgroundServer = { stillNeeded in
            if first { world.stale = .unknown }
            first = false
            return await turn?(stillNeeded) ?? false
        }

        await check(checks)
        XCTAssertEqual(log.restarts, 0)
        XCTAssertEqual(checks.retriesStarted, 1)
        world.stale = .stale(staleServer())
        await eventually("the restart") { log.restarts == 1 }
        await checks.waitForChecks()
    }

    @MainActor
    func testARestartAlreadyQueuedCoversTheOwedOne() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)
        // Refused without asking whether it is still needed.
        checks.restartBackgroundServer = { _ in false }
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    @MainActor
    func testARecheckThatFindsNoRunningJobKeepsTheRestartOwed() async {
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)
        checks.restartBackgroundServer = { stillNeeded in
            world.providersOff = .notStale(jobPID: nil)
            return await stillNeeded()
        }
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertTrue(checks.providerRestart.isOwed)
    }

    @MainActor
    func testOnlyACheckThatSeesTheJobsSocketSettlesTheRestart() async {
        let world = providerlessWorld()
        let checks = staleChecks(world, StaleLog())
        checks.providerRestart.owe()

        // No running job, then a job with no socket that isn't this app's.
        for answer: StaleBackgroundServerCheck in [.notStale(jobPID: nil), .notStale(jobPID: 5151)] {
            world.providersOff = answer
            await check(checks)
            XCTAssertTrue(checks.providerRestart.isOwed, "\(answer)")
        }
        world.providersOff = .notStale(jobPID: 5151, hasKernelProvidersSocket: true)
        await check(checks)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    @MainActor
    func testAnUpdatesRestartOrLaterSettlesTheOwedOne() async {
        for answer in [true, false] {
            let world = FakeWorld()
            world.isBackgroundServerEnabled = true
            world.stale = .stale(staleServer())
            let log = StaleLog()
            log.kernels = 2
            log.answer = answer
            let checks = staleChecks(world, log)
            checks.providerRestart.owe()

            await check(checks)
            XCTAssertEqual(log.restarts, answer ? 1 : 0)
            XCTAssertFalse(checks.providerRestart.isOwed, "\(answer)")
        }
    }

    private func restartDefaults() throws -> UserDefaults {
        let suite = "this-mac-checks-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults.standard.removePersistentDomain(forName: suite) }
        return defaults
    }

    @MainActor
    func testARestartOwedSurvivesAQuitWhileThePersonIsAsked() async throws {
        let defaults = try restartDefaults()
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 2
        let checks = staleChecks(world, log, restart: KernelProviderRestart(defaults: defaults))
        var question: CheckedContinuation<Bool, Never>?
        checks.askToRestart = { _, _ in await withCheckedContinuation { question = $0 } }
        checks.providerRestart.owe()
        checks.refresh()
        await eventually("the question") { question != nil }
        XCTAssertTrue(KernelProviderRestart(defaults: defaults).isOwed)

        // The next launch, the question never answered: asked again.
        let relaunched = StaleLog()
        relaunched.kernels = 2
        relaunched.answer = true
        let again = staleChecks(world, relaunched, restart: KernelProviderRestart(defaults: defaults))
        await check(again)
        XCTAssertEqual(relaunched.prompts.count, 1)
        XCTAssertEqual(relaunched.restarts, 1)

        question?.resume(returning: false)
        await checks.waitForChecks()
    }

    @MainActor
    func testARestartedServerWithNoSocketIsNotRestartedAgainAfterARelaunch() async throws {
        let defaults = try restartDefaults()
        let world = providerlessWorld()
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log, restart: KernelProviderRestart(defaults: defaults))
        checks.providerRestart.owe()
        await check(checks)
        XCTAssertEqual(log.restarts, 1)

        world.stale = .notStale(jobPID: 6262)
        world.providersOff = .stale(providerlessServer(pid: 6262))
        let relaunched = staleChecks(world, log, restart: KernelProviderRestart(defaults: defaults))
        await check(relaunched, times: 2)
        XCTAssertEqual(log.restarts, 1)
    }

    @MainActor
    func testARestartOwedWhileACheckIsOutGetsACheckOfItsOwn() async {
        let world = providerlessWorld()
        world.staleHeld = true
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)
        checks.refresh()
        await eventually("the stale check to reach the world") { world.staleGates.count == 1 }

        // Owed now: the check that is out asked without it. No other scan is
        // asked for.
        checks.providerRestart.owe()
        world.staleHeld = false
        world.staleGates.removeFirst().resume()
        await checks.waitForChecks()

        XCTAssertEqual(Array(world.staleWants.prefix(2)), [false, true])
        XCTAssertEqual(log.restarts, 1)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    /// The restart's own status callback can write the setting and owe a
    /// restart: settling the one that ran must not drop it.
    @MainActor
    func testARestartOwedDuringAnotherRestartGetsACheckOfItsOwn() async {
        let world = providerlessWorld()
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 0
        let checks = staleChecks(world, log)
        checks.restartBackgroundServer = { stillNeeded in
            guard await stillNeeded() else { return false }
            log.restarts += 1
            if log.restarts == 1 {
                world.stale = .notStale(jobPID: 6262)
                world.providersOff = .stale(self.providerlessServer(pid: 6262))
                checks.providerRestart.owe()
            } else {
                world.providersOff = .notStale(jobPID: 7373, hasKernelProvidersSocket: true)
            }
            return true
        }

        await check(checks)
        XCTAssertEqual(log.restarts, 2)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    @MainActor
    func testTheBackgroundServerBeingOffSettlesTheRestart() async {
        let world = providerlessWorld()
        world.isBackgroundServerEnabled = false
        let log = StaleLog()
        let checks = staleChecks(world, log)
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertFalse(checks.providerRestart.isOwed)
        XCTAssertEqual(world.staleAsked, 0)
    }

    func testThePromptForTheKernelProvidersDoesNotSpeakOfAnUpdate() {
        let stale = providerlessServer()
        let title = StaleServerPrompt.title(for: stale)
        let message = StaleServerPrompt.message(for: stale, .restart(kernels: 1, terminals: 0))
        XCTAssertEqual(title, "Restart the background server to offer the in-app kernels?")
        XCTAssertEqual(
            message,
            "The background server started before Ganymede turned on the in-app kernels "
                + "(TypeScript and Python) in ganymede.toml. 1 kernel is running on it; restarting "
                + "stops it and clears its variables. Saved notebooks are not affected.")
        XCTAssertFalse((title + message).localizedCaseInsensitiveContains("updat"))
        XCTAssertEqual(
            StaleServerPrompt.title(for: staleServer()),
            "Restart the background server to finish updating?")
    }

    /// `AppModel` and Settings aren't in the test target: their wiring is read
    /// from the source (ganymede#1302, ganymede#1305). What the calls do is
    /// tested in `KernelProviderSettingsTests` and `KernelProviderClientTests`.
    func testTheAppForwardsToTheKernelProviderSettings() throws {
        func code(_ file: String) throws -> [String] {
            let source = try String(
                contentsOf: URL(fileURLWithPath: #filePath)
                    .deletingLastPathComponent() // GanymedeTests
                    .deletingLastPathComponent() // Tests
                    .deletingLastPathComponent() // apple
                    .appendingPathComponent("Sources/Ganymede/\(file)"),
                encoding: .utf8)
            // Comments don't count, `//` lines or `/* ... */` spans.
            return source
                .replacingOccurrences(of: #"/\*[\s\S]*?\*/"#, with: "", options: .regularExpression)
                .split(whereSeparator: \.isNewline)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.hasPrefix("//") }
        }
        /// Whether `lines` has `block` in one piece.
        func has(_ lines: [String], _ block: [String]) -> Bool {
            lines.indices.contains { lines[$0...].starts(with: block) }
        }
        let model = try code("AppModel.swift")
        XCTAssertTrue(has(model, [
            "func prepareBackgroundServer() {",
            "kernelProviderSettings.serverTurningOn()",
            "}",
        ]))
        XCTAssertTrue(model.contains("kernelProviderSettings.serverStatusChanged(backgroundServerStatus)"))
        XCTAssertTrue(has(model, [
            "kernelProviderSettings.serverStatusChanged(updated)",
            "refreshThisMac()",
            "kernelProviders.retryReserved()",
        ]))
        XCTAssertTrue(has(model, [
            "kernelProviderSettings = KernelProviderSettings(",
            "store: configStore, restart: thisMacChecks.providerRestart)",
        ]))
        XCTAssertTrue(has(model, [
            "@ObservationIgnored private let thisMacChecks = ThisMacChecks(",
            "providerRestart: KernelProviderRestart(defaults: UITestHarness.defaults),",
            "settingsRestart: MCPSettingsRestart(defaults: UITestHarness.defaults))",
        ]))

        XCTAssertTrue(model.contains(
            "var reservedKernelNames: [String] { kernelProviders.reservedKernelNames }"))

        let settings = try code("SettingsWindow.swift")
        XCTAssertTrue(has(settings, [
            "if controller.isEnabled, !model.reservedKernelNames.isEmpty {",
            "Text(KernelProviderReservation.refusedMessage(model.reservedKernelNames))",
        ]))
        let prepare = try XCTUnwrap(settings.firstIndex(of: "if $0 { model.prepareBackgroundServer() }"))
        let enable = try XCTUnwrap(settings.firstIndex(of: "controller.setEnabled($0)"))
        XCTAssertLessThan(prepare, enable)
        XCTAssertTrue(has(settings, [
            "if controller.isEnabled, let error = model.kernelProviderError {",
            #"Text("Ganymede couldn’t set up the in-app kernels in ganymede.toml: \(error)")"#,
        ]))
        // The restart's error, under Background Server and under MCP.
        XCTAssertEqual(
            settings.filter { $0 == "if let error = model.backgroundRestartError {" }.count, 2)
    }

    func testTheActionFollowsKernelsTerminalsAndRestartInPlace() {
        let idle = StaleServerKernels(count: 2, busy: false)
        let busy = StaleServerKernels(count: 2, busy: true)
        let none = StaleServerKernels(count: 0, busy: false)
        let table: [(StaleServerKernels?, Int?, Bool, StaleServerAction)] = [
            (none, 0, false, .restart), (none, 0, true, .restart),
            (none, 1, false, .ask), (none, nil, false, .ask),
            (none, 1, true, .askEndTerminals), (none, nil, true, .askEndTerminals),
            (idle, 0, false, .ask), (idle, 0, true, .restartInPlace),
            (idle, 1, false, .ask), (idle, 1, true, .askEndTerminals),
            (idle, nil, true, .askEndTerminals),
            (busy, 0, false, .ask), (busy, 0, true, .wait),
            (busy, 1, true, .wait), (busy, nil, true, .wait),
            (nil, 0, false, .ask), (nil, 0, true, .restartInPlace),
            (nil, nil, false, .ask), (nil, nil, true, .askEndTerminals),
        ]
        for (kernels, terminals, inPlace, action) in table {
            XCTAssertEqual(
                StaleServerAction.decide(kernels: kernels, terminals: terminals, restartsInPlace: inPlace),
                action, "\(String(describing: kernels)) \(String(describing: terminals)) \(inPlace)")
        }
    }

    func testTheKernelListReadsAJSONArrayFromA2xxOnly() {
        func list(_ json: String, _ status: Int = 200) -> StaleServerKernels? {
            StaleBackgroundServerKernels.kernels(from: Data(json.utf8), status: status)
        }
        XCTAssertEqual(list("[]"), StaleServerKernels(count: 0, busy: false))
        XCTAssertEqual(
            list(#"[{"execution_state":"idle"},{"id":"b"}]"#), StaleServerKernels(count: 2, busy: false))
        for state in ["busy", "starting", "restarting"] {
            XCTAssertEqual(
                list(#"[{"execution_state":"idle"},{"execution_state":"\#(state)"}]"#),
                StaleServerKernels(count: 2, busy: true), state)
        }
        XCTAssertNil(list("[]", 401))
        XCTAssertNil(list(#"{"message":"no"}"#))
        XCTAssertNil(list("<html>"))
    }

    private final class Seen: @unchecked Sendable {
        var request: URLRequest?
    }

    func testTheKernelListAndTerminalCountAskTheServerWithItsToken() async {
        let seen = Seen()
        let kernels = await StaleBackgroundServerKernels.list(at: staleServer().endpoint) { request in
            seen.request = request
            return (Data("[{},{},{}]".utf8), 200)
        }
        XCTAssertEqual(kernels?.count, 3)
        XCTAssertEqual(seen.request?.url?.absoluteString, "http://127.0.0.1:62026/api/kernels")
        XCTAssertEqual(seen.request?.value(forHTTPHeaderField: "Authorization"), "token old-token")
        XCTAssertEqual(seen.request?.timeoutInterval, 3)

        let terminals = await StaleBackgroundServerTerminals.count(at: staleServer().endpoint) { request in
            seen.request = request
            return (Data(#"[{"name":"1"}]"#.utf8), 200)
        }
        XCTAssertEqual(terminals, 1)
        XCTAssertEqual(seen.request?.url?.absoluteString, "http://127.0.0.1:62026/api/terminals")
        XCTAssertEqual(seen.request?.value(forHTTPHeaderField: "Authorization"), "token old-token")

        // 404: terminals are off. Anything else unreadable is unknown.
        let off = await StaleBackgroundServerTerminals.count(at: staleServer().endpoint) { _ in (Data(), 404) }
        XCTAssertEqual(off, 0)
        let refused = await StaleBackgroundServerTerminals.count(at: staleServer().endpoint) { _ in (Data("[]".utf8), 403) }
        XCTAssertNil(refused)
        let failed = await StaleBackgroundServerKernels.list(at: staleServer().endpoint) { _ in
            throw URLError(.timedOut)
        }
        XCTAssertNil(failed)
    }

    func testTheRestartRequestAsksTheServersOwnURLWithItsToken() async {
        let seen = Seen()
        let transport: StaleBackgroundServerKernels.Transport = { request in
            seen.request = request
            return (Data(), 202)
        }
        let answer = await StaleBackgroundServerRestart.post(
            at: staleServer().endpoint, endKernels: false, transport: transport)
        XCTAssertEqual(answer, .accepted)
        XCTAssertEqual(seen.request?.url?.absoluteString, "http://127.0.0.1:62026/api/server/restart")
        XCTAssertEqual(seen.request?.httpMethod, "POST")
        XCTAssertEqual(seen.request?.value(forHTTPHeaderField: "Authorization"), "token old-token")
        XCTAssertNil(seen.request?.value(forHTTPHeaderField: "X-XSRFToken"))
        XCTAssertEqual(seen.request?.httpBody, Data("{}".utf8))
        XCTAssertEqual(seen.request?.timeoutInterval, 30)

        _ = await StaleBackgroundServerRestart.post(at: staleServer().endpoint, endKernels: true, transport: transport)
        XCTAssertEqual(seen.request?.httpBody, Data(#"{"end_kernels":true}"#.utf8))

        var open = staleServer()
        open.token = ""
        _ = await StaleBackgroundServerRestart.post(at: open.endpoint, endKernels: false, transport: transport)
        let xsrf = seen.request?.value(forHTTPHeaderField: "X-XSRFToken")
        XCTAssertNotNil(xsrf)
        XCTAssertEqual(seen.request?.value(forHTTPHeaderField: "Cookie"), "_xsrf=\(xsrf ?? "")")
    }

    func testTheRestartAnswers() async {
        func answer(_ status: Int, _ json: String = "") -> RestartInPlaceAnswer {
            StaleBackgroundServerRestart.answer(from: Data(json.utf8), status: status, token: "old-token")
        }
        XCTAssertEqual(answer(202), .accepted)
        XCTAssertEqual(answer(409, #"{"reason":"busy"}"#), .busy)
        XCTAssertEqual(answer(409, #"{"reason":"restarting"}"#), .restarting)
        XCTAssertEqual(answer(409, #"{"reason":"would_end","kernels":["a","b"]}"#), .wouldEnd(2))
        XCTAssertEqual(answer(409), .refused("status 409"))
        for status in [404, 500, 501] {
            XCTAssertEqual(answer(status), .refused("status \(status)"))
        }
        XCTAssertEqual(answer(422, #"{"message":"bad old-token config"}"#), .unstartable("bad *** config"))
        XCTAssertEqual(answer(422), .unstartable(""))
        XCTAssertEqual(
            answer(500, #"{"message":"bad old-token config"}"#), .refused("status 500: bad *** config"))
        let none = await StaleBackgroundServerRestart.post(at: staleServer().endpoint, endKernels: false) { _ in
            throw URLError(.timedOut)
        }
        guard case .refused = none else { return XCTFail("\(none)") }
    }

    func testNoRedirectIsFollowedWithTheToken() throws {
        let url = URL(string: "http://127.0.0.1:62026/api/server/restart")!
        let task = URLSession.shared.dataTask(with: url)
        defer { task.cancel() }
        let response = try XCTUnwrap(
            HTTPURLResponse(url: url, statusCode: 307, httpVersion: nil, headerFields: nil))
        var followed: URLRequest? = URLRequest(url: url)
        RefuseRedirects().urlSession(
            URLSession.shared, task: task, willPerformHTTPRedirection: response,
            newRequest: URLRequest(url: URL(string: "http://example.com/")!)
        ) { followed = $0 }
        XCTAssertNil(followed)
        // And the requests are sent with it.
        let source = try String(
            contentsOf: URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent() // GanymedeTests
                .deletingLastPathComponent() // Tests
                .deletingLastPathComponent() // apple
                .appendingPathComponent("Sources/Ganymede/BackgroundServerRestart.swift"),
            encoding: .utf8)
        XCTAssertTrue(source.contains("URLSession.shared.data(for: request, delegate: RefuseRedirects())"))
    }

    func testThePromptNamesTheOldVersionAndTheKernels() {
        let stale = staleServer()
        let prefix = "The background server is still running Ganymede 0.20.0 from before the update. "
        func message(_ question: StaleServerQuestion) -> String {
            StaleServerPrompt.message(for: stale, question)
        }
        XCTAssertEqual(
            message(.restart(kernels: 2, terminals: 0)),
            prefix + "2 kernels are running on it; restarting stops them and clears their variables."
                + " Saved notebooks are not affected.")
        XCTAssertEqual(
            message(.restart(kernels: 1, terminals: 1)),
            prefix + "1 kernel is running on it; restarting stops it and clears its variables."
                + " 1 terminal is open on it; restarting ends it. Saved notebooks are not affected.")
        XCTAssertEqual(
            message(.restart(kernels: nil, terminals: nil)),
            prefix + "Kernels may be running on it; restarting stops them and clears their variables."
                + " Terminals may be open on it; restarting ends them. Saved notebooks are not affected.")
        XCTAssertEqual(
            message(.restart(kernels: 0, terminals: 3)),
            prefix + "3 terminals are open on it; restarting ends them. Saved notebooks are not affected.")
        XCTAssertEqual(
            message(.endsTerminals(2)),
            prefix + "2 terminals are open on it; restarting ends them. Kernels that can be kept keep running.")
        XCTAssertEqual(
            message(.endsKernels(1)),
            prefix + "1 kernel can’t be kept across the restart; restarting stops it and clears its variables."
                + " Other kernels keep running. Saved notebooks are not affected.")
        XCTAssertTrue(message(.endsKernels(2)).contains("2 kernels can’t be kept"))
        var rebuilt = stale
        rebuilt.reason = .helperReplaced
        XCTAssertTrue(
            StaleServerPrompt.message(for: rebuilt, .endsTerminals(1))
                .hasPrefix("The background server is still running an earlier build from before the update."))
    }

    // MARK: Restart in place (ganymede#1308)

    private func inPlaceServer(pid: Int32 = 5151) -> StaleBackgroundServer {
        var stale = staleServer(pid: pid)
        stale.restartsInPlace = true
        stale.started = "s1"
        return stale
    }

    /// A stale server that can restart in place, with one idle kernel.
    @MainActor
    private func inPlace() -> (FakeWorld, StaleLog, ThisMacChecks) {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(inPlaceServer())
        let log = StaleLog()
        log.kernels = 1
        let checks = staleChecks(world, log)
        checks.restartPoll = .milliseconds(5)
        return (world, log, checks)
    }

    @MainActor
    func testAnIdleServerRestartsInPlaceWithoutAskingAndIsCheckedAgain() async {
        let (world, log, checks) = inPlace()
        var updates: [[ThisMacServer]] = []
        checks.onVerifiedServersChanged = { updates.append($0) }
        let post = checks.postRestart
        let current = server(pid: 5151)
        checks.postRestart = { stale, endKernels in
            world.now = [current]
            return await post(stale, endKernels)
        }

        await check(checks)
        XCTAssertEqual(log.posts, [false])
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertEqual(log.restarts, 0)
        XCTAssertEqual(log.restartedPIDs, [5151])
        XCTAssertEqual(updates, [[current]])
        XCTAssertTrue(checks.handledStalePIDs.isEmpty)
    }

    @MainActor
    func testWithNothingToLoseAServerThatCanRestartInPlaceRestartsFully() async {
        let (_, log, checks) = inPlace()
        log.kernels = 0

        await check(checks)
        XCTAssertEqual(log.restarts, 1)
        XCTAssertTrue(log.posts.isEmpty)
        XCTAssertTrue(log.prompts.isEmpty)
    }

    @MainActor
    func testOpenTerminalsAreAskedAboutOnAServerThatCannotRestartInPlace() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 0
        log.terminals = 2
        let checks = staleChecks(world, log)

        await check(checks)
        XCTAssertEqual(log.questions, [.restart(kernels: 0, terminals: 2)])
        XCTAssertEqual(log.restarts, 0)
    }

    @MainActor
    func testTerminalsAreAskedAboutBeforeARestartInPlace() async {
        for terminals: Int? in [1, nil] {
            for yes in [false, true] {
                let (_, log, checks) = inPlace()
                log.terminals = terminals
                log.answer = yes

                await check(checks)
                XCTAssertEqual(log.questions, [.endsTerminals(terminals)])
                XCTAssertEqual(log.posts, yes ? [false] : [])
                XCTAssertEqual(log.restarts, 0)
            }
        }
    }

    @MainActor
    func testEndKernelsIsSentOnlyAfterItsOwnQuestion() async {
        for yes in [false, true] {
            let (_, log, checks) = inPlace()
            log.terminals = 1
            log.answers = [true, yes]
            log.postAnswers = [.wouldEnd(2), .wouldEnd(2)]

            await check(checks)
            XCTAssertEqual(log.questions, [.endsTerminals(1), .endsKernels(2)])
            XCTAssertEqual(log.posts, yes ? [false, false, true] : [false])
            XCTAssertEqual(log.restarts, 0)
        }
    }

    @MainActor
    func testARefusedRestartInPlaceAsksAndRestartsFully() async {
        let (_, log, checks) = inPlace()
        log.postAnswers = [.refused("status 500")]
        log.answer = true

        await check(checks)
        XCTAssertEqual(log.questions, [.restart(kernels: 1, terminals: 0)])
        XCTAssertEqual(log.restarts, 1)
        XCTAssertEqual(log.posts, [false])
    }

    @MainActor
    func testARefusedRestartInPlaceOfAProcessNoLongerStaleAsksNothing() async {
        let (world, log, checks) = inPlace()
        log.answer = true
        checks.postRestart = { _, _ in
            world.stale = .notStale(jobPID: nil)
            return .refused("no answer")
        }

        await check(checks)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertEqual(log.restarts, 0)
    }

    @MainActor
    func testARefusalWhoseRecheckCouldntTellIsTriedAgain() async {
        let (world, log, checks) = inPlace()
        checks.postRestart = { _, _ in
            world.stale = .unknown
            return .refused("no answer")
        }

        await check(checks)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertEqual(checks.retriesStarted, 1)
    }

    @MainActor
    func testAYesForARestartInPlaceRechecksTheProcess() async {
        let (world, log, checks) = inPlace()
        log.terminals = 1
        checks.askToRestart = { _, _ in
            world.stale = .notStale(jobPID: nil)
            return true
        }

        await check(checks)
        XCTAssertTrue(log.posts.isEmpty)
    }

    @MainActor
    func testTheNewServerIsWaitedForByItsStartTime() async {
        let (world, log, checks) = inPlace()
        world.starts = [.running(started: nil), .running(started: "s1")]
        world.start = .running(started: "s2")

        await check(checks)
        XCTAssertEqual(world.startAsks, 3)
        XCTAssertEqual(log.outcomes, [.restarted])
    }

    @MainActor
    func testAServerThatDoesNotComeBackIsNotRestartedAgain() async {
        let (world, log, checks) = inPlace()
        world.start = .running(started: "s1")
        checks.restartLimit = .milliseconds(30)
        log.takes = false

        await check(checks, times: 3)
        XCTAssertEqual(log.outcomes, [.notBack])
        XCTAssertEqual(log.posts, [false])
        XCTAssertEqual(log.restarts, 0)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertTrue(log.restartedPIDs.isEmpty)
    }

    @MainActor
    func testAServerStillStaleAfterARestartInPlaceIsOfferedAFullOne() async {
        let (_, log, checks) = inPlace()
        log.takes = false

        await check(checks)
        XCTAssertEqual(log.posts, [false])
        XCTAssertEqual(log.questions, [.restart(kernels: 1, terminals: 0)])
    }

    @MainActor
    func testABusyServerIsNeitherAskedAboutNorRestartedAndGetsOneRetry() async {
        let (_, log, checks) = inPlace()
        log.busy = true
        log.terminals = 1

        await check(checks, times: 3)
        XCTAssertEqual(log.kernelAsks.count, 3)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertTrue(log.posts.isEmpty)
        XCTAssertEqual(log.restarts, 0)
        XCTAssertEqual(checks.retriesStarted, 1)
        checks.endRetry()
    }

    @MainActor
    func testTheRetryRestartsAServerThatIsIdleByThen() async {
        let (_, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(30)
        log.busy = true
        await check(checks)

        log.busy = false
        await eventually("the retry") { log.posts == [false] }
        await checks.waitForChecks()
    }

    @MainActor
    func testARetryThatCouldntTellIsFollowedByAnother() async {
        let (world, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(30)
        log.busy = true
        await check(checks)

        world.stale = .unknown
        await eventually("a second retry") { checks.retriesStarted >= 2 }
        log.busy = false
        world.stale = .stale(inPlaceServer())
        await eventually("the restart") { log.posts == [false] }
        await checks.waitForChecks()
    }

    @MainActor
    func testA409BusyIsTriedAgain() async {
        let (_, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(30)
        log.postAnswers = [.busy]

        await check(checks)
        await eventually("the second request") { log.posts == [false, false] }
        await checks.waitForChecks()
    }

    @MainActor
    func testTheRetryEndsWithTheServerTurnedOffOrNoLongerStale() async throws {
        for off in [true, false] {
            let (world, log, checks) = inPlace()
            checks.retryDelay = .milliseconds(100)
            log.busy = true
            await check(checks)

            if off {
                world.isBackgroundServerEnabled = false
            } else {
                world.stale = .notStale(jobPID: 5151)
            }
            await check(checks)
            let asked = world.asked
            try await Task.sleep(for: .milliseconds(250))
            XCTAssertEqual(world.asked, asked, "off: \(off)")
        }
    }

    @MainActor
    func testARetryDoesNotUndoLater() async throws {
        let (_, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(100)
        log.busy = true
        await check(checks)

        log.busy = false
        log.terminals = 1
        await check(checks)
        XCTAssertEqual(log.prompts.count, 1)
        try await Task.sleep(for: .milliseconds(250))  // allow-sleep: outlasts retryDelay to show no second prompt
        await checks.waitForChecks()
        XCTAssertEqual(log.prompts.count, 1)
    }

    @MainActor
    func testARestartInPlaceSettlesTheOwedRestartAndADeferredOneStaysOwed() async {
        let world = providerlessWorld()
        var stale = providerlessServer()
        stale.restartsInPlace = true
        stale.started = "s1"
        world.providersOff = .stale(stale)
        let log = StaleLog()
        log.kernels = 1
        log.busy = true
        let checks = staleChecks(world, log)
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertTrue(checks.providerRestart.isOwed)
        log.busy = false
        await check(checks)
        XCTAssertEqual(log.posts, [false])
        XCTAssertFalse(checks.providerRestart.isOwed)
        checks.endRetry()
    }

    // MARK: A remembered yes (ganymede#1308)

    func testAYesCoversNoMoreThanItsQuestionShowed() {
        let table: [(shown: Int?, now: Int?, covered: Bool)] = [
            (0, 0, true), (0, 1, false), (0, nil, false),
            (2, 1, true), (2, 2, true), (2, 3, false), (2, nil, false), (2, 0, true),
            (nil, 0, true), (nil, 7, true), (nil, nil, true),
        ]
        for (shown, now, covered) in table {
            XCTAssertEqual(
                RestartConsent.covers(shown: shown, now: now), covered,
                "\(String(describing: shown)) \(String(describing: now))")
        }
        var consent = RestartConsent(process: inPlaceServer().process)
        XCTAssertTrue(consent.covers(terminals: 0))
        XCTAssertFalse(consent.covers(terminals: 1))
        // No yes about kernels: not even none of them.
        XCTAssertFalse(consent.covers(kernels: 0))
        consent.kernels = 2
        XCTAssertTrue(consent.covers(kernels: 2))
        XCTAssertFalse(consent.covers(kernels: 3))
    }

    @MainActor
    func testAYesToEndTerminalsHoldsThroughABusyAnswer() async {
        let (_, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(30)
        log.terminals = 1
        log.answers = [true]
        log.postAnswers = [.busy]

        await check(checks)
        await eventually("the second request") { log.posts == [false, false] }
        await checks.waitForChecks()
        XCTAssertEqual(log.questions, [.endsTerminals(1)])
    }

    @MainActor
    func testAYesToEndKernelsHoldsThroughABusyAnswer() async {
        let (_, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(30)
        log.answers = [true]
        log.postAnswers = [.wouldEnd(2), .wouldEnd(2), .busy, .wouldEnd(2)]

        await check(checks)
        // The later try asks the server first, without `end_kernels`.
        await eventually("the fifth request") { log.posts == [false, false, true, false, true] }
        await checks.waitForChecks()
        XCTAssertEqual(log.questions, [.endsKernels(2)])
    }

    @MainActor
    func testALaterTryAsksAgainWhenMoreTerminalsWouldEnd() async {
        let (_, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(30)
        log.terminals = 1
        log.answers = [true, false]
        log.postAnswers = [.busy]
        let post = checks.postRestart
        checks.postRestart = { stale, endKernels in
            log.terminals = 2
            return await post(stale, endKernels)
        }

        await check(checks)
        await eventually("the second question") { log.prompts.count == 2 }
        await checks.waitForChecks()
        XCTAssertEqual(log.questions, [.endsTerminals(1), .endsTerminals(2)])
        XCTAssertEqual(log.posts, [false])
    }

    @MainActor
    func testALaterTryAsksAgainWhenMoreKernelsWouldEnd() async {
        let (_, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(30)
        log.answers = [true, false]
        log.postAnswers = [.wouldEnd(2), .wouldEnd(2), .busy, .wouldEnd(3)]

        await check(checks)
        await eventually("the second question") { log.prompts.count == 2 }
        await checks.waitForChecks()
        XCTAssertEqual(log.questions, [.endsKernels(2), .endsKernels(3)])
        XCTAssertEqual(log.posts, [false, false, true, false])
    }

    @MainActor
    func testAYesIsForgottenWithACurrentCheckOrTheServerOff() async {
        for off in [false, true] {
            let (world, log, checks) = inPlace()
            log.terminals = 1
            log.answers = [true]
            log.postAnswers = [.busy]
            await check(checks)

            if off {
                world.isBackgroundServerEnabled = false
            } else {
                world.stale = .notStale(jobPID: 5151, started: "s1")
            }
            await check(checks)
            world.isBackgroundServerEnabled = true
            world.stale = .stale(inPlaceServer())
            await check(checks)
            XCTAssertEqual(log.prompts.count, 2, "off: \(off)")
            checks.endRetry()
        }
    }

    @MainActor
    func testTerminalsOpenedWhileTheQuestionStoodAreAskedAbout() async {
        let (_, log, checks) = inPlace()
        log.terminals = 1
        checks.askToRestart = { stale, question in
            log.prompts.append((stale.pid, question))
            log.terminals = 2
            return log.prompts.count == 1
        }

        await check(checks)
        XCTAssertEqual(log.questions, [.endsTerminals(1), .endsTerminals(2)])
        XCTAssertTrue(log.posts.isEmpty)
    }

    @MainActor
    func testTerminalsOpenedDuringTheKernelQuestionAreAskedAbout() async {
        let (_, log, checks) = inPlace()
        log.postAnswers = [.wouldEnd(2), .wouldEnd(2)]
        checks.askToRestart = { stale, question in
            log.prompts.append((stale.pid, question))
            log.terminals = 1
            return true
        }

        await check(checks)
        XCTAssertEqual(log.questions, [.endsKernels(2), .endsTerminals(1)])
        XCTAssertEqual(log.posts, [false, false, true])
    }

    @MainActor
    func testAFullRestartAsksAgainWhenMoreWouldBeLostByTheYes() async {
        for kernels in [true, false] {
            let world = FakeWorld()
            world.isBackgroundServerEnabled = true
            world.stale = .stale(staleServer())
            let log = StaleLog()
            log.kernels = 2
            log.terminals = 1
            let checks = staleChecks(world, log)
            checks.askToRestart = { stale, question in
                log.prompts.append((stale.pid, question))
                if kernels { log.kernels = 3 } else { log.terminals = 2 }
                return true
            }

            await check(checks)
            XCTAssertEqual(log.questions, [
                .restart(kernels: 2, terminals: 1),
                .restart(kernels: kernels ? 3 : 2, terminals: kernels ? 1 : 2),
            ])
            XCTAssertEqual(log.restarts, 1)
        }
    }

    @MainActor
    func testASecondWouldEndAfterEndKernelsFallsBackToTheFullRestartsQuestion() async {
        let (_, log, checks) = inPlace()
        log.answers = [true, false]
        log.postAnswers = [.wouldEnd(2), .wouldEnd(2), .wouldEnd(3)]

        await check(checks)
        XCTAssertEqual(log.posts, [false, false, true])
        XCTAssertEqual(log.questions, [.endsKernels(2), .restart(kernels: 1, terminals: 0)])
        XCTAssertEqual(log.restarts, 0)
    }

    @MainActor
    func testMoreKernelsByTheYesAreAskedAboutBeforeEndKernels() async {
        let (_, log, checks) = inPlace()
        log.answers = [true, false]
        // The count grew while the first question stood.
        log.postAnswers = [.wouldEnd(2), .wouldEnd(3)]

        await check(checks)
        XCTAssertEqual(log.questions, [.endsKernels(2), .endsKernels(3)])
        XCTAssertEqual(log.posts, [false, false])
    }

    // MARK: A new version that reports a problem starting (ganymede#1308)

    @MainActor
    func testAProblemStartingIsToldBeforeAnyFullRestart() async {
        for yes in [false, true] {
            let (_, log, checks) = inPlace()
            log.answer = yes
            log.postAnswers = [.unstartable("bad config")]
            let post = checks.postRestart
            checks.postRestart = { stale, endKernels in
                // No kernels by the time of the question: asked all the same.
                log.kernels = 0
                return await post(stale, endKernels)
            }

            await check(checks)
            XCTAssertEqual(
                log.questions, [.restartMayNotStart(kernels: 0, terminals: 0, problem: "bad config")])
            XCTAssertEqual(log.restarts, yes ? 1 : 0)
        }
    }

    @MainActor
    func testAProblemStartingIsKeptWhenTheRecheckCouldntTell() async {
        let (world, log, checks) = inPlace()
        log.postAnswers = [.unstartable("bad config")]
        let post = checks.postRestart
        checks.postRestart = { stale, endKernels in
            log.kernels = 0
            world.stale = .unknown
            return await post(stale, endKernels)
        }
        await check(checks)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertEqual(checks.retriesStarted, 1)

        world.stale = .stale(inPlaceServer())
        await check(checks)
        XCTAssertEqual(
            log.questions, [.restartMayNotStart(kernels: 0, terminals: 0, problem: "bad config")])
        XCTAssertEqual(log.restarts, 0)
    }

    @MainActor
    func testThePromptAfterAProblemStartingQuotesOneShortLineAndDefaultsToLater() {
        let stale = staleServer()
        func message(_ problem: String) -> String {
            StaleServerPrompt.message(
                for: stale, .restartMayNotStart(kernels: 1, terminals: 0, problem: problem))
        }
        XCTAssertEqual(
            message("bad\n  config"),
            "The background server is still running Ganymede 0.20.0 from before the update. "
                + "The new version reported a problem starting: “bad config”. 1 kernel is running on "
                + "it; restarting stops it and clears its variables. After the restart the server may "
                + "not start until that is fixed. Saved notebooks are not affected.")
        XCTAssertTrue(
            message(String(repeating: "x", count: 400))
                .contains("“" + String(repeating: "x", count: 299) + "…”"))

        let warned = StaleServerPrompt.alert(
            for: stale, .restartMayNotStart(kernels: 1, terminals: 0, problem: "bad"))
        XCTAssertEqual(warned.buttons.map { $0.title }, ["Restart Now", "Later"])
        XCTAssertEqual(warned.buttons.map { $0.keyEquivalent }, ["", "\r"])
        let usual = StaleServerPrompt.alert(for: stale, .restart(kernels: 1, terminals: 0))
        XCTAssertEqual(usual.buttons.first?.keyEquivalent, "\r")
    }

    // MARK: The process at its turn, and after (ganymede#1308)

    @MainActor
    func testAnotherStartTimeAtTheRestartsTurnGoesBackToACheck() async {
        for inPlaceRestart in [true, false] {
            let (world, log, checks) = inPlace()
            var first = inPlaceServer()
            first.restartsInPlace = inPlaceRestart
            var second = first
            second.started = "s9"
            world.stale = .stale(first)
            log.terminals = 1
            checks.askToRestart = { stale, question in
                log.prompts.append((stale.pid, question))
                world.stale = .stale(second)
                return log.prompts.count == 1
            }

            await check(checks)
            XCTAssertEqual(log.prompts.count, 2, "in place: \(inPlaceRestart)")
            XCTAssertTrue(log.posts.isEmpty)
            XCTAssertEqual(log.restarts, 0)
        }
    }

    @MainActor
    func testTheRequestUsesTheServerAsReadAtItsTurn() async {
        let (world, log, checks) = inPlace()
        var fresh = inPlaceServer()
        fresh.token = "new-token"
        let turn = checks.restartBackgroundServerInPlace
        checks.restartBackgroundServerInPlace = { stillNeeded, perform in
            world.stale = .stale(fresh)
            return await turn?(stillNeeded, perform) ?? .skipped
        }
        var tokens: [String] = []
        let post = checks.postRestart
        checks.postRestart = { stale, endKernels in
            tokens.append(stale.token)
            return await post(stale, endKernels)
        }

        await check(checks)
        XCTAssertEqual(tokens, ["new-token"])
        XCTAssertEqual(log.posts, [false])
    }

    @MainActor
    func testACheckThatCouldntTellAtTheRestartsTurnIsTriedAgain() async {
        let (world, log, checks) = inPlace()
        checks.retryDelay = .milliseconds(100)
        let turn = checks.restartBackgroundServerInPlace
        var first = true
        checks.restartBackgroundServerInPlace = { stillNeeded, perform in
            if first { world.stale = .unknown }
            first = false
            return await turn?(stillNeeded, perform) ?? .skipped
        }

        await check(checks)
        XCTAssertTrue(log.posts.isEmpty)
        XCTAssertEqual(checks.retriesStarted, 1)
        world.stale = .stale(inPlaceServer())
        await eventually("the restart") { log.posts == [false] }
        await checks.waitForChecks()
    }

    @MainActor
    func testARestartAlreadyQueuedCoversTheOwedOneInPlaceToo() async {
        let world = providerlessWorld()
        var stale = providerlessServer()
        stale.restartsInPlace = true
        stale.started = "s1"
        world.providersOff = .stale(stale)
        let log = StaleLog()
        log.kernels = 1
        let checks = staleChecks(world, log)
        checks.restartBackgroundServerInPlace = { _, _ in .covered }
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    @MainActor
    func testAProcessThatEndsWhileRestartingIsNotASuccess() async {
        let (world, log, checks) = inPlace()
        world.start = .gone
        checks.providerRestart.owe()

        await check(checks)
        XCTAssertEqual(log.outcomes, [.lost])
        XCTAssertTrue(log.restartedPIDs.isEmpty)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    @MainActor
    func testAServerThatComesBackLateIsNoticedOnce() async {
        let (world, log, checks) = inPlace()
        world.start = .running(started: "s1")
        checks.restartLimit = .milliseconds(30)
        log.takes = false
        var found = 0
        checks.onLateServerFound = { found += 1 }
        await check(checks)

        world.stale = .notStale(jobPID: 5151, started: "s1")
        await check(checks)
        XCTAssertTrue(log.restartedPIDs.isEmpty)
        world.stale = .notStale(jobPID: 5151, started: "s2")
        await check(checks, times: 2)
        XCTAssertEqual(log.restartedPIDs, [5151])
        XCTAssertEqual(found, 1)
    }

    @MainActor
    func testAnotherProcessFoundAfterOneNotBackEndsTheError() async {
        for stale in [false, true] {
            let (world, log, checks) = inPlace()
            world.start = .running(started: "s1")
            checks.restartLimit = .milliseconds(30)
            log.takes = false
            var found = 0
            checks.onLateServerFound = { found += 1 }
            await check(checks)

            // No job for a moment, then launchd's new process.
            world.stale = .notStale(jobPID: nil)
            await check(checks)
            XCTAssertEqual(found, 0)
            world.stale = stale ? .stale(inPlaceServer(pid: 6262)) : .notStale(jobPID: 6262)
            await check(checks)
            XCTAssertEqual(found, 1, "stale: \(stale)")
            XCTAssertTrue(log.restartedPIDs.isEmpty)
        }
    }

    @MainActor
    func testAServerThatComesBackLateAndStaleIsLeftAlone() async {
        let (world, log, checks) = inPlace()
        world.start = .running(started: "s1")
        checks.restartLimit = .milliseconds(30)
        log.takes = false
        var found = 0
        checks.onLateServerFound = { found += 1 }
        await check(checks)

        var late = inPlaceServer()
        late.started = "s2"
        world.stale = .stale(late)
        // Nothing to lose, which would restart it fully.
        log.kernels = 0
        await check(checks, times: 2)
        XCTAssertEqual(found, 1)
        XCTAssertEqual(log.restartedPIDs, [5151])
        XCTAssertEqual(log.posts, [false])
        XCTAssertEqual(log.restarts, 0)
        XCTAssertTrue(log.prompts.isEmpty)
    }

    @MainActor
    func testTheProviderSocketMayBeOpenedInPlaceAfterARestartInPlace() async {
        let (world, log, checks) = inPlace()
        // Each restart in place is seen as another `started`.
        world.starts = [.running(started: "s2")]
        world.start = .running(started: "s3")
        var providerless = providerlessServer()
        providerless.restartsInPlace = true
        providerless.started = "s2"
        let post = checks.postRestart
        checks.postRestart = { stale, endKernels in
            world.stale = log.posts.isEmpty ? .stale(providerless) : .notStale(jobPID: 5151)
            return await post(stale, endKernels)
        }
        log.takes = false

        await check(checks)
        XCTAssertEqual(log.posts, [false, false])
        XCTAssertTrue(log.prompts.isEmpty)
    }

    @MainActor
    func testAServerStaleAgainAfterACurrentCheckRestartsInPlaceAgain() async {
        let (world, log, checks) = inPlace()
        await check(checks)

        var next = inPlaceServer()
        next.started = "s3"
        world.stale = .stale(next)
        await check(checks)
        XCTAssertEqual(log.posts, [false, false])
        XCTAssertTrue(log.prompts.isEmpty)
    }

    @MainActor
    func testLaterHoldsForTheSameStartTimeOnly() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        var server = inPlaceServer()
        world.stale = .stale(server)
        let log = StaleLog()
        log.kernels = 1
        log.terminals = 1
        let checks = staleChecks(world, log)
        await check(checks)

        world.stale = .notStale(jobPID: 5151, started: "s1")
        await check(checks)
        world.stale = .stale(server)
        await check(checks)
        XCTAssertEqual(log.prompts.count, 1)

        world.stale = .notStale(jobPID: 5151, started: "s2")
        await check(checks)
        server.started = "s2"
        world.stale = .stale(server)
        await check(checks)
        XCTAssertEqual(log.prompts.count, 2)
    }

    @MainActor
    func testAnotherStaleProcessReplacesThePendingRetry() async {
        let (world, log, checks) = inPlace()
        log.busy = true
        await check(checks)

        world.stale = .stale(inPlaceServer(pid: 6262))
        await check(checks)
        XCTAssertEqual(checks.retriesStarted, 2)
        checks.endRetry()
    }

    func testTheAppWiresTheRestartInPlace() throws {
        let source = try String(
            contentsOf: URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent() // GanymedeTests
                .deletingLastPathComponent() // Tests
                .deletingLastPathComponent() // apple
                .appendingPathComponent("Sources/Ganymede/AppModel.swift"),
            encoding: .utf8)
        let code = source.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.hasPrefix("//") }
        XCTAssertTrue(code.contains("self?.kernelProviders.serverRestarted(pid: pid)"))
        XCTAssertTrue(code.contains("thisMacChecks.onLateServerFound = { [weak self] in"))
        XCTAssertTrue(code.contains("self?.mcpSettings.clearNotBackError()"))
        XCTAssertTrue(code.contains("thisMacChecks.endRetry()"))
        XCTAssertTrue(code.contains { $0.contains("mcpSettings.restartInPlace(") })
    }

    // MARK: A change of the MCP settings (ganymede#1343)

    private let beforeTheWrite = "2000-01-01T00:00:00.000000Z"
    private let afterTheWrite = "2999-01-01T00:00:00.000000Z"

    private func settingsServer(started: String?, restartsInPlace: Bool = true) -> StaleBackgroundServer {
        var stale = staleServer()
        stale.runningVersion = "0.21.0"
        stale.reason = .settingsChanged
        stale.restartsInPlace = restartsInPlace
        stale.started = started
        return stale
    }

    /// The job's server is current, started before any write made here, with
    /// one idle kernel.
    @MainActor
    private func settingsSetup(
        settings: MCPSettingsRestart? = nil
    ) -> (FakeWorld, StaleLog, ThisMacChecks) {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .notStale(jobPID: 5151, started: beforeTheWrite)
        world.settingsOld = .stale(settingsServer(started: beforeTheWrite))
        let log = StaleLog()
        log.kernels = 1
        let checks = staleChecks(world, log, settings: settings)
        checks.restartPoll = .milliseconds(5)
        return (world, log, checks)
    }

    @MainActor
    private func change(_ checks: ThisMacChecks) async {
        checks.settingsChanged()
        await checks.waitForChecks()
    }

    @MainActor
    func testAChangeOfTheSettingsRestartsInPlaceAndTheNoteGoes() async {
        let (_, log, checks) = settingsSetup()
        await change(checks)
        XCTAssertEqual(log.posts, [false])
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertEqual(log.restarts, 0)
        XCTAssertNil(checks.settingsRestart.since)
        XCTAssertNil(checks.settingsRestart.note)
    }

    @MainActor
    func testABusyServerKeepsTheNoteAndIsTriedAgain() async {
        let (_, log, checks) = settingsSetup()
        checks.retryDelay = .milliseconds(30)
        log.busy = true
        await change(checks)
        XCTAssertTrue(log.posts.isEmpty)
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.waitingNote)

        log.busy = false
        await eventually("the retry") { log.posts == [false] }
        await checks.waitForChecks()
        XCTAssertNil(checks.settingsRestart.note)
    }

    @MainActor
    func testLaterHoldsForThatChangeAndTheNextOneAsksAgain() async {
        let (_, log, checks) = settingsSetup()
        log.terminals = 1
        await change(checks)
        await check(checks, times: 3)
        XCTAssertEqual(log.questions, [.endsTerminals(1)])
        XCTAssertTrue(log.posts.isEmpty)
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)

        await change(checks)
        XCTAssertEqual(log.questions, [.endsTerminals(1), .endsTerminals(1)])
    }

    @MainActor
    func testAChangeMadeDuringARestartIsNotSettledByIt() async {
        let (_, log, checks) = settingsSetup()
        log.takes = false
        let post = checks.postRestart
        checks.postRestart = { stale, endKernels in
            // The second restart takes; the first is overtaken by a change.
            if log.posts.isEmpty {
                checks.settingsChanged()
            } else {
                log.takes = true
            }
            return await post(stale, endKernels)
        }
        await change(checks)
        XCTAssertEqual(log.posts, [false, false])
        XCTAssertNil(checks.settingsRestart.since)
    }

    @MainActor
    func testAnOwedSettingsRestartSurvivesAQuit() async throws {
        let defaults = try restartDefaults()
        let (world, log, checks) = settingsSetup(settings: MCPSettingsRestart(defaults: defaults))
        log.busy = true
        await change(checks)
        checks.endRetry()

        let relaunched = StaleLog()
        relaunched.kernels = 1
        let again = staleChecks(world, relaunched, settings: MCPSettingsRestart(defaults: defaults))
        again.restartPoll = .milliseconds(5)
        XCTAssertEqual(again.settingsRestart.note, MCPSettingsRestart.waitingNote)
        await check(again)
        XCTAssertEqual(relaunched.posts, [false])
        XCTAssertNil(MCPSettingsRestart(defaults: defaults).since)
    }

    @MainActor
    func testAServerRestartedBySomethingElseSettlesTheSettings() async {
        for later in [false, true] {
            let (world, log, checks) = settingsSetup()
            log.busy = !later
            log.terminals = later ? 1 : 0
            await change(checks)
            XCTAssertNotNil(checks.settingsRestart.note)

            world.settingsOld = nil
            world.stale = .notStale(jobPID: 6262, started: afterTheWrite)
            await check(checks)
            XCTAssertNil(checks.settingsRestart.note, "later: \(later)")
            XCTAssertTrue(log.posts.isEmpty)
            XCTAssertEqual(log.restarts, 0)
        }
    }

    @MainActor
    func testACheckThatCouldntTellIsRetriedForTheSettings() async {
        let (world, log, checks) = settingsSetup()
        checks.retryDelay = .milliseconds(100)
        world.settingsOld = .unknown
        await change(checks)
        XCTAssertEqual(checks.retriesStarted, 1)

        world.settingsOld = .stale(settingsServer(started: beforeTheWrite))
        await eventually("the restart") { log.posts == [false] }
        await checks.waitForChecks()
    }

    @MainActor
    func testTheServerBeingOffSettlesTheSettings() async {
        let (world, _, checks) = settingsSetup()
        world.isBackgroundServerEnabled = false
        await change(checks)
        XCTAssertNil(checks.settingsRestart.since)
        XCTAssertEqual(world.staleAsked, 0)
    }

    @MainActor
    func testAServerWithNoStartTimeIsRestartedOnceForAChange() async {
        for kernels in [0, 1] {
            let (world, log, checks) = settingsSetup()
            world.stale = .notStale(jobPID: 5151)
            world.settingsOld = .stale(settingsServer(started: nil, restartsInPlace: false))
            log.kernels = kernels
            log.answer = true
            await change(checks)
            await check(checks, times: 3)
            XCTAssertEqual(log.restarts, 1, "kernels: \(kernels)")
            XCTAssertEqual(log.prompts.count, kernels)
            XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
        }
    }

    @MainActor
    func testAnUpdateAndAChangeOfTheSettingsMakeOneRestart() async {
        let (world, log, checks) = settingsSetup()
        var updated = inPlaceServer()
        updated.started = beforeTheWrite
        world.stale = .stale(updated)
        world.settingsOld = .stale(updated)
        await change(checks)
        await check(checks, times: 2)
        XCTAssertEqual(log.posts, [false])
        XCTAssertEqual(log.restarts, 0)
        XCTAssertNil(checks.settingsRestart.since)
    }

    @MainActor
    func testALostServerIsNotRestartedAgainForTheSettings() async {
        let (world, log, checks) = settingsSetup()
        world.start = .gone
        log.takes = false
        await change(checks)
        await check(checks, times: 2)
        XCTAssertEqual(log.outcomes, [.lost])
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
    }

    func testThePromptForTheSettings() {
        let stale = settingsServer(started: nil)
        XCTAssertEqual(
            StaleServerPrompt.title(for: stale),
            "Restart the background server to use the new settings?")
        XCTAssertEqual(
            StaleServerPrompt.message(for: stale, .endsTerminals(1)),
            "The background server still uses earlier settings. 1 terminal is open on it; "
                + "restarting ends it. Kernels that can be kept keep running.")
    }

    // MARK: A server the app can't check

    /// A job that runs from another path is never stale, whatever its
    /// `started` says, so it is restarted fully at once.
    @MainActor
    func testAServerFromAnotherPathIsRestartedFullyForAChange() async {
        for started in [beforeTheWrite, nil] {
            let (world, log, checks) = settingsSetup()
            world.settingsOld = nil
            world.stale = .notStale(jobPID: 5151, started: started)
            await change(checks)
            await check(checks, times: 3)
            XCTAssertEqual(log.restarts, 1, "started: \(String(describing: started))")
            XCTAssertTrue(log.prompts.isEmpty)
            XCTAssertTrue(log.posts.isEmpty)
            XCTAssertNil(checks.settingsRestart.since)
            XCTAssertNil(checks.settingsRestart.note)
        }
    }

    @MainActor
    func testAServerStillUncheckedAfterTheRetryIsRestartedFully() async {
        let (world, log, checks) = settingsSetup()
        checks.retryDelay = .milliseconds(20)
        world.settingsOld = .unknown
        await change(checks)
        XCTAssertEqual(log.restarts, 0)

        await eventually("the full restart") { log.restarts == 1 }
        await checks.waitForChecks()
        XCTAssertNil(checks.settingsRestart.since)
        XCTAssertNil(checks.settingsRestart.note)
        await check(checks, times: 2)
        XCTAssertEqual(log.restarts, 1)
        XCTAssertTrue(log.prompts.isEmpty)
        XCTAssertTrue(log.posts.isEmpty)
    }

    /// Only the retry's delay counts, not a check that comes before it ends.
    @MainActor
    func testASecondCheckBeforeTheRetryDoesNotRestartAnUncheckedServer() async {
        let (world, log, checks) = settingsSetup()
        world.settingsOld = .unknown
        await change(checks)
        await check(checks, times: 3)
        XCTAssertEqual(log.restarts, 0)
        XCTAssertNotNil(checks.settingsRestart.since)
        checks.endRetry()
    }

    @MainActor
    func testAServerReadableByTheRetryIsNotRestartedFully() async {
        let (world, log, checks) = settingsSetup()
        checks.retryDelay = .milliseconds(20)
        world.settingsOld = .unknown
        await change(checks)

        log.busy = true
        world.settingsOld = .stale(settingsServer(started: beforeTheWrite))
        await eventually("the retried check") { log.kernelAsks.count == 1 }
        await checks.waitForChecks()
        checks.endRetry()
        // Unreadable again: a first time, as far as the retry goes.
        world.settingsOld = .unknown
        await check(checks)
        XCTAssertEqual(log.restarts, 0)
        checks.endRetry()
    }

    /// The retry that passed was for the change before.
    @MainActor
    func testAnotherChangeGetsItsOwnRetryBeforeAFullRestart() async {
        let (world, log, checks) = settingsSetup()
        checks.retryDelay = .milliseconds(20)
        world.settingsOld = .unknown
        await change(checks)
        world.staleHeld = true
        await eventually("the retried check") { world.staleGates.count == 1 }
        checks.retryDelay = .seconds(60)
        // A change while it is out: its answer is about the old one.
        checks.settingsChanged()
        world.staleHeld = false
        for gate in world.staleGates { gate.resume() }
        world.staleGates = []
        await checks.waitForChecks()
        XCTAssertEqual(log.restarts, 0)
        XCTAssertNotNil(checks.settingsRestart.since)
        checks.endRetry()
    }

    /// A process seen busy is retried as before: it was verified.
    @MainActor
    func testAWaitingProcessThatCannotBeCheckedIsNotRestartedFully() async {
        let (world, log, checks) = settingsSetup()
        checks.retryDelay = .milliseconds(20)
        log.busy = true
        await change(checks)
        world.settingsOld = .unknown
        await eventually("some retries") { checks.retriesStarted >= 3 }
        await checks.waitForChecks()
        XCTAssertEqual(log.restarts, 0)
        XCTAssertNotNil(checks.settingsRestart.since)
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.waitingNote)
        checks.endRetry()
    }

    /// The note says a full restart is coming while the server can't be read,
    /// until a check gets a definite answer.
    @MainActor
    func testTheNoteSaysWhenTheServerCannotBeRead() async {
        let answers: [StaleBackgroundServerCheck] = [
            .stale(settingsServer(started: beforeTheWrite)), .notStale(jobPID: nil),
        ]
        for definite in answers {
            let (world, log, checks) = settingsSetup()
            log.busy = true
            world.settingsOld = .unknown
            await change(checks)
            XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.uncheckedNote)

            world.settingsOld = definite
            await check(checks)
            XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.waitingNote, "\(definite)")
            checks.endRetry()
        }
    }

    @MainActor
    func testANewWriteAndSettlingForgetThatTheServerWasUnread() {
        let settings = MCPSettingsRestart()
        settings.owe()
        settings.isUnchecked = true
        XCTAssertEqual(settings.note, MCPSettingsRestart.uncheckedNote)
        settings.owe()
        XCTAssertEqual(settings.note, MCPSettingsRestart.waitingNote)
        settings.isUnchecked = true
        settings.settle()
        XCTAssertFalse(settings.isUnchecked)
    }

    /// The restart's turn may come after the change was dealt with, or after
    /// another one.
    @MainActor
    func testAFullRestartForAnUncheckedServerIsDroppedWhenItsTurnComesLate() async {
        for another in [false, true] {
            let (world, _, checks) = settingsSetup()
            world.settingsOld = nil
            world.stale = .notStale(jobPID: 5151, started: beforeTheWrite)
            var needed: [Bool] = []
            checks.restartBackgroundServer = { stillNeeded in
                guard needed.isEmpty else { return false }
                if another {
                    checks.settingsRestart.owe()
                } else {
                    checks.settingsRestart.settle()
                }
                needed.append(await stillNeeded())
                return false
            }
            await change(checks)
            XCTAssertEqual(needed, [false], "another: \(another)")
        }
    }

    @MainActor
    func testAnotherChangeStartsTheRetryAgain() async {
        let (world, _, checks) = settingsSetup()
        world.settingsOld = .unknown
        await change(checks)
        await change(checks)
        XCTAssertEqual(checks.retriesStarted, 2)
        checks.endRetry()
    }

    @MainActor
    func testAChangeMadeWhileACheckIsOutIsCheckedAfterIt() async {
        let (world, log, checks) = settingsSetup()
        world.staleHeld = true
        checks.refresh()
        await eventually("the check") { world.staleGates.count == 1 }
        checks.settingsChanged()
        world.staleHeld = false
        for gate in world.staleGates { gate.resume() }
        world.staleGates = []
        await checks.waitForChecks()
        XCTAssertEqual(log.posts, [false])
    }

    /// Starts a check, holds it before it answers, runs `during`, then lets it
    /// and the ones after it finish.
    @MainActor
    private func holdingACheck(
        _ world: FakeWorld, _ checks: ThisMacChecks, start: () -> Void, during: () -> Void
    ) async {
        world.staleHeld = true
        start()
        await eventually("the check") { world.staleGates.count == 1 }
        during()
        world.staleHeld = false
        for gate in world.staleGates { gate.resume() }
        world.staleGates = []
        await checks.waitForChecks()
    }

    /// `Later` answers for a change made before the question was put.
    @MainActor
    func testLaterAfterASecondChangeWhileTheCheckWasOutSettlesBoth() async {
        let (world, log, checks) = settingsSetup()
        log.terminals = 1
        await holdingACheck(world, checks) {
            checks.settingsChanged()
        } during: {
            checks.settingsChanged()
        }
        XCTAssertEqual(log.questions, [.endsTerminals(1)])
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
        XCTAssertFalse(checks.settingsRestart.isWanted)
        XCTAssertTrue(log.posts.isEmpty)
        XCTAssertEqual(log.restarts, 0)
    }

    /// After an update the follow-up check still finds the server out of date.
    @MainActor
    func testLaterIsNotAskedAgainWhenTheServerIsOutOfDateForAnotherReasonToo() async {
        let (world, log, checks) = settingsSetup()
        log.terminals = 1
        world.stale = .stale(settingsServer(started: beforeTheWrite))
        await holdingACheck(world, checks) {
            checks.settingsChanged()
        } during: {
            checks.settingsChanged()
        }
        XCTAssertEqual(log.questions, [.endsTerminals(1)])
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
    }

    /// The restart leaves the same process, and the check that follows tries
    /// it again for the later change.
    @MainActor
    func testARestartThatDidNotTakeIsTriedAgainForAChangeMadeWhileTheCheckWasOut() async {
        let (world, log, checks) = settingsSetup()
        world.settingsOld = .stale(settingsServer(started: beforeTheWrite, restartsInPlace: false))
        log.kernels = 0
        await holdingACheck(world, checks) {
            checks.settingsChanged()
        } during: {
            checks.settingsChanged()
        }
        XCTAssertEqual(log.restarts, 2)
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
    }

    @MainActor
    func testALostRestartIsNotLeftWaitingAfterAChangeMadeWhileTheCheckWasOut() async {
        let (world, log, checks) = settingsSetup()
        log.takes = false
        world.start = .gone
        await holdingACheck(world, checks) {
            checks.settingsChanged()
        } during: {
            checks.settingsChanged()
        }
        XCTAssertEqual(log.outcomes, [.lost, .lost])
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
    }

    @MainActor
    func testAChangeMadeWhileTheQuestionWasOpenIsAskedAbout() async {
        let (_, log, checks) = settingsSetup()
        log.terminals = 1
        var questions = 0
        checks.askToRestart = { _, _ in
            questions += 1
            if questions == 1 { checks.settingsChanged() }
            return false
        }
        await change(checks)
        XCTAssertEqual(questions, 2)
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
    }

    @MainActor
    func testLaterSettlesAProviderRestartOwedWhileTheCheckWasOut() async {
        let world = FakeWorld()
        world.isBackgroundServerEnabled = true
        world.stale = .stale(staleServer())
        let log = StaleLog()
        log.kernels = 2
        let checks = staleChecks(world, log)
        await holdingACheck(world, checks) {
            checks.refresh()
        } during: {
            checks.providerRestart.owe()
        }
        XCTAssertEqual(log.prompts.count, 1)
        XCTAssertFalse(checks.providerRestart.isOwed)
    }

    /// A server out of date for another reason may have read the settings.
    @MainActor
    func testAStaleServerThatStartedSinceTheWriteHasReadTheSettings() async {
        let (world, log, checks) = settingsSetup()
        var updated = inPlaceServer()
        updated.started = afterTheWrite
        world.stale = .stale(updated)
        world.settingsOld = .stale(updated)
        log.terminals = 1
        await change(checks)
        XCTAssertEqual(log.questions, [.endsTerminals(1)])
        XCTAssertNil(checks.settingsRestart.note)
    }

    @MainActor
    func testLaterIsKeptAcrossAQuit() async throws {
        let defaults = try restartDefaults()
        let (world, log, checks) = settingsSetup(settings: MCPSettingsRestart(defaults: defaults))
        log.terminals = 1
        await change(checks)
        XCTAssertEqual(log.questions, [.endsTerminals(1)])

        let relaunched = StaleLog()
        relaunched.kernels = 1
        relaunched.terminals = 1
        let again = staleChecks(world, relaunched, settings: MCPSettingsRestart(defaults: defaults))
        await check(again)
        XCTAssertTrue(relaunched.prompts.isEmpty)
        XCTAssertTrue(relaunched.posts.isEmpty)
        XCTAssertEqual(relaunched.restarts, 0)
        XCTAssertEqual(again.settingsRestart.note, MCPSettingsRestart.attemptedNote)
    }

    // MARK: When the server read the settings

    private func stamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    /// The server reads the file a moment before it stamps `ganymede_started`.
    @MainActor
    func testAStartTimeJustAfterTheWriteDoesNotSayTheSettingsWereRead() {
        let settings = MCPSettingsRestart()
        let written = Date(timeIntervalSince1970: 1_800_000_000)
        settings.owe(now: written)
        XCTAssertEqual(settings.readAfter, written.addingTimeInterval(5))
        settings.seen(started: stamp(written.addingTimeInterval(4)))
        XCTAssertEqual(settings.since, written)
        settings.seen(started: stamp(written.addingTimeInterval(6)))
        XCTAssertNil(settings.since)

        // A restart made for the write read it, however soon it started.
        settings.owe(now: written)
        settings.markAttempted(ifWrites: settings.writes)
        settings.seen(started: stamp(written.addingTimeInterval(-1)))
        XCTAssertNotNil(settings.since)
        settings.seen(started: stamp(written.addingTimeInterval(1)))
        XCTAssertNil(settings.since)
    }

    @MainActor
    func testAServerStartedInsideTheMarginIsRestartedOnceAndSettled() async throws {
        let (world, log, checks) = settingsSetup()
        world.settingsOld = .stale(settingsServer(started: stamp(Date().addingTimeInterval(2))))
        log.busy = true
        await change(checks)
        checks.endRetry()
        XCTAssertNotNil(checks.settingsRestart.since)
        let asked = try XCTUnwrap(world.settingsAsked.compactMap { $0 }.first)
        XCTAssertEqual(asked.timeIntervalSinceNow, 5, accuracy: 1)

        log.busy = false
        await check(checks, times: 3)
        XCTAssertEqual(log.posts, [false])
        XCTAssertNil(checks.settingsRestart.since)
    }

    // MARK: A server back late, or restarted by someone else

    @MainActor
    func testAChangeWhileTheServerIsNotBackSaysWhatToDo() async {
        let (world, log, checks) = settingsSetup()
        world.start = .running(started: beforeTheWrite)
        checks.restartLimit = .milliseconds(30)
        log.takes = false
        await change(checks)
        await change(checks)
        XCTAssertEqual(log.posts.count, 1)
        XCTAssertEqual(checks.settingsRestart.note, MCPSettingsRestart.attemptedNote)
    }

    @MainActor
    func testANewChangeTriesAServerThatCameBackLateAgain() async {
        let (world, log, checks) = inPlace()
        world.start = .running(started: "s1")
        checks.restartLimit = .milliseconds(30)
        log.takes = false
        await check(checks)

        var late = inPlaceServer()
        late.started = "s2"
        world.stale = .stale(late)
        await check(checks)
        XCTAssertEqual(log.posts.count, 1)

        await change(checks)
        XCTAssertEqual(log.posts.count, 2)
    }

    @MainActor
    func testARestartInPlaceMadeBySomeoneElseIsAnnouncedOnce() async {
        let (world, log, checks) = settingsSetup()
        world.stale = .notStale(jobPID: 5151, started: "s1")
        await check(checks)
        XCTAssertTrue(log.restartedPIDs.isEmpty)
        world.stale = .notStale(jobPID: 5151, started: "s2")
        await check(checks, times: 2)
        XCTAssertEqual(log.restartedPIDs, [5151])
        // Also one found out of date.
        var stale = inPlaceServer()
        stale.started = "s3"
        world.stale = .stale(stale)
        log.busy = true
        await check(checks, times: 2)
        XCTAssertEqual(log.restartedPIDs, [5151, 5151])
        // Another process is no restart in place.
        world.stale = .notStale(jobPID: 6262, started: "s4")
        await check(checks)
        XCTAssertEqual(log.restartedPIDs, [5151, 5151])
        checks.endRetry()
    }

    @MainActor
    func testTheAppsOwnRestartInPlaceIsAnnouncedOnce() async {
        let (world, log, checks) = inPlace()
        let post = checks.postRestart
        checks.postRestart = { stale, endKernels in
            let answer = await post(stale, endKernels)
            world.stale = .notStale(jobPID: 5151, started: "s2")
            return answer
        }
        var old = inPlaceServer()
        old.started = "s1"
        world.stale = .stale(old)
        await check(checks, times: 3)
        XCTAssertEqual(log.restartedPIDs, [5151])
    }

    /// `AppModel` and Settings aren't in the test target: their wiring is read
    /// from the source. A build that can't check the server keeps the full
    /// restart.
    func testTheAppWiresTheSettingsRestartAndItsNote() throws {
        func code(_ file: String) throws -> [String] {
            try String(
                contentsOf: URL(fileURLWithPath: #filePath)
                    .deletingLastPathComponent() // GanymedeTests
                    .deletingLastPathComponent() // Tests
                    .deletingLastPathComponent() // apple
                    .appendingPathComponent("Sources/Ganymede/\(file)"),
                encoding: .utf8)
                .split(whereSeparator: \.isNewline)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.hasPrefix("//") }
        }
        let model = try code("AppModel.swift")
        let condition = try XCTUnwrap(model.firstIndex(
            of: "if thisMacChecks.canCheckBackgroundServer, backgroundServerService.status == .enabled {"))
        XCTAssertEqual(
            Array(model[(condition + 1)...(condition + 3)]),
            ["thisMacChecks.settingsChanged()", "return", "}"])
        XCTAssertTrue(model[condition...].contains("mcpSettings.restartBackgroundServer { [weak self] changed in"))
        XCTAssertTrue(model.contains(
            "backgroundServerStatus == .enabled ? thisMacChecks.settingsRestart.note : nil"))
        // What asks for it: an MCP change and a language server change (#1578).
        func ends(_ function: String, with last: [String]) throws -> Bool {
            let start = try XCTUnwrap(model.firstIndex(of: function), function)
            let next = model[(start + 1)...].firstIndex { $0.contains("func ") } ?? model.endIndex
            return model[start..<next].indices.contains { model[$0..<next].starts(with: last) }
        }
        let restart = "restartBackgroundServerForSettings()"
        XCTAssertTrue(try ends("func setMCP(_ mode: MCPMode, images: Bool) {", with: ["start()", restart, "}"]))
        XCTAssertTrue(try ends("private func languageServersChanged() {", with: ["}", restart, "}"]))
        XCTAssertTrue(model.contains(
            "store: configStore, apply: { [weak self] in self?.languageServersChanged() })"))
        XCTAssertTrue(model.contains("languageServerSettings.applied(failure: failure)"))
        let started = try XCTUnwrap(model.firstIndex(of: "case .success(let host):"))
        XCTAssertTrue(model[started..<(started + 8)].contains("languageServerSettings.applied(failure: nil)"))
        let settings = try code("SettingsWindow.swift")
        XCTAssertEqual(settings.filter { $0 == "if let note = model.settingsRestartNote {" }.count, 2)
        XCTAssertTrue(settings.contains("restartNote: model.settingsRestartNote,"))
        XCTAssertTrue(settings.contains("restartError: model.backgroundRestartError)"))
    }

    /// The menu bar helper isn't in the test target either.
    func testTheMenuBarWiresItsRestart() throws {
        let code = try String(
            contentsOf: URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent() // GanymedeTests
                .deletingLastPathComponent() // Tests
                .deletingLastPathComponent() // apple
                .appendingPathComponent("Sources/MenuBar/MenuBarApp.swift"),
            encoding: .utf8)
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.hasPrefix("//") }
        func has(_ block: [String]) -> Bool {
            code.indices.contains { code[$0...].starts(with: block) }
        }
        XCTAssertTrue(has(["case .restartBackgroundServer:", "await restartBackgroundServer()"]))
        XCTAssertTrue(has(["let outcome = await serverRestart.run()"]))
        XCTAssertTrue(has(["if case .failed(let message) = outcome { serviceError = message }"]))
        XCTAssertTrue(has([
            "controller.refreshBackgroundStatus()",
            "ServiceControlCLI.postStatusChangedNotification()",
        ]))
        XCTAssertTrue(has([
            "let response = try await self.serviceControl.run(.restartServer)",
            "self.applyServiceControlResponse(response)",
        ]))
        XCTAssertTrue(has([
            "if question.defaultsToCancel {",
            "restart.keyEquivalent = \"\"",
            "cancel.keyEquivalent = \"\\r\"",
            "}",
        ]))
        XCTAssertTrue(has([
            "if serviceError == ServerRestartText.notBack, serverRestart.lateServerIsBack() {",
            "serviceError = nil",
            "}",
        ]))
        XCTAssertTrue(has([
            "isUpdateReady: { [weak self] in self?.lastDiscovery.primaryBackground?.stale != nil },",
        ]))
        XCTAssertTrue(has([
            "await Task.detached(priority: .userInitiated) { discovery.isJobRunning() }.value",
        ]))
    }
}
#endif
