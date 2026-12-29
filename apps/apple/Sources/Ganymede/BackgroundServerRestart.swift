#if os(macOS)
import Foundation

// What the app and the menu bar helper both need to restart the background
// server (#1424, ganymede#1308, ganymede#1343): its kernels and terminals,
// the request to restart in place, the wait for the new server, and what a
// restart says it ends.

/// Refuses every redirect, so a request's token goes only to the URL it was
/// made for.
final class RefuseRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// The kernels of a background server. The endpoint is a trusted loopback
/// address: `MenuBarServerDiscovery` checked it before naming the server.
enum StaleBackgroundServerKernels {
    /// A request's answer: the body and the HTTP status.
    typealias Transport = @Sendable (URLRequest) async throws -> (Data, Int)

    static let send: Transport = { request in
        let (data, response) = try await URLSession.shared.data(for: request, delegate: RefuseRedirects())
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http.statusCode)
    }

    /// The kernels the server lists at `GET /api/kernels`, with the token it
    /// wrote in its info file; nil on any error (no answer, not a 2xx, not a
    /// JSON array).
    nonisolated static func list(
        at endpoint: ServerEndpoint, transport: Transport = StaleBackgroundServerKernels.send
    ) async -> StaleServerKernels? {
        var request = endpoint.request("api/kernels")
        request.timeoutInterval = 3
        do {
            let (data, status) = try await transport(request)
            return kernels(from: data, status: status)
        } catch {
            return nil
        }
    }

    /// The kernels in a `GET /api/kernels` answer, or nil when it isn't a 2xx
    /// with a JSON array.
    nonisolated static func kernels(from data: Data, status: Int) -> StaleServerKernels? {
        guard (200..<300).contains(status),
              let list = try? JSONSerialization.jsonObject(with: data) as? [Any]
        else { return nil }
        let busy = list.contains { kernel in
            let state = (kernel as? [String: Any])?["execution_state"] as? String
            return ["busy", "starting", "restarting"].contains(state ?? "")
        }
        return StaleServerKernels(count: list.count, busy: busy)
    }
}

/// The terminals open on a background server (ganymede#1304).
enum StaleBackgroundServerTerminals {
    /// How many `GET /api/terminals` lists; 0 on a 404, which is terminals
    /// turned off; nil on any error.
    nonisolated static func count(
        at endpoint: ServerEndpoint,
        transport: StaleBackgroundServerKernels.Transport = StaleBackgroundServerKernels.send
    ) async -> Int? {
        var request = endpoint.request("api/terminals")
        request.timeoutInterval = 3
        do {
            let (data, status) = try await transport(request)
            if status == 404 { return 0 }
            guard (200..<300).contains(status),
                  let list = try? JSONSerialization.jsonObject(with: data) as? [Any]
            else { return nil }
            return list.count
        } catch {
            return nil
        }
    }
}

