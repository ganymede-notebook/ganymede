#if os(macOS)
import Darwin
import Foundation

/// Reads `launchctl print gui/<uid>/<label>` (#1424).
enum LaunchctlPrint {
    /// The job's running process: the first line whose trimmed text is
    /// `pid = <digits>`, as the job's own lines come before any nested
    /// dictionary's. Nil when there is no such line (the job is loaded but
    /// not running, or launchctl said `Could not find service`), or when it
    /// names pid 0. Nothing else is read: the output of a bundled
    /// (`SMAppService`) job may have no `program =` line, only `program
    /// identifier = Contents/Helpers/ganymede (mode: 2)`.
    static func pid(from output: String) -> Int32? {
        let prefix = "pid = "
        for line in output.split(whereSeparator: \.isNewline) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix(prefix) else { continue }
            let value = trimmed.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces)
            guard !value.isEmpty, value.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { continue }
            if let parsed = Int32(value), parsed > 0 { return parsed }
            return nil
        }
        return nil
    }
}

/// What `launchctl print` said about the background server's job (#1441).
enum BackgroundServerJobState: Equatable, Sendable {
    /// `launchctl` completed and named the job's process.
    case running(pid: Int32)
    /// `launchctl` completed with status 0 and named no process, or with 113
    /// (`Could not find service`): the job is loaded with no process, or is
    /// not loaded.
    case notRunning
    /// `launchctl` couldn't run, timed out, was killed by a signal, or
    /// exited with a status other than 0 or 113: nothing is known.
    case unknown

    /// `launchctl print` exits 113 when the service isn't loaded, the normal
    /// not-loaded case.
    static let serviceNotFoundStatus: Int32 = 113

    /// The state a completed `launchctl print` run gives: status 0 reads the
    /// output; 113 is `.notRunning`; any other status, or a termination by
    /// signal, is `.unknown` (it says nothing about the job).
    init(exitStatus: Int32, reason: Process.TerminationReason, output: String) {
        guard reason == .exit else {
            self = .unknown
            return
        }
        switch exitStatus {
        case 0: self.init(launchctlOutput: output)
        case Self.serviceNotFoundStatus: self = .notRunning
        default: self = .unknown
        }
    }

    /// The state a successful `launchctl print` run's output gives.
    init(launchctlOutput output: String) {
        if let pid = LaunchctlPrint.pid(from: output) {
            self = .running(pid: pid)
        } else {
            self = .notRunning
        }
    }
}

/// What the background server's launchd job says about whether the running
/// process predates the installed app (#1424), behind a protocol so tests
/// answer without launchd or processes.
protocol BackgroundServerJobProbe: Sendable {
    /// The process launchd runs the background server job as, or that it runs
    /// none (`launchctl` exited 0 or 113), or that it couldn't be asked
    /// (`.unknown`: `launchctl` failed to run, timed out, was killed by a
    /// signal or exited with another status). Blocks (runs
    /// `launchctl`): call it off the main thread.
    func jobState() -> BackgroundServerJobState
    /// The path `pid` was launched from (`KERN_PROCARGS2`, standardized and
    /// symlink-resolved), or nil when it can't be read.
    func launchedPath(of pid: Int32) -> String?
    /// The path of the file `pid` runs now (`proc_pidpath`, standardized and
    /// symlink-resolved), or nil when the system can't give one: the file
    /// was unlinked.
    func livePath(of pid: Int32) -> String?
}

/// The system's answers: `launchctl print`, `KERN_PROCARGS2` and
/// `proc_pidpath`.
struct SystemBackgroundServerJobProbe: BackgroundServerJobProbe {
    /// How long `launchctl print` may run.
    var timeout: TimeInterval = 2
    /// The program that prints the job; tests substitute their own.
    var executable = URL(fileURLWithPath: "/bin/launchctl")
    /// Its arguments; nil means `print gui/<uid>/<label>`.
    var arguments: [String]? = nil

