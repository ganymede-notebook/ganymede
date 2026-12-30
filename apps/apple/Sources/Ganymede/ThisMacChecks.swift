#if os(macOS)
import AppKit
import Darwin
import Foundation
import Observation

/// Something a this-Mac check keeps watch on (#883): a verified server's
/// process, or the Jupyter runtime directory. Behind a protocol so the
/// tests fire an exit or a write without a process or a folder.
@MainActor
protocol ThisMacWatch: AnyObject {
    /// Stops the watch: nothing it would report comes after.
    func cancel()
}

/// What a this-Mac check asks of the world (#883, #912, #887), behind a
/// protocol so the tests answer with no info files, processes or folders: the
/// verifier's scan (verified servers, failure reasons, and any verified
/// bundled helper with a version mismatch), a pid's exit, the runtime
/// directory's writes, and the background server job's stale process.
@MainActor
protocol ThisMacCheckWorld {
    /// The verifier's scan of the runtime directory, read off the main
    /// thread, since reading the bundled tool's version runs it.
    func scan() async -> ThisMacScanResult
    /// The same scan, here and now: a window runs this before its first load,
    /// and its answer must be there before the page is.
    func scanNow() -> ThisMacScanResult
    /// Watches a verified server's process: `exit` runs when `pid` ends.
    func watch(pid: Int32, exit: @escaping @MainActor @Sendable () -> Void) -> any ThisMacWatch
    /// Watches the Jupyter runtime directory: `change` runs when a file in
    /// it is written, renamed or removed.
    func watchRuntimeDirectory(_ change: @escaping @MainActor @Sendable () -> Void) -> (any ThisMacWatch)?
    /// The `jpserver-*.json` files in the runtime directory, by name, with
    /// when each last changed. A kernel's own `kernel-*.json` write is no
    /// part of it, so a kernel's write sends no check.
    func infoFileDates() -> [String: Date]
    /// How long a runtime directory write waits for the writes that come
    /// with it before a check.
    var debounce: Duration { get }
    /// Whether the background server LaunchAgent is enabled (#912): only
    /// then is a stale background server restarted or offered a restart.
    var isBackgroundServerEnabled: Bool { get }
    /// Whether this build can tell the background server's process from
    /// another: an unsigned one can't, and never restarts it by its state.
    var canCheckBackgroundServer: Bool { get }
    /// The background server's process when it predates the installed app
    /// (#1424): launchd names the job's process, which is stale when its
    /// version differs from the bundled tool's or the update replaced its
    /// binary. `.notStale` is a completed check, `.unknown` one that couldn't
    /// tell (`launchctl` timed out, the job's info file was unreadable): the
    /// caller must not take it for "not stale" (#1441). With
    /// `wantsKernelProviders`, a current process with no kernel provider
    /// socket is stale too (ganymede#1302), and with `settingsWritten`, one
    /// that started before then (ganymede#1343). Read off the main thread,
    /// since it runs `launchctl` and the bundled tool.
    func staleBackgroundServer(
        wantsKernelProviders: Bool, settingsWritten: Date?
    ) async -> StaleBackgroundServerCheck
    /// Whether `pid` still runs and when its server started, by its info file
    /// (ganymede#1308).
    func serverStart(pid: Int32) -> BackgroundServerStart
}

/// The system's answers (#883, #912): `ThisMacVerifier` for the files and the
/// processes behind them, a dispatch process source per verified pid, a file
/// system source on the runtime directory, `SMAppService`, and launchd's own
/// account of the background server's process (#1424).
@MainActor
final class SystemThisMacCheckWorld: ThisMacCheckWorld {
    private let verifier: ThisMacVerifier
    private let directory: URL
    private let service: any BackgroundServerService
    private let discovery: MenuBarServerDiscovery

    init(
        verifier: ThisMacVerifier = ThisMacVerifier(),
        directory: URL = AppMCP.runtimeDirectory(),
        service: any BackgroundServerService = DisabledBackgroundServerService.defaultService(),
        discovery: MenuBarServerDiscovery = MenuBarServerDiscovery()
    ) {
        self.verifier = verifier
        self.directory = directory
        self.service = service
        self.discovery = discovery
    }

    func scan() async -> ThisMacScanResult {
        let verifier = verifier
        let directory = directory
        return await Task.detached(priority: .utility) { verifier.scan(in: directory) }.value
    }

    func scanNow() -> ThisMacScanResult { verifier.scan(in: directory) }

    var isBackgroundServerEnabled: Bool { service.status == .enabled }

    var canCheckBackgroundServer: Bool { discovery.canCheckStaleness }

    func staleBackgroundServer(
        wantsKernelProviders: Bool, settingsWritten: Date?
    ) async -> StaleBackgroundServerCheck {
        let discovery = discovery
        let directory = directory
        return await Task.detached(priority: .utility) {
            discovery.staleBackgroundServer(
                in: directory, wantsKernelProviders: wantsKernelProviders,
                settingsWritten: settingsWritten)
        }.value
    }

    func serverStart(pid: Int32) -> BackgroundServerStart {
        discovery.serverStart(pid: pid, in: directory)
    }

    /// A pid's exit, as `kill(pid, 0)` can't see it: a source that fires
    /// when the process ends, however it ends.
    func watch(pid: Int32, exit: @escaping @MainActor @Sendable () -> Void) -> any ThisMacWatch {
        ProcessWatch(pid: pid, exit: exit)
    }