/// `POST /api/server/restart` (ganymede#1308).
enum StaleBackgroundServerRestart {
    nonisolated static func post(
        at endpoint: ServerEndpoint, endKernels: Bool,
        transport: StaleBackgroundServerKernels.Transport = StaleBackgroundServerKernels.send
    ) async -> RestartInPlaceAnswer {
        var request = endpoint.request("api/server/restart", method: "POST")
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data((endKernels ? #"{"end_kernels":true}"# : "{}").utf8)
        // With auth off the server wants an XSRF cookie and the same value in
        // a header, as `ganymede restart` sends.
        if endpoint.token.isEmpty {
            let xsrf = UUID().uuidString
            request.httpShouldHandleCookies = false
            request.setValue("_xsrf=\(xsrf)", forHTTPHeaderField: "Cookie")
            request.setValue(xsrf, forHTTPHeaderField: "X-XSRFToken")
        }
        do {
            let (data, status) = try await transport(request)
            return answer(from: data, status: status, token: endpoint.token)
        } catch {
            return .refused("no answer: \(error.localizedDescription)")
        }
    }

    nonisolated static func answer(from data: Data, status: Int, token: String) -> RestartInPlaceAnswer {
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        if status == 202 { return .accepted }
        var message = body?["message"] as? String
        if !token.isEmpty { message = message?.replacingOccurrences(of: token, with: "***") }
        if status == 422 { return .unstartable(message ?? "") }
        if status == 409 {
            switch body?["reason"] as? String {
            case "busy":
                return .busy
            case "restarting":
                return .restarting
            case "would_end":
                return .wouldEnd((body?["kernels"] as? [Any])?.count ?? 0)
            default:
                break
            }
        }
        var why = "status \(status)"
        if let message { why += ": " + message }
        return .refused(why)
    }
}

/// The wait after a restart in place was accepted.
enum BackgroundServerRestartWait {
    /// Looks every `poll` until the process is gone (`.lost`), runs with a
    /// `started` other than `before` (`.restarted`), or `limit` has passed
    /// (`.notBack`).
    @MainActor
    static func outcome(
        after before: String?,
        serverStart: @MainActor () -> BackgroundServerStart,
        poll: Duration,
        limit: Duration
    ) async -> RestartInPlaceOutcome {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: limit)
        while true {
            switch serverStart() {
            case .gone:
                return .lost
            case .running(let started):
                if let started, started != before { return .restarted }
            }
            if clock.now >= deadline { return .notBack }
            try? await Task.sleep(for: poll)
        }
    }
}

/// What the app asks about a stale background server (ganymede#1308).
enum StaleServerQuestion: Equatable, Sendable {
    /// A full restart: kernels and terminals end. Nil when they couldn't be
    /// listed.
    case restart(kernels: Int?, terminals: Int?)
    /// A full restart after the new version reported `problem` starting.
    case restartMayNotStart(kernels: Int?, terminals: Int?, problem: String)
    /// A restart in place: terminals end and the kernels that can be kept run on.
    case endsTerminals(Int?)
    /// A restart in place that can't keep this many kernels.
    case endsKernels(Int)
}

/// The sentences about what a restart ends and how one went, shared by the
/// app's alert, the menu bar's and Settings.
enum ServerRestartText {
    static let saved = "Saved notebooks are not affected."

    static let notBack = "The background server didn’t come back within 60 seconds of restarting. "
        + "See ~/Library/Logs/Ganymede/server.log."
    static let lost = "The background server ended while restarting. Its kernels were lost. "
        + "See ~/Library/Logs/Ganymede/server.log."

    /// What a full restart ends.
    static func losses(kernels: Int?, terminals: Int?) -> [String] {
        var parts: [String] = []
        switch kernels {
        case nil:
            parts.append("Kernels may be running on it; restarting stops them and clears their variables.")
        case 0?:
            break
        case 1?:
            parts.append("1 kernel is running on it; restarting stops it and clears its variables.")
        case let count?:
            parts.append("\(count) kernels are running on it; restarting stops them and clears their variables.")
        }
        if let sentence = Self.terminals(terminals) { parts.append(sentence) }
        return parts
    }

    /// Nil when no terminal is open.
    static func terminals(_ count: Int?) -> String? {
        switch count {
        case nil: "Terminals may be open on it; restarting ends them."
        case 0?: nil
        case 1?: "1 terminal is open on it; restarting ends it."
        case let count?: "\(count) terminals are open on it; restarting ends them."
        }
    }

    /// A message from the server as one line of at most 300 characters.
    static func oneLine(_ text: String) -> String {
        let line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return line.count > 300 ? String(line.prefix(299)) + "…" : line
    }

    /// Before a full restart after the new version reported `problem`.
    static func mayNotStart(kernels: Int?, terminals: Int?, problem: String) -> [String] {
        let quoted = oneLine(problem)
        let reported = quoted.isEmpty
            ? "The new version reported a problem starting."
            : "The new version reported a problem starting: “\(quoted)”."
        return [reported] + losses(kernels: kernels, terminals: terminals)
            + ["After the restart the server may not start until that is fixed.", saved]
    }

    /// Before a restart in place that ends terminals.
    static func endsTerminals(_ count: Int?) -> [String] {
        [terminals(count), "Kernels that can be kept keep running."].compactMap { $0 }
    }