    func jobState() -> BackgroundServerJobState {
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments ?? ["print", "gui/\(getuid())/\(BackgroundServer.label)"]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        do {
            try process.run()
        } catch {
            return .unknown
        }
        // Read while it runs, so a full pipe can't stall it until the timeout.
        let collected = Collected()
        let reading = DispatchGroup()
        DispatchQueue.global().async(group: reading) {
            collected.set(output.fileHandleForReading.readDataToEndOfFile())
        }
        if exited.wait(timeout: .now() + timeout) == .timedOut {
            process.terminate()
            _ = reading.wait(timeout: .now() + 1)
            return .unknown
        }
        reading.wait()
        return BackgroundServerJobState(
            exitStatus: process.terminationStatus, reason: process.terminationReason,
            output: String(decoding: collected.get(), as: UTF8.self))
    }

    /// Bytes read on another thread.
    private final class Collected: @unchecked Sendable {
        private let lock = NSLock()
        private var data = Data()
        func set(_ value: Data) { lock.withLock { data = value } }
        func get() -> Data { lock.withLock { data } }
    }

    func launchedPath(of pid: Int32) -> String? {
        guard pid > 0 else { return nil }
        return SystemThisMacProbe.launchedPath(pid)
    }

    func livePath(of pid: Int32) -> String? {
        guard pid > 0 else { return nil }
        return SystemThisMacProbe.pidPath(pid)
    }
}

/// A live loopback server that could be the background server job's process
/// (#1424).
struct BackgroundServerStaleCandidate: Equatable, Sendable {
    var pid: Int32
    var url: URL
    var token: String
    var root: URL
    var version: String
    /// Whether its info file names a `kernel_providers_socket`.
    var hasKernelProvidersSocket: Bool
    /// Whether its info file says it can restart in place (ganymede#1308).
    var restartsInPlace = false
    /// Its info file's `ganymede_started`: another one for the same pid is
    /// the server after a restart in place.
    var started: String? = nil
}

/// The background server's process when it predates the installed app
/// (#1424), or the setting that opens its kernel provider socket
/// (ganymede#1302).
struct StaleBackgroundServer: Equatable, Sendable {
    enum Reason: Equatable, Sendable {
        /// The server's version differs from the bundled tool's.
        case versionChanged
        /// Same version, but the process no longer runs the file at the
        /// bundled tool's path: an update or rebuild moved it aside or
        /// replaced it.
        case helperReplaced
        /// The process is current but started before the MCP settings were
        /// written (ganymede#1343).
        case settingsChanged
        /// The process is current but has no kernel provider socket, and the
        /// app has just turned `[kernel_providers]` on (ganymede#1302).
        case kernelProvidersOff
    }

    var pid: Int32
    var url: URL
    var token: String
    var root: URL
    var runningVersion: String
    var bundledVersion: String?
    var reason: Reason
    var restartsInPlace = false
    var started: String? = nil

    /// The menu bar's restart item: `Restart to Update (v0.20.0 → v0.21.0)`,
    /// or `Restart to Update` when the versions don't tell the person
    /// anything.
    var restartTitle: String {
        switch reason {
        case .versionChanged:
            if let bundledVersion, !bundledVersion.isEmpty {
                return "Restart to Update (v\(runningVersion) → v\(bundledVersion))"
            }
            return "Restart to Update"
        case .helperReplaced:
            return "Restart to Update"
        // The menu bar's own scan never gives these reasons.
        case .settingsChanged, .kernelProvidersOff:
            return "Restart Server"
        }
    }
}

/// The answer to "is the background server stale?" (#1441): a check that
/// couldn't tell is not the same as one that found it current.
enum StaleBackgroundServerCheck: Equatable, Sendable {
    case stale(StaleBackgroundServer)
    /// A completed check: launchd named this job pid (or none) and the
    /// process isn't stale. `hasKernelProvidersSocket` when the job's info
    /// file was read and names a provider socket (ganymede#1302).
    /// `started` is that file's `ganymede_started`.
    case notStale(jobPID: Int32?, hasKernelProvidersSocket: Bool = false, started: String? = nil)
    /// Couldn't tell: `launchctl` failed or timed out, the job's info file
    /// or live server didn't pass, or its launched path couldn't be read.
    case unknown