    func watchRuntimeDirectory(
        _ change: @escaping @MainActor @Sendable () -> Void
    ) -> (any ThisMacWatch)? {
        let fd = open(directory.path, O_EVTONLY)
        guard fd >= 0 else { return nil }
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd, eventMask: .write, queue: .main)
        source.setEventHandler { MainActor.assumeIsolated { change() } }
        source.setCancelHandler { close(fd) }
        source.resume()
        return SourceWatch(source)
    }

    func infoFileDates() -> [String: Date] { AppMCP.infoFileDates(in: directory) }

    /// A few writes come with one action (a file written, then renamed
    /// into place): one check follows them.
    var debounce: Duration { .milliseconds(500) }

    /// A verified server's process, watched on the main queue.
    private final class ProcessWatch: ThisMacWatch {
        private let source: DispatchSourceProcess

        init(pid: Int32, exit: @escaping @MainActor @Sendable () -> Void) {
            source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
            source.setEventHandler { MainActor.assumeIsolated { exit() } }
            source.resume()
        }

        func cancel() { source.cancel() }
    }

    /// The runtime directory, watched by a descriptor it opened.
    private final class SourceWatch: ThisMacWatch {
        private let source: DispatchSourceFileSystemObject

        init(_ source: DispatchSourceFileSystemObject) {
            self.source = source
        }

        func cancel() { source.cancel() }
    }
}

/// The restarts owed to the background server when a check began
/// (ganymede#1302, ganymede#1343). The counts say which writes it saw: one
/// made since isn't settled by what it does.
struct OwedRestarts: Equatable, Sendable {
    var wantsKernelProviders: Bool
    /// When the MCP settings were written, while a restart is wanted for them.
    var settingsWritten: Date?
    var providerWrites: Int
    var settingsWrites: Int
}

/// The app's this-Mac checks (#883): one out at a time, a check asked for
/// while one is out runs once more when that one ends, and a check that
/// began before the trust was dropped applies nothing. What it finds is
/// kept as the remotes whose server is this Mac's own, whose processes it
/// watches: a pid's exit ends that remote's trust at once, so a window's
/// elevated handlers never outlive the server they were given for.
@MainActor
@Observable
final class ThisMacChecks {
    /// The remotes whose server the last check verified, by remote id: what
    /// a window's place, its Recents and its ledger read.
    private(set) var servers = ThisMacServers()
    /// All verified bundled servers found by the last scan (#924, #941),
    /// whether or not saved as a remote: used by the menu bar to report
    /// background server status / running kernels and by `KernelProviderManager`
    /// to connect provider sockets.
    private(set) var verifiedServers: [ThisMacServer] = []
    /// Called whenever `verifiedServers` changes, so `KernelProviderManager`
    /// connects to or tears down provider sockets (#941).
    @ObservationIgnored var onVerifiedServersChanged: (([ThisMacServer]) -> Void)?
    /// The full output of the last scan (#954), used to surface why an enabled
    /// background server could not be verified.
    private(set) var lastScan = ThisMacScanResult()

    /// The verified background server currently registered for local routing
    /// under `ThisMacServers.backgroundMountID` (#954), if any.
    var backgroundServer: ThisMacServer? {
        servers.server(ThisMacServers.backgroundMountID)
    }

    /// The remotes saved now, and each one's token, read when a check's
    /// answer applies, so a remote added or edited meanwhile is matched as
    /// it is now. `AppModel` sets these; the tests answer with their own.
    @ObservationIgnored var remotes: () -> [Remote] = { [] }
    @ObservationIgnored var token: (UUID) -> String? = { _ in nil }
    /// The app's default notebook folder, used to choose which verified
    /// background server to mount for local routing (#954).
    @ObservationIgnored var appRoot: () -> URL = { FileManager.default.homeDirectoryForCurrentUser }
    /// Called on the main actor when the verified background server or remote
    /// set changes, so `AppModel` can update its `"this-mac"` mount (#954).
    @ObservationIgnored var onServersChanged: (() -> Void)?