    /// Before a restart in place that can't keep `count` kernels.
    static func endsKernels(_ count: Int) -> [String] {
        let lost = count == 1
            ? "1 kernel can’t be kept across the restart; restarting stops it and clears its variables."
            : "\(count) kernels can’t be kept across the restart; restarting stops them and clears their variables."
        return [lost, "Other kernels keep running.", saved]
    }
}

/// What the menu bar's **Restart Server** asks (ganymede#1343).
enum MenuBarRestartQuestion: Equatable, Sendable {
    case stale(StaleServerQuestion)
    /// A kernel is running a cell, so only a full restart is left now.
    case busy(kernels: Int?, terminals: Int?)

    static let title = "Restart Background Server?"
    static let restartButton = "Restart Server"
    static let cancelButton = "Cancel"

    var message: String {
        let parts: [String]
        switch self {
        case .busy(let kernels, let terminals):
            parts = ["A kernel on it is busy."]
                + ServerRestartText.losses(kernels: kernels, terminals: terminals)
                + ["To keep the kernels, cancel and restart when none is busy.", ServerRestartText.saved]
        case .stale(.restart(let kernels, let terminals)):
            parts = ServerRestartText.losses(kernels: kernels, terminals: terminals) + [ServerRestartText.saved]
        case .stale(.restartMayNotStart(let kernels, let terminals, let problem)):
            parts = ServerRestartText.mayNotStart(kernels: kernels, terminals: terminals, problem: problem)
        case .stale(.endsTerminals(let terminals)):
            parts = ServerRestartText.endsTerminals(terminals)
        case .stale(.endsKernels(let count)):
            parts = ServerRestartText.endsKernels(count)
        }
        return parts.joined(separator: " ")
    }

    /// Cancel is the default when the new version may not start.
    var defaultsToCancel: Bool {
        if case .stale(.restartMayNotStart(_, _, _)) = self { return true }
        return false
    }
}

/// The menu bar's **Restart Server** and **Restart to Update**
/// (ganymede#1343): in place where the server can, so its kernels are kept,
/// else fully. Without AppKit, so the tests answer for the server and the
/// person.
@MainActor
final class MenuBarServerRestart {
    enum Outcome: Equatable, Sendable {
        case restarted
        case cancelled
        case failed(String)
    }

    /// What a restart would end; nil where it couldn't be counted.
    private struct Losses {
        var kernels: StaleServerKernels?
        var terminals: Int?
        var isNothing: Bool { kernels?.count == 0 && terminals == 0 }
    }

    private enum Step {
        case done(Outcome)
        /// The server is another one than the question was about.
        case startOver
    }

    private let readServer: @MainActor () async -> RunningBackgroundServer?
    /// The server the last scan lists, for when none can be read.
    private let primaryEndpoint: @MainActor () -> ServerEndpoint?
    /// How many kernels the menu lists.
    private let listedKernels: @MainActor () -> Int
    private let kernelList: @MainActor (ServerEndpoint) async -> StaleServerKernels?
    private let terminalCount: @MainActor (ServerEndpoint) async -> Int?
    private let post: @MainActor (ServerEndpoint, _ endKernels: Bool) async -> RestartInPlaceAnswer
    private let serverStart: @MainActor (Int32) -> BackgroundServerStart
    private let ask: @MainActor (MenuBarRestartQuestion) -> Bool
    private let restartFully: @MainActor () async throws -> Void
    /// Whether the last scan lists the server as out of date after an update,
    /// as the menu item's title reads it.
    private let isUpdateReady: @MainActor () -> Bool
    /// Whether the background server's job runs, or may.
    private let isJobRunning: @MainActor () async -> Bool
    var restartPoll: Duration = .milliseconds(200)
    var restartLimit: Duration = .seconds(60)
    /// How long a restart someone else asked for is waited for before the
    /// request is made again: it may yet be refused.
    var underWayWait: Duration = .seconds(15)
    private(set) var isRunning = false
    /// The server the last run gave up waiting for.
    private(set) var notBack: BackgroundServerProcess?
    /// The process restarted in place. If it still has an update waiting,
    /// another restart in place wouldn't take it.
    private var restartedInPlace: Int32?