    var stale: StaleBackgroundServer? {
        if case .stale(let server) = self { return server }
        return nil
    }
}

/// Whether the background server job's process is stale (#1424): launchd,
/// not the process's path or signature, names the job's process, since after
/// an app update the old process fails those checks.
enum BackgroundServerStaleness {
    /// Nil unless the job is this app's own helper: `hasTeam` (an unsigned or
    /// ad-hoc build never acts), `helperPath` is not empty, `jobPID` is among
    /// `candidates`' pids, and the process was launched from
    /// `helperPath` (another copy of the app, or a build elsewhere, never
    /// matches). Then `.versionChanged` when `bundledVersion` is known and
    /// differs from the candidate's, else `.helperReplaced` when the file the
    /// process runs now is not at `helperPath` (`livePath` differs or is nil:
    /// the update or rebuild moved the old binary aside or unlinked it),
    /// else `.settingsChanged` when `settingsWritten` is set and the candidate
    /// didn't start after it, else `.kernelProvidersOff` when
    /// `wantsKernelProviders` and the candidate has no provider socket, else
    /// nil. An unknown bundled version
    /// never makes a server stale by itself.
    static func evaluate(
        jobPID: Int32?,
        candidates: [BackgroundServerStaleCandidate],
        bundledVersion: String?,
        helperPath: String?,
        hasTeam: Bool,
        launchedPath: String?,
        livePath: String?,
        wantsKernelProviders: Bool,
        settingsWritten: Date?
    ) -> StaleBackgroundServer? {
        guard hasTeam, let helperPath, !helperPath.isEmpty,
              let jobPID, let candidate = candidates.first(where: { $0.pid == jobPID }),
              launchedPath == helperPath
        else { return nil }
        let running = candidate.version.trimmingCharacters(in: .whitespacesAndNewlines)
        let bundled = bundledVersion?.trimmingCharacters(in: .whitespacesAndNewlines)
        let reason: StaleBackgroundServer.Reason
        if let bundled, !bundled.isEmpty, bundled != running {
            reason = .versionChanged
        } else if livePath != helperPath {
            reason = .helperReplaced
        } else if let settingsWritten, !hasRead(settingsWritten, started: candidate.started) {
            reason = .settingsChanged
        } else if wantsKernelProviders, !candidate.hasKernelProvidersSocket {
            reason = .kernelProvidersOff
        } else {
            return nil
        }
        return StaleBackgroundServer(
            pid: candidate.pid, url: candidate.url, token: candidate.token, root: candidate.root,
            runningVersion: running,
            bundledVersion: (bundled?.isEmpty == false) ? bundled : nil,
            reason: reason,
            restartsInPlace: candidate.restartsInPlace,
            started: candidate.started)
    }

    /// Whether a server with this `ganymede_started` started after `written`,
    /// and so read it. False with none, or one that can't be read.
    static func hasRead(_ written: Date, started: String?) -> Bool {
        guard let started, let date = startDate(started) else { return false }
        return date >= written
    }

    /// `ganymede_started` as the server writes it, `2026-01-02T03:04:05.123456Z`,
    /// with any number of fraction digits or none.
    static func startDate(_ value: String) -> Date? {
        var text = value
        var fraction = 0.0
        if let dot = text.firstIndex(of: ".") {
            let digits = text[text.index(after: dot)...].prefix { ("0"..."9").contains($0) }
            guard let parsed = Double("0." + String(digits)), !digits.isEmpty else { return nil }
            fraction = parsed
            text.removeSubrange(dot..<digits.endIndex)
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)?.addingTimeInterval(fraction)
    }
}

/// One background server process (ganymede#1308): a restart in place keeps
/// the pid and gives it another `ganymede_started`.
struct BackgroundServerProcess: Hashable, Sendable {
    var pid: Int32
    var started: String?
}