    @ObservationIgnored private let world: any ThisMacCheckWorld
    /// The check that is out, if one is.
    @ObservationIgnored private var running: Task<Void, Never>?
    /// A check asked for while one was out: it runs once more when that one
    /// ends, since what it was asked for may have changed meanwhile.
    @ObservationIgnored private var pending = false
    /// How many times the trust was dropped: a check that began before one
    /// names mounts that are gone, and its answer is dropped with it.
    @ObservationIgnored private(set) var generation = 0
    /// The verified servers' processes, by remote id.
    @ObservationIgnored private var processes: [String: any ThisMacWatch] = [:]
    /// The runtime directory, and the info files it held when it was last
    /// read.
    @ObservationIgnored private var runtime: (any ThisMacWatch)?
    @ObservationIgnored private var infoFiles: [String: Date] = [:]
    /// The write in the runtime directory that is waiting for its fellows.
    @ObservationIgnored private var debouncing: Task<Void, Never>?
    /// The check for a stale background server that is out, if one is: one
    /// at a time, so a prompt that waits for an answer isn't asked again by
    /// the next scan (#1424).
    @ObservationIgnored private var staleCheck: Task<Void, Never>?
    /// Stale background server processes already restarted or asked about, so
    /// each is handled once per app run (#1424). One is forgotten only by a
    /// completed check that finds another process or `started` (or none); a
    /// check that couldn't tell leaves the set alone (#1441), and so does one
    /// that calls the same process current, since it may be found stale again.
    @ObservationIgnored private var handledStale: Set<BackgroundServerProcess> = []
    var handledStalePIDs: Set<Int32> { Set(handledStale.map(\.pid)) }
    /// Whether a server with no provider socket is owed a restart, since the
    /// app wrote `[kernel_providers]` for it (ganymede#1302). Cleared only when
    /// a restart ran or failed, the person chose `Later`, a check sees the job
    /// with a socket, or the background server is off. So it outlasts a quit
    /// and a check that couldn't tell, and a restarted server that can't open
    /// the socket is never restarted again for it.
    @ObservationIgnored let providerRestart: KernelProviderRestart
    /// Whether the server is owed a restart to read the MCP settings
    /// (ganymede#1343). Settings shows its note.
    let settingsRestart: MCPSettingsRestart
    /// The kernels on a stale background server, nil when they can't be
    /// listed (#1424). The default's request runs off the main thread.
    @ObservationIgnored var kernelList: @MainActor (StaleBackgroundServer) async -> StaleServerKernels? = { stale in
        await StaleBackgroundServerKernels.list(at: stale.endpoint)
    }
    /// How many terminals are open on it, nil when they can't be listed.
    @ObservationIgnored var terminalCount: @MainActor (StaleBackgroundServer) async -> Int? = { stale in
        await StaleBackgroundServerTerminals.count(at: stale.endpoint)
    }
    /// Asks a stale background server to restart in place (ganymede#1308).
    @ObservationIgnored var postRestart:
        @MainActor (StaleBackgroundServer, _ endKernels: Bool) async -> RestartInPlaceAnswer = { stale, endKernels in
            await StaleBackgroundServerRestart.post(at: stale.endpoint, endKernels: endKernels)
        }
    /// Restarts the background server unless `stillNeeded` says no when the
    /// restart's turn comes; whether it did (#1424). `AppModel` sets it to
    /// the restart Settings and the MCP settings use, behind the same gate.
    /// Nil until set: nothing restarts.
    @ObservationIgnored var restartBackgroundServer:
        (@MainActor (_ stillNeeded: @escaping @MainActor () async -> Bool) async -> Bool)?
    /// Runs `perform`, a restart in place, behind the same gate and queue as
    /// `restartBackgroundServer` (ganymede#1308). Nil until set.
    @ObservationIgnored var restartBackgroundServerInPlace:
        (@MainActor (
            _ stillNeeded: @escaping @MainActor () async -> Bool,
            _ perform: @escaping @MainActor () async -> RestartInPlaceOutcome
        ) async -> RestartInPlaceOutcome)?
    /// Called once a server restarted in place, also one that came back late:
    /// its pid, token and socket path are the ones it had, so nothing else
    /// says it is new.
    @ObservationIgnored var onServerRestartedInPlace: (@MainActor (Int32) -> Void)?
    /// Asks a question about restarting a stale background server (#1424).
    /// `AppModel` shows the alert. Nil until set: the answer is no.
    @ObservationIgnored var askToRestart: (@MainActor (StaleBackgroundServer, StaleServerQuestion) async -> Bool)?
    /// How long until a restart that a busy server put off is tried again,
    /// and how a restart in place is waited for.
    @ObservationIgnored var retryDelay: Duration = .seconds(60)
    @ObservationIgnored var restartPoll: Duration = .milliseconds(200)
    @ObservationIgnored var restartLimit: Duration = .seconds(60)
    /// The one pending retry, and the process it is for.
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var waiting: BackgroundServerProcess?
    /// Whether a retry's delay has passed with no process to wait for and no
    /// definite answer since: a check made now that still can't tell won't
    /// later either.
    @ObservationIgnored private var unknownRetried = false
    /// The server a completed check saw last, so a restart in place made by
    /// someone else is noticed.
    @ObservationIgnored private var lastSeen: BackgroundServerProcess?
    /// How many retry timers were started (tests).
    @ObservationIgnored private(set) var retriesStarted = 0
    /// Processes restarted in place. One found out of date again didn't take
    /// the update that way, so it isn't tried twice.
    @ObservationIgnored private var restartedInPlace: Set<Int32> = []
    /// The yes to a restart in place, kept for a later try of that process.
    @ObservationIgnored private var consent: RestartConsent?
    /// The process whose restart in place was answered 422, and why.
    @ObservationIgnored private var startProblem: (process: BackgroundServerProcess, message: String)?
    /// The process that wasn't back in time from a restart in place, which
    /// isn't restarted again by itself.
    @ObservationIgnored private var notBack: BackgroundServerProcess?
    /// Whether no server has been found since, so its error still shows.
    @ObservationIgnored private var notBackUnseen = false
    /// Called once a check finds the server running after one didn't come
    /// back in time.
    @ObservationIgnored var onLateServerFound: (@MainActor () -> Void)?

    /// Whether `AppModel` has set what a stale background server needs: the
    /// restart and the question.
    var isStaleServerHandlingConfigured: Bool {
        restartBackgroundServer != nil && restartBackgroundServerInPlace != nil && askToRestart != nil
    }

    /// Sets what a stale background server needs (#1424): the alert, and the
    /// restarts themselves.
    func configureStaleServerHandling(
        restart: @escaping @MainActor (_ stillNeeded: @escaping @MainActor () async -> Bool) async -> Bool,
        restartInPlace: @escaping @MainActor (
            _ stillNeeded: @escaping @MainActor () async -> Bool,
            _ perform: @escaping @MainActor () async -> RestartInPlaceOutcome
        ) async -> RestartInPlaceOutcome
    ) {
        askToRestart = { stale, question in
            StaleServerPrompt.ask(stale, question)
        }
        restartBackgroundServer = restart
        restartBackgroundServerInPlace = restartInPlace
    }

    /// `world` is the app's own unless a test passes a fake. The owed restarts
    /// are kept in memory unless passed: the app's are persisted.
    init(
        world: (any ThisMacCheckWorld)? = nil, providerRestart: KernelProviderRestart? = nil,
        settingsRestart: MCPSettingsRestart? = nil
    ) {
        self.world = world ?? SystemThisMacCheckWorld()
        self.providerRestart = providerRestart ?? KernelProviderRestart()
        self.settingsRestart = settingsRestart ?? MCPSettingsRestart()
    }

    /// Whether the background server can be checked, and so restarted by its
    /// state.
    var canCheckBackgroundServer: Bool { world.canCheckBackgroundServer }