    init(
        readServer: @escaping @MainActor () async -> RunningBackgroundServer?,
        primaryEndpoint: @escaping @MainActor () -> ServerEndpoint?,
        listedKernels: @escaping @MainActor () -> Int,
        kernelList: @escaping @MainActor (ServerEndpoint) async -> StaleServerKernels?,
        terminalCount: @escaping @MainActor (ServerEndpoint) async -> Int?,
        post: @escaping @MainActor (ServerEndpoint, _ endKernels: Bool) async -> RestartInPlaceAnswer,
        serverStart: @escaping @MainActor (Int32) -> BackgroundServerStart,
        ask: @escaping @MainActor (MenuBarRestartQuestion) -> Bool,
        restartFully: @escaping @MainActor () async throws -> Void,
        isUpdateReady: @escaping @MainActor () -> Bool,
        isJobRunning: @escaping @MainActor () async -> Bool
    ) {
        self.readServer = readServer
        self.primaryEndpoint = primaryEndpoint
        self.listedKernels = listedKernels
        self.kernelList = kernelList
        self.terminalCount = terminalCount
        self.post = post
        self.serverStart = serverStart
        self.ask = ask
        self.restartFully = restartFully
        self.isUpdateReady = isUpdateReady
        self.isJobRunning = isJobRunning
    }

    /// `.cancelled` without doing anything while another run is under way.
    func run() async -> Outcome {
        guard !isRunning else { return .cancelled }
        isRunning = true
        defer { isRunning = false }
        notBack = nil
        while true {
            if case .done(let outcome) = await attempt() { return outcome }
        }
    }

    /// Whether the server the last run gave up on is gone or has restarted
    /// since; true once.
    func lateServerIsBack() -> Bool {
        guard let late = notBack else { return false }
        switch serverStart(late.pid) {
        case .gone:
            break
        case .running(let started):
            guard let started, started != late.started else { return false }
            restartedInPlace = late.pid
        }
        notBack = nil
        return true
    }

    private func attempt() async -> Step {
        let read = await readServer()
        let found = await losses(of: read)
        // With nothing to lose, a full restart also picks up a changed
        // LaunchAgent plist.
        guard let server = read, server.restartsInPlace, !found.isNothing,
              !needsFullForUpdate(server)
        else {
            return await fullAskingIfLost(read, found)
        }
        // A server that doesn't list its kernels isn't asked to restart: the
        // request could time out after 30 s, and the person be asked again.
        if found.kernels == nil {
            return await fullAskingIfLost(server, found, inPlaceOnceCounted: true)
        }
        if found.kernels?.busy == true {
            return await fullAfterBusy(server, found)
        }
        return await inPlace(server, terminals: found.terminals)
    }

    /// Whether `server` still has an update waiting after a restart in place.
    private func needsFullForUpdate(_ server: RunningBackgroundServer) -> Bool {
        server.pid == restartedInPlace && isUpdateReady()
    }

    private func losses(of server: RunningBackgroundServer?) async -> Losses {
        guard let endpoint = server?.endpoint ?? primaryEndpoint() else {
            // No server to ask: unknown if the menu lists kernels, or the
            // job may run one that couldn't be read.
            if listedKernels() == 0, !(await isJobRunning()) {
                return Losses(kernels: StaleServerKernels(count: 0, busy: false), terminals: 0)
            }
            return Losses(kernels: nil, terminals: nil)
        }
        let kernels = await kernelList(endpoint)
        let terminals = await terminalCount(endpoint)
        return Losses(kernels: kernels, terminals: terminals)
    }

    private func isSame(_ server: RunningBackgroundServer?) async -> Bool {
        let now = await readServer()
        return now?.process == server?.process
    }

    private func fullAskingIfLost(
        _ server: RunningBackgroundServer?, _ found: Losses, inPlaceOnceCounted: Bool = false
    ) async -> Step {
        if found.isNothing { return .done(await full()) }
        return await fullAfterQuestion(server, found, inPlaceOnceCounted: inPlaceOnceCounted) {
            .stale(.restart(kernels: $0.kernels?.count, terminals: $0.terminals))
        }
    }

    private func fullAfterBusy(_ server: RunningBackgroundServer, _ found: Losses) async -> Step {
        await fullAfterQuestion(server, found) {
            .busy(kernels: $0.kernels?.count, terminals: $0.terminals)
        }
    }