extension StaleBackgroundServer {
    var process: BackgroundServerProcess { BackgroundServerProcess(pid: pid, started: started) }
    var endpoint: ServerEndpoint { ServerEndpoint(base: url, token: token) }
}

/// What the person has said yes to losing when a process restarts in place
/// (ganymede#1308), by what the questions showed.
struct RestartConsent: Equatable, Sendable {
    var process: BackgroundServerProcess
    /// Terminals to end; nil when the question couldn't count them.
    var terminals: Int? = 0
    /// Kernels that can't be kept; nil with no yes about kernels.
    var kernels: Int?

    /// Whether a question that showed `shown` covers losing `now`; nil is a
    /// count that couldn't be listed. An unknown number shown covers any.
    static func covers(shown: Int?, now: Int?) -> Bool {
        if now == 0 { return true }
        guard let shown else { return true }
        guard let now else { return false }
        return now <= shown
    }

    func covers(terminals now: Int?) -> Bool { Self.covers(shown: terminals, now: now) }

    /// `end_kernels` needs a yes about kernels, whatever the count.
    func covers(kernels now: Int) -> Bool { kernels.map { now <= $0 } ?? false }
}

/// The kernels a stale background server lists (ganymede#1308).
struct StaleServerKernels: Equatable, Sendable {
    var count: Int
    /// One is running a cell, starting or restarting.
    var busy: Bool
}

/// What the app does with a stale background server (#1424, ganymede#1308).
enum StaleServerAction: Equatable, Sendable {
    /// Restart it fully now: no kernel and no terminal to lose.
    case restart
    /// Restart it in place now: its kernels are kept and no terminal is open.
    case restartInPlace
    /// Try again later: a kernel is busy, so it can't restart in place.
    case wait
    /// Ask first, then restart in place: terminals end with it.
    case askEndTerminals
    /// Ask first, then restart fully: it can't restart in place.
    case ask

    /// `kernels` and `terminals` are nil when they couldn't be listed.
    static func decide(
        kernels: StaleServerKernels?, terminals: Int?, restartsInPlace: Bool
    ) -> StaleServerAction {
        // A full restart also picks up a changed LaunchAgent plist.
        if kernels?.count == 0, terminals == 0 { return .restart }
        guard restartsInPlace else { return .ask }
        if kernels?.busy == true { return .wait }
        return terminals == 0 ? .restartInPlace : .askEndTerminals
    }
}

/// What the background server's process is while a restart in place is
/// waited for (ganymede#1308).
enum BackgroundServerStart: Equatable, Sendable {
    /// The process ended.
    case gone
    /// It runs; `started` is its info file's `ganymede_started`, nil when the
    /// file can't be read or has none.
    case running(started: String?)
}

/// What `POST /api/server/restart` answered (ganymede#1308).
enum RestartInPlaceAnswer: Equatable, Sendable {
    /// 202: the restart follows.
    case accepted
    /// 409 `busy`: a kernel is running a cell.
    case busy
    /// 409 `restarting`: another restart is under way.
    case restarting
    /// 409 `would_end`: this many kernels can't be kept.
    case wouldEnd(Int)
    /// 422: the new program can't take over; its message, without the token.
    case unstartable(String)
    /// Any other answer, or none; the text is for the log.
    case refused(String)
}

/// How a restart in place went (ganymede#1308).
enum RestartInPlaceOutcome: Equatable, Sendable {
    /// The server is back.
    case restarted
    /// Accepted, but the process ended, and its kernels with it.
    case lost
    /// Accepted, but the server didn't come back in time.
    case notBack
    case later
    case wouldEnd(Int)
    /// The new program reported a problem starting.
    case unstartable(String)
    /// Refused, or no answer: a full restart is what is left.
    case refused
    /// Not needed any more when its turn came.
    case skipped
    /// The server is off, or another restart is waiting.
    case covered
}
#endif