    /// The MCP settings (ganymede#1343) or language servers (#1578) were written: the server is out of
    /// date until it restarts. A process already handled is looked at again,
    /// and at once, without a scan, which a restarting app would drop.
    func settingsChanged() {
        settingsRestart.owe()
        handledStale.removeAll()
        // A retry for an earlier write doesn't count for this one.
        unknownRetried = false
        if waiting == nil { endRetry() }
        // One that came back late is tried again for the new settings.
        if !notBackUnseen { notBack = nil }
        checkStaleBackgroundServer()
    }

    // MARK: Checking

    /// Checks this Mac's servers again (#883): the info files `ganymede
    /// serve` writes and the processes behind them, off the main thread,
    /// since reading the bundled tool's version runs it. Runs at app start,
    /// when a mount connects, when a machine that was offline answers again,
    /// and when a window appears.
    func refresh() {
        guard running == nil else {
            pending = true
            return
        }
        pending = false
        let generation = generation
        running = Task { [weak self, world] in
            let found = await world.scan()
            guard let self else { return }
            self.finished(found, generation: generation)
        }
    }

    /// A check made here and now, on the caller's thread (#883): a window
    /// makes one before its first load, so the page it loads is this Mac's
    /// own place when the check finds that, rather than a machine's a later
    /// check makes again. Its answer applies at once, and a check that is
    /// out is dropped, this one being newer; nothing else of the single
    /// flight changes, since that check still ends and a check asked for
    /// meanwhile still runs once more.
    func checkNow() {
        generation += 1
        apply(world.scanNow())
    }

    /// Waits for the check that is out, and any it runs again: for the
    /// tests, since a check runs off the main thread.
    func waitForChecks() async {
        while running != nil || staleCheck != nil {
            if let running {
                await running.value
            } else if let staleCheck {
                await staleCheck.value
            }
        }
    }

    /// What a check found (#883, #912, #887), on the main actor: the remotes
    /// whose server it verified, the failure reason of any loopback remote
    /// that didn't, the processes whose exit ends a remote's trust, and any
    /// stale background server to restart or ask about (#1424).
    private func finished(_ found: ThisMacScanResult, generation: Int) {
        running = nil
        // A check that began before the trust was dropped names mounts that
        // are gone: it applies nothing. A check asked for meanwhile still
        // runs (`stopTrust` clears that, `checkNow` doesn't).
        if generation == self.generation { apply(found) }
        guard pending else { return }
        pending = false
        refresh()
    }

    /// Applies what a check found: the runtime directory is watched, a stale
    /// background server is restarted or offered a restart (#1424), and a new
    /// set of verified servers is watched from scratch, so an old pid's exit
    /// can't end a new server's trust.
    private func apply(_ found: ThisMacScanResult) {
        watchRuntimeDirectory()
        checkStaleBackgroundServer()
        if lastScan != found {
            lastScan = found
        }
        let verified = found.verified
        let verifiedChanged = verified != verifiedServers
        if verifiedChanged {
            verifiedServers = verified
        }
        let background = world.isBackgroundServerEnabled
            ? BackgroundServerRouting.selectPrimaryServer(from: verified, preferredRoot: appRoot())
            : nil
        let servers = ThisMacServers(
            scan: found, remotes: remotes(), token: token, backgroundServer: background)
        let serversChanged = servers != self.servers
        if serversChanged {
            self.servers = servers
        }
        if serversChanged || verifiedChanged {
            watchProcesses()
            onServersChanged?()
        }
        if verifiedChanged {
            onVerifiedServersChanged?(verified)
        }
    }

    /// Looks for a background server that predates the installed app (#1424),
    /// when the LaunchAgent is enabled: launchd names the job's process, since
    /// after an app update the old process fails the path and signature
    /// checks and is never "mismatched". One check is out at a time.
    private func checkStaleBackgroundServer() {
        guard world.isBackgroundServerEnabled else {
            handledStale.removeAll()
            restartedInPlace.removeAll()
            forgetAnswers()
            notBack = nil
            notBackUnseen = false
            endRetry()
            // A server started later reads the settings as it starts.
            providerRestart.settle()
            settingsRestart.settle()
            return
        }
        guard staleCheck == nil else { return }
        let owed = OwedRestarts(
            wantsKernelProviders: providerRestart.isOwed,
            settingsWritten: settingsRestart.isWanted ? settingsRestart.readAfter : nil,
            providerWrites: providerRestart.writes,
            settingsWrites: settingsRestart.writes)
        let afterRetry = unknownRetried
        staleCheck = Task { [weak self, world] in
            let check = await world.staleBackgroundServer(
                wantsKernelProviders: owed.wantsKernelProviders,
                settingsWritten: owed.settingsWritten)
            guard let self else { return }
            await self.handle(check, owed: owed, afterRetry: afterRetry)
            self.staleCheck = nil
            // Owed since this check was asked: it asked without it.
            if owed.providerWrites != self.providerRestart.writes
                || owed.settingsWrites != self.settingsRestart.writes {
                // `handle` may have marked the process as handled after
                // `settingsChanged` forgot it. Not after a `Later`: a server
                // out of date for another reason too would be asked about again.
                if self.settingsRestart.isWanted { self.handledStale.removeAll() }
                self.checkStaleBackgroundServer()
            }
        }
    }

    /// What the recheck answered when a restart's turn came; nil when it
    /// wasn't asked.
    @MainActor
    private final class Recheck {
        var answer: StaleBackgroundServerCheck?
    }