    /// Asks, and again if by the yes more would be lost than the question
    /// showed. `inPlaceOnceCounted`: when the server lists kernels by then,
    /// goes on in place to keep them, with what the yes covered.
    private func fullAfterQuestion(
        _ server: RunningBackgroundServer?, _ found: Losses, inPlaceOnceCounted: Bool = false,
        _ question: (Losses) -> MenuBarRestartQuestion
    ) async -> Step {
        var shown = found
        while true {
            guard ask(question(shown)) else { return .done(.cancelled) }
            // The question may have stood for minutes.
            let now = await losses(of: server)
            guard await isSame(server) else { return .startOver }
            if inPlaceOnceCounted, let server, !needsFullForUpdate(server),
               let kernels = now.kernels, kernels.count > 0 {
                if kernels.busy { return await fullAfterBusy(server, now) }
                // An uncounted question said that restarting stops the kernels.
                let consent = RestartConsent(
                    process: server.process, terminals: shown.terminals,
                    kernels: shown.kernels?.count ?? .max)
                return await inPlace(server, terminals: now.terminals, consent: consent)
            }
            if RestartConsent.covers(shown: shown.kernels?.count, now: now.kernels?.count),
               RestartConsent.covers(shown: shown.terminals, now: now.terminals) {
                return .done(await full())
            }
            shown = now
        }
    }

    private func inPlace(
        _ server: RunningBackgroundServer, terminals first: Int?, consent given: RestartConsent? = nil
    ) async -> Step {
        var consent = given ?? RestartConsent(process: server.process)
        var terminals = first
        var endKernels = false
        var underWay = 0
        while true {
            if !endKernels {
                while !consent.covers(terminals: terminals) {
                    guard ask(.stale(.endsTerminals(terminals))) else { return .done(.cancelled) }
                    consent.terminals = terminals
                    terminals = await terminalCount(server.endpoint)
                    guard await isSame(server) else { return .startOver }
                }
            }
            switch await post(server.endpoint, endKernels) {
            case .accepted:
                return .done(await wait(for: server))
            case .restarting:
                // Someone else's request, which may yet be refused.
                underWay += 1
                switch await outcome(of: server, within: underWayWait) {
                case .restarted: return .done(finished(server, .restarted))
                case .lost: return .done(finished(server, .lost))
                default: break
                }
                if underWay == 4 { return .done(finished(server, .notBack)) }
                terminals = await terminalCount(server.endpoint)
                guard await isSame(server) else { return .startOver }
                endKernels = false
            case .busy:
                let found = await losses(of: server)
                return await fullAfterBusy(server, found)
            case .wouldEnd(let count) where !endKernels:
                // `end_kernels` covers any number, so it is sent only straight
                // after an answer the yes covers.
                if consent.covers(kernels: count) {
                    endKernels = true
                    continue
                }
                guard ask(.stale(.endsKernels(count))) else { return .done(.cancelled) }
                consent.kernels = count
                terminals = await terminalCount(server.endpoint)
                guard await isSame(server) else { return .startOver }
            case .unstartable(let problem):
                let found = await losses(of: server)
                return await fullAfterQuestion(server, found) {
                    .stale(.restartMayNotStart(
                        kernels: $0.kernels?.count, terminals: $0.terminals, problem: problem))
                }
            case .refused, .wouldEnd:
                let found = await losses(of: server)
                return await fullAskingIfLost(server, found)
            }
        }
    }

    private func wait(for server: RunningBackgroundServer) async -> Outcome {
        finished(server, await outcome(of: server, within: restartLimit))
    }

    private func outcome(
        of server: RunningBackgroundServer, within limit: Duration
    ) async -> RestartInPlaceOutcome {
        await BackgroundServerRestartWait.outcome(
            after: server.started,
            serverStart: { serverStart(server.pid) },
            poll: restartPoll,
            limit: limit)
    }

    /// What a wait for `server` that ended in `outcome` comes to.
    private func finished(
        _ server: RunningBackgroundServer, _ outcome: RestartInPlaceOutcome
    ) -> Outcome {
        switch outcome {
        case .restarted:
            restartedInPlace = server.pid
            return .restarted
        case .lost:
            return .failed(ServerRestartText.lost)
        default:
            notBack = server.process
            return .failed(ServerRestartText.notBack)
        }
    }

    private func full() async -> Outcome {
        do {
            try await restartFully()
            return .restarted
        } catch {
            return .failed(error.localizedDescription)
        }
    }
}
#endif