    /// Restarts `stale` or asks first, as `StaleServerAction.decide` says:
    /// `Later` leaves it running. The menu bar keeps offering an update's
    /// restart; the in-app kernels appear at the server's next restart (the
    /// menu bar's Restart Server).
    /// A yes restarts only if the same process is still the job's stale one
    /// and the background server is still enabled, checked again when the
    /// restart's turn comes: the person may have taken minutes to answer, and
    /// a restart may be ahead of it.
    /// `owed` is what was owed when the check began: a restart owed since then
    /// isn't settled by this one. `afterRetry`: the check was made after a
    /// retry's delay with no process to wait for.
    private func handle(
        _ check: StaleBackgroundServerCheck, owed: OwedRestarts, afterRetry: Bool
    ) async {
        let stale: StaleBackgroundServer
        switch check {
        case .unknown:
            // With MCP settings still to be read, try again even with no
            // process known, or the old ones would stay. Once: a server that
            // still can't be checked is restarted as an unsigned build does.
            if afterRetry, waiting == nil, isStillWanted(owed) {
                await restartUnchecked(owed: owed)
            } else if waiting != nil || settingsRestart.isWanted {
                if waiting == nil { settingsRestart.isUnchecked = true }
                scheduleRetry(for: waiting)
            }
            return
        case .notStale(let jobPID, let hasKernelProvidersSocket, let started):
            unknownRetried = false
            settingsRestart.isUnchecked = false
            if let jobPID {
                found(pid: jobPID, started: started, current: true)
                saw(pid: jobPID, started: started)
            }
            handledStale = handledStale.filter { $0.pid == jobPID && $0.started == started }
            restartedInPlace.removeAll()
            forgetAnswers()
            endRetry()
            if hasKernelProvidersSocket { providerRestart.settle(ifWrites: owed.providerWrites) }
            settingsRestart.seen(started: started)
            // Not stale and started before the write: it runs from another
            // path, so no check will call it out of date.
            if jobPID != nil, isStillWanted(owed), let written = owed.settingsWritten,
               !BackgroundServerStaleness.hasRead(written, started: started) {
                await restartUnchecked(owed: owed)
            }
            return
        case .stale(let server):
            stale = server
            unknownRetried = false
            settingsRestart.isUnchecked = false
            settingsRestart.seen(started: server.started)
            found(pid: server.pid, started: server.started, current: false)
            saw(pid: server.pid, started: server.started)
            handledStale = handledStale.filter { $0 == server.process }
            restartedInPlace.formIntersection([server.pid])
            if consent?.process != server.process { consent = nil }
            if startProblem?.process != server.process { startProblem = nil }
            if waiting != server.process { endRetry() }
        }
        // Back late and still out of date: no further restart of it by itself.
        if notBack?.pid == stale.pid {
            // Settings then says what the person can do.
            settingsRestart.markAttempted(ifWrites: owed.settingsWrites)
            return
        }
        guard world.isBackgroundServerEnabled,
              handledStale.insert(stale.process).inserted
        else { return }
        // The provider socket is opened and the settings are read by any
        // restart, so those reasons may try in place again.
        let inPlace = stale.restartsInPlace
            && (stale.reason == .kernelProvidersOff || stale.reason == .settingsChanged
                || !restartedInPlace.contains(stale.pid))
        await act(
            on: stale, restartsInPlace: inPlace, owed: owed)
    }

    /// A running server a check found, after one that wasn't back in time:
    /// another process, or the same one with another `started`, ends the error.
    private func found(pid: Int32, started: String?, current: Bool) {
        guard let late = notBack else { return }
        let restarted = started != nil && started != late.started
        guard pid != late.pid || restarted else { return }
        // Back late and still out of date stays left alone.
        if pid != late.pid || current { notBack = nil }
        guard notBackUnseen else { return }
        notBackUnseen = false
        onLateServerFound?()
        if pid == late.pid { announceRestartedInPlace(pid) }
    }

    /// The menu bar, or `ganymede restart`, restarts a server in place too:
    /// the same pid with another `started`.
    private func saw(pid: Int32, started: String?) {
        guard let started else { return }
        if let lastSeen, lastSeen.pid == pid, lastSeen.started != started {
            onServerRestartedInPlace?(pid)
        }
        lastSeen = BackgroundServerProcess(pid: pid, started: started)
    }

    /// For a restart the app knows of: the next check doesn't announce it
    /// again.
    private func announceRestartedInPlace(_ pid: Int32) {
        lastSeen = nil
        onServerRestartedInPlace?(pid)
    }

    /// Whether the MCP settings `owed` saw are still to be read.
    private func isStillWanted(_ owed: OwedRestarts) -> Bool {
        settingsRestart.isWanted && settingsRestart.writes == owed.settingsWrites
    }

    /// The full restart for MCP settings on a server the checks can't speak
    /// for, unasked, as an unsigned build makes it. No later check could
    /// confirm it, and a failure shows its own error.
    private func restartUnchecked(owed: OwedRestarts) async {
        unknownRetried = false
        guard world.isBackgroundServerEnabled, let restartBackgroundServer else { return }
        _ = await restartBackgroundServer { [world, settingsRestart] in
            world.isBackgroundServerEnabled && settingsRestart.isWanted
                && settingsRestart.writes == owed.settingsWrites
        }
        settingsRestart.settle(ifWrites: owed.settingsWrites)
        endRetry()
        refresh()
    }

    private func act(
        on stale: StaleBackgroundServer, restartsInPlace: Bool,
        owed: OwedRestarts
    ) async {
        let kernels = await kernelList(stale)
        let terminals = await terminalCount(stale)
        let action = StaleServerAction.decide(
            kernels: kernels, terminals: terminals, restartsInPlace: restartsInPlace)
        if action == .wait {
            tryLater(stale.process)
            return
        }
        // So a retry can't undo a `Later`.
        endRetry()
        switch action {
        case .wait:
            break
        case .restart:
            // After a 422 a full restart is never made without asking.
            if startProblem?.process == stale.process {
                await askThenRestartFully(
                    stale, kernels: kernels?.count, terminals: terminals, owed: owed)
            } else {
                await restartFully(stale, owed: owed)
            }
        case .ask:
            await askThenRestartFully(
                stale, kernels: kernels?.count, terminals: terminals, owed: owed)
        case .askEndTerminals:
            guard await confirmEndTerminals(
                stale, terminals: terminals, owed: owed)
            else { return }
            await restartInPlace(
                stale, endKernels: false, owed: owed)
        case .restartInPlace:
            await restartInPlace(
                stale, endKernels: false, owed: owed)
        }
    }

    /// A restart was tried, or the person said no: none is made again by
    /// itself for what `owed` saw.
    private func attempted(_ owed: OwedRestarts) {
        providerRestart.settle(ifWrites: owed.providerWrites)
        settingsRestart.markAttempted(ifWrites: owed.settingsWrites)
    }

    /// The server restarted in place, and read what `owed` saw.
    private func settled(_ owed: OwedRestarts) {
        providerRestart.settle(ifWrites: owed.providerWrites)
        settingsRestart.settle(ifWrites: owed.settingsWrites)
    }

    /// Whether the person said yes; `Later` settles the owed restarts.
    private func ask(_ stale: StaleBackgroundServer, _ question: StaleServerQuestion) async -> Bool {
        guard let askToRestart else { return false }
        // A `Later` answers for every write made before the question, also
        // one made since the check began, but none made while it is open.
        let providerWrites = providerRestart.writes
        let settingsWrites = settingsRestart.writes
        if await askToRestart(stale, question) { return true }
        consent = nil
        providerRestart.settle(ifWrites: providerWrites)
        settingsRestart.markAttempted(ifWrites: settingsWrites)
        return false
    }

    /// Asks before a full restart, and again if by the yes more would be lost
    /// than the question showed.
    private func askThenRestartFully(
        _ stale: StaleBackgroundServer, kernels: Int?, terminals: Int?,
        owed: OwedRestarts
    ) async {
        var stale = stale
        var kernels = kernels
        var terminals = terminals
        while true {
            let question: StaleServerQuestion
            if let startProblem, startProblem.process == stale.process {
                question = .restartMayNotStart(
                    kernels: kernels, terminals: terminals, problem: startProblem.message)
            } else {
                question = .restart(kernels: kernels, terminals: terminals)
            }
            guard await ask(stale, question) else { return }
            // The question may have stood for minutes.
            let running = await kernelList(stale)?.count
            let open = await terminalCount(stale)
            if RestartConsent.covers(shown: kernels, now: running),
               RestartConsent.covers(shown: terminals, now: open) {
                break
            }
            guard let current = await stillStale(
                stale, owed: owed)
            else { return }
            stale = current
            kernels = running
            terminals = open
        }
        await restartFully(stale, owed: owed)
    }

    /// Whether a yes covers ending the terminals open now, asking until one
    /// does or the answer is `Later`.
    private func confirmEndTerminals(
        _ stale: StaleBackgroundServer, terminals: Int?,
        owed: OwedRestarts
    ) async -> Bool {
        var stale = stale
        var terminals = terminals
        while !consent(for: stale).covers(terminals: terminals) {
            guard await ask(stale, .endsTerminals(terminals)) else { return false }
            var yes = consent(for: stale)
            yes.terminals = terminals
            consent = yes
            // The question may have stood for minutes.
            terminals = await terminalCount(stale)
            if !yes.covers(terminals: terminals) {
                guard let current = await stillStale(
                    stale, owed: owed)
                else { return false }
                stale = current
            }
        }
        return true
    }

    private func consent(for stale: StaleBackgroundServer) -> RestartConsent {
        if let consent, consent.process == stale.process { return consent }
        return RestartConsent(process: stale.process)
    }

    /// Drops what was said and heard about a process.
    private func forgetAnswers() {
        consent = nil
        startProblem = nil
    }

    /// `stale` as a check reads it now; nil when it isn't the one to restart
    /// any more.
    private func stillStale(
        _ stale: StaleBackgroundServer, owed: OwedRestarts
    ) async -> StaleBackgroundServer? {
        let answer = await world.staleBackgroundServer(
            wantsKernelProviders: owed.wantsKernelProviders, settingsWritten: owed.settingsWritten)
        if let current = answer.stale, current.process == stale.process, world.isBackgroundServerEnabled {
            return current
        }
        notRestarted(stale, answer, owed: owed)
        return nil
    }

    /// Whether `stale`'s process is still the one to restart, asked when a
    /// queued restart's turn comes.
    private func recheck(
        _ stale: StaleBackgroundServer, owed: OwedRestarts, into recheck: Recheck
    ) -> @MainActor () async -> Bool {
        let world = world
        return {
            // Asked as the first check was, whatever is owed by now.
            let answer = await world.staleBackgroundServer(
                wantsKernelProviders: owed.wantsKernelProviders,
                settingsWritten: owed.settingsWritten)
            recheck.answer = answer
            return answer.stale?.process == stale.process && world.isBackgroundServerEnabled
        }
    }

    /// The recheck said not to restart `stale`.
    private func notRestarted(
        _ stale: StaleBackgroundServer, _ answer: StaleBackgroundServerCheck, owed: OwedRestarts
    ) {
        switch answer {
        case .unknown:
            // No check may come by itself. The delay keeps this from going
            // round without end.
            tryLater(stale.process)
            return
        case .notStale(_, let hasKernelProvidersSocket, _):
            if hasKernelProvidersSocket { providerRestart.settle(ifWrites: owed.providerWrites) }
        case .stale:
            // Another process or `started`, or the server was turned off:
            // the check that follows handles it.
            break
        }
        refresh()
    }

    private func restartFully(
        _ stale: StaleBackgroundServer, owed: OwedRestarts
    ) async {
        guard world.isBackgroundServerEnabled, let restartBackgroundServer else { return }
        let answered = Recheck()
        let restarted = await restartBackgroundServer(
            recheck(stale, owed: owed, into: answered))
        // False without the recheck: a restart already queued covers this one
        // (or the server is off).
        if !restarted, let answer = answered.answer {
            notRestarted(stale, answer, owed: owed)
            return
        }
        forgetAnswers()
        attempted(owed)
        refresh()
    }

    private func restartInPlace(
        _ stale: StaleBackgroundServer, endKernels: Bool,
        owed: OwedRestarts
    ) async {
        guard world.isBackgroundServerEnabled, let restartBackgroundServerInPlace else { return }
        let answered = Recheck()
        let outcome = await restartBackgroundServerInPlace(
            recheck(stale, owed: owed, into: answered),
            { [weak self] in
                // The server as read at its turn: its URL and token.
                await self?.askServerToRestart(answered.answer?.stale ?? stale, endKernels: endKernels)
                    ?? .skipped
            })
        let server = answered.answer?.stale ?? stale
        switch outcome {
        case .restarted:
            // The same pid is now another server.
            handledStale.remove(server.process)
            restartedInPlace.insert(server.pid)
            forgetAnswers()
            settled(owed)
            announceRestartedInPlace(server.pid)
            refresh()
        case .lost:
            handledStale.remove(server.process)
            forgetAnswers()
            attempted(owed)
            refresh()
        case .notBack:
            // No further restart of it by itself.
            notBack = server.process
            notBackUnseen = true
            forgetAnswers()
            attempted(owed)
            refresh()
        case .later:
            tryLater(server.process)
        case .wouldEnd(let count) where !endKernels:
            // `end_kernels` covers any number, so it is sent only straight
            // after an answer the yes covers.
            if consent(for: server).covers(kernels: count) {
                await restartInPlace(
                    server, endKernels: true, owed: owed)
                return
            }
            guard await ask(server, .endsKernels(count)) else { return }
            var yes = consent(for: server)
            yes.kernels = count
            consent = yes
            // The question may have stood for minutes: terminals are read
            // again, and the server says again what would end.
            let terminals = await terminalCount(server)
            guard await confirmEndTerminals(
                server, terminals: terminals, owed: owed)
            else { return }
            await restartInPlace(
                server, endKernels: false, owed: owed)
        case .unstartable(let problem):
            startProblem = (server.process, problem)
            guard let current = await stillStale(
                server, owed: owed)
            else { return }
            let kernels = await kernelList(current)?.count
            let terminals = await terminalCount(current)
            await askThenRestartFully(
                current, kernels: kernels, terminals: terminals, owed: owed)
        case .refused, .wouldEnd:
            guard let current = await stillStale(
                server, owed: owed)
            else { return }
            await act(
                on: current, restartsInPlace: false, owed: owed)
        case .skipped:
            if let answer = answered.answer {
                notRestarted(stale, answer, owed: owed)
            }
        case .covered:
            forgetAnswers()
            attempted(owed)
            refresh()
        }
    }

    /// The request, and after a 202 the wait for the new server: the same pid
    /// with another `ganymede_started`. No process means it was lost.
    private func askServerToRestart(
        _ stale: StaleBackgroundServer, endKernels: Bool
    ) async -> RestartInPlaceOutcome {
        switch await postRestart(stale, endKernels) {
        case .busy, .restarting:
            return .later
        case .wouldEnd(let count):
            return .wouldEnd(count)
        case .unstartable(let problem):
            NSLog("Ganymede: the new background server reported a problem starting: %@", problem)
            return .unstartable(problem)
        case .refused(let why):
            NSLog("Ganymede: the background server did not restart in place: %@", why)
            return .refused
        case .accepted:
            break
        }
        return await BackgroundServerRestartWait.outcome(
            after: stale.started,
            serverStart: { world.serverStart(pid: stale.pid) },
            poll: restartPoll,
            limit: restartLimit)
    }

    // MARK: Trying again

    /// A busy server, or a check that couldn't tell: the process is
    /// forgotten, so any check may try it again, and one retry is made in
    /// `retryDelay`.
    private func tryLater(_ process: BackgroundServerProcess) {
        handledStale.remove(process)
        scheduleRetry(for: process)
    }

    private func scheduleRetry(for process: BackgroundServerProcess?) {
        waiting = process
        guard retry == nil else { return }
        retriesStarted += 1
        retry = Task { [weak self, retryDelay] in
            try? await Task.sleep(for: retryDelay)
            guard !Task.isCancelled, let self else { return }
            self.retry = nil
            if let waiting = self.waiting {
                self.handledStale.remove(waiting)
            } else {
                self.unknownRetried = true
            }
            self.refresh()
        }
    }

    /// Drops the pending retry: nothing waits any more, or the app is quitting.
    func endRetry() {
        retry?.cancel()
        retry = nil
        waiting = nil
    }

    // MARK: Trust

    /// A verified server's process ended (#883): what it served isn't this
    /// Mac's own any more, so its windows are machines' from now on, and
    /// the runtime directory is read again for a server that took its place.
    func processExited(id: String, pid: Int32) {
        guard servers.server(id)?.pid == pid else { return }
        servers = servers.removing(id)
        let hadVerified = verifiedServers.contains { $0.pid == pid }
        if hadVerified {
            verifiedServers.removeAll { $0.pid == pid }
            onVerifiedServersChanged?(verifiedServers)
        }
        watchProcesses()
        onServersChanged?()
        refresh()
    }

    /// A verified background server advertising `kernel_providers_socket`
    /// exited (#941): drop it from `verifiedServers` so its provider socket
    /// disconnects immediately, then re-scan for a restarted server.
    func verifiedProcessExited(pid: Int32) {
        guard verifiedServers.contains(where: { $0.pid == pid }) else { return }
        verifiedServers.removeAll { $0.pid == pid }
        watchProcesses()
        onVerifiedServersChanged?(verifiedServers)
        refresh()
    }

    /// A remote's server isn't the one the check verified any more (#883):
    /// it was saved with another address or token, which is another server
    /// the app would send its token to. Its trust goes before the mount is
    /// made again, so nothing answers for the server that is gone.
    func forget(_ id: String) {
        guard servers.server(id) != nil || servers.failure(for: .machine(id)) != nil else { return }
        servers = servers.removing(id)
        watchProcesses()
    }

    /// The app's server stopped, so nothing is mounted and nothing the
    /// check verified is a place any more (#883): the trust goes with the
    /// mounts, as do the watches that kept it, and what a check that is out
    /// finds is dropped. `AppModel` calls this from `stopServer`,
    /// `stopForQuit`, a restart's `start()` and `syncMachines`' no-server
    /// path.
    func stopTrust() {
        if servers != ThisMacServers() { servers = ThisMacServers() }
        let hadVerified = !verifiedServers.isEmpty
        if hadVerified { verifiedServers = [] }
        if lastScan != ThisMacScanResult() { lastScan = ThisMacScanResult() }
        generation += 1
        watchProcesses()
        stopRuntimeWatch()
        pending = false
        if hadVerified { onVerifiedServersChanged?([]) }
    }

    // MARK: Watching

    /// Watches the verified servers' processes (#883, #941), each from scratch.
    private func watchProcesses() {
        for watch in processes.values { watch.cancel() }
        processes.removeAll()
        var watchedPids: Set<Int32> = []
        for (id, server) in servers.byID where server.pid > 0 {
            watchedPids.insert(server.pid)
            processes[id] = world.watch(pid: server.pid) { [weak self] in
                self?.processExited(id: id, pid: server.pid)
            }
        }
        for server in verifiedServers where server.pid > 0 && server.kernelProvidersSocket != nil {
            guard watchedPids.insert(server.pid).inserted else { continue }
            processes["provider:\(server.pid)"] = world.watch(pid: server.pid) { [weak self] in
                self?.verifiedProcessExited(pid: server.pid)
            }
        }
    }

    /// Watches the Jupyter runtime directory (#883): a server that starts
    /// or stops writes or removes its info file there, so the check reads
    /// it again rather than waiting for a window to.
    private func watchRuntimeDirectory() {
        guard runtime == nil else { return }
        infoFiles = world.infoFileDates()
        runtime = world.watchRuntimeDirectory { [weak self] in self?.runtimeChanged() }
    }

    /// A write in the runtime directory: after the writes that come with it
    /// (a file written, then renamed into place), a check — when the
    /// `jpserver-*.json` files or their dates changed. A kernel's own
    /// `kernel-*.json` write is no change, so a kernel running sends none.
    private func runtimeChanged() {
        debouncing?.cancel()
        debouncing = Task { [weak self, world] in
            try? await Task.sleep(for: world.debounce)
            guard !Task.isCancelled, let self else { return }
            let dates = world.infoFileDates()
            guard dates != self.infoFiles else { return }
            self.infoFiles = dates
            self.refresh()
        }
    }

    private func stopRuntimeWatch() {
        runtime?.cancel()
        runtime = nil
        infoFiles = [:]
        debouncing?.cancel()
        debouncing = nil
    }
}

/// The alert that asks whether to restart a stale background server that may
/// have something to lose (#1424).
enum StaleServerPrompt {
    static func title(for stale: StaleBackgroundServer) -> String {
        switch stale.reason {
        case .versionChanged, .helperReplaced:
            "Restart the background server to finish updating?"
        case .kernelProvidersOff:
            "Restart the background server to offer the in-app kernels?"
        case .settingsChanged:
            "Restart the background server to use the new MCP settings?"
        }
    }
    static let restartButton = "Restart Now"
    static let laterButton = "Later"

    /// The alert's text.
    static func message(for stale: StaleBackgroundServer, _ question: StaleServerQuestion) -> String {
        let why: String
        switch stale.reason {
        case .versionChanged:
            why = "The background server is still running Ganymede \(stale.runningVersion) from before the update."
        case .helperReplaced:
            why = "The background server is still running an earlier build from before the update."
        case .kernelProvidersOff:
            why = "The background server started before Ganymede turned on the in-app kernels "
                + "(TypeScript and Python) in ganymede.toml."
        case .settingsChanged:
            why = "The background server still uses earlier settings."
        }
        let rest: [String]
        switch question {
        case .restart(let kernels, let terminals):
            rest = ServerRestartText.losses(kernels: kernels, terminals: terminals) + [ServerRestartText.saved]
        case .restartMayNotStart(let kernels, let terminals, let problem):
            rest = ServerRestartText.mayNotStart(kernels: kernels, terminals: terminals, problem: problem)
        case .endsTerminals(let terminals):
            rest = ServerRestartText.endsTerminals(terminals)
        case .endsKernels(let count):
            rest = ServerRestartText.endsKernels(count)
        }
        return ([why] + rest).joined(separator: " ")
    }

    /// Shows the alert and answers whether to restart now. UI tests answer
    /// `Later` without showing it.
    @MainActor
    static func ask(_ stale: StaleBackgroundServer, _ question: StaleServerQuestion) -> Bool {
        if UITestHarness.isActive { return false }
        return alert(for: stale, question).runModal() == .alertFirstButtonReturn
    }

    /// The first button restarts. It is the default except when the new
    /// version may not start.
    @MainActor
    static func alert(for stale: StaleBackgroundServer, _ question: StaleServerQuestion) -> NSAlert {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = title(for: stale)
        alert.informativeText = message(for: stale, question)
        let restart = alert.addButton(withTitle: restartButton)
        let later = alert.addButton(withTitle: laterButton)
        if case .restartMayNotStart = question {
            restart.keyEquivalent = ""
            later.keyEquivalent = "\r"
        }
        return alert
    }
}
#endif
