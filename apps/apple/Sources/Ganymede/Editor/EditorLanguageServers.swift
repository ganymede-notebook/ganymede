import Foundation
import WebKit

/// A place in a text file as a language server counts it: from zero, in
/// UTF-16 units.
struct EditorPosition: Equatable, Sendable {
    var line: Int
    var character: Int
}

/// What `file.html` asks of the app for its file's language servers (#1570),
/// as `apps/web/src/lib/lsp/app-servers.ts` sends it. The page has no server
/// of its own, and this is all it can ask of one.
enum LanguageServerQuestion: Equatable {
    /// The body of `GET lsp/status`.
    case status
    /// The names and types in a folder, to find the file's project.
    case list(path: String)
    /// A file's text, for the lines in a list of references.
    case read(path: String)
    /// A file's contents model, for a rename that reaches it (#1575).
    case model(path: String, content: Bool)
    /// Ask the person about a rename in several files.
    case rename(EditorRename)
    /// Write a file the person agreed to change.
    case write(path: String, text: String, lastModified: String)
    /// The rename is over, and what it could write with it.
    case renamed
    /// Save the page's own file.
    case save
    /// Open a socket to a language server, which the page calls `id`.
    case connect(id: Int, server: String)
    case send(id: Int, data: String)
    case close(id: Int)

    init?(body: Any) {
        guard let body = body as? [String: Any], let ask = body["ask"] as? String else { return nil }
        switch ask {
        case "status":
            self = .status
        case "list":
            guard let path = body["path"] as? String else { return nil }
            self = .list(path: path)
        case "read":
            guard let path = body["path"] as? String else { return nil }
            self = .read(path: path)
        case "model":
            guard let path = body["path"] as? String, let content = body["content"] as? Bool else { return nil }
            self = .model(path: path, content: content)
        case "rename":
            guard let rename = EditorRename(body: body) else { return nil }
            self = .rename(rename)
        case "write":
            guard let path = body["path"] as? String, let text = body["text"] as? String,
                  let lastModified = body["lastModified"] as? String
            else { return nil }
            self = .write(path: path, text: text, lastModified: lastModified)
        case "renamed":
            self = .renamed
        case "save":
            self = .save
        case "connect":
            guard let id = body["id"] as? Int, let server = body["server"] as? String else { return nil }
            self = .connect(id: id, server: server)
        case "send":
            guard let id = body["id"] as? Int, let data = body["data"] as? String else { return nil }
            self = .send(id: id, data: data)
        case "close":
            guard let id = body["id"] as? Int else { return nil }
            self = .close(id: id)
        default:
            return nil
        }
    }
}

/// What the page is told of a socket it opened.
enum LanguageSocketEvent: Equatable {
    case open(id: Int)
    case message(id: Int, data: String)
    case close(id: Int)

    /// As `window.__ganymedeFile.socket` takes it.
    var body: [String: Any] {
        switch self {
        case .open(let id): ["id": id, "type": "open"]
        case .message(let id, let data): ["id": id, "type": "message", "data": data]
        case .close(let id): ["id": id, "type": "close"]
        }
    }
}

/// An editor page's way to the language servers of its document's server:
/// this device's, or a connected machine's through the app's mount. The page
/// never gets the address or the token.
@MainActor
final class EditorLanguageServers {
    struct Refusal: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// Hears what the sockets bring, in order.
    var tell: (LanguageSocketEvent) -> Void = { _ in }
    /// The document of the page's file, which asks the person about a rename.
    weak var document: EditorDocument?
    /// The files a rename the person agreed to may still write, each once.
    private var writable: Set<String> = []
    /// A rename is asked about or being made.
    private var renaming = false
    /// Asked every time, so a restarted server's new address is picked up.
    private let endpoint: () -> ServerEndpoint?
    private let session: URLSession
    /// The language servers `lsp/status` last named: the only ones a socket
    /// is opened to.
    private var names: Set<String> = []
    private var sockets: [Int: URLSessionWebSocketTask] = [:]
    var openSockets: Int { sockets.count }
    /// A completion list can pass URLSession's 1 MB.
    private static let longestMessage = 64 << 20
    /// The longest file read for the page, as the browser app's editor has it.
    private static let longestFile = 10 << 20

    init(endpoint: @escaping () -> ServerEndpoint?, session: URLSession = .shared) {
        self.endpoint = endpoint
        self.session = session
    }

    /// URLSession keeps a socket it started until it is cancelled, and the
    /// language server runs as long.
    deinit {
        for socket in sockets.values { socket.cancel(with: .goingAway, reason: nil) }
    }

    /// Opens, sends on or closes a socket, at once; what is thrown refuses it.
    func act(on question: LanguageServerQuestion) throws {
        switch question {
        case .status, .list, .read, .model, .rename, .write, .renamed, .save:
            break
        case .connect(let id, let server):
            try connect(id, to: server)
        case .send(let id, let data):
            guard let socket = sockets[id] else { throw Refusal(message: "This connection is closed.") }
            socket.send(.string(data)) { _ in
                // A failure also ends `receive`, which tells the page.
            }
        case .close(let id):
            sockets.removeValue(forKey: id)?.cancel(with: .goingAway, reason: nil)
        }
    }

    /// Ends every connection, as the page goes or loads again.
    func closeAll() {
        for socket in sockets.values { socket.cancel(with: .goingAway, reason: nil) }
        sockets = [:]
        endRename()
    }

    private func reached() throws -> ServerEndpoint {
        guard let endpoint = endpoint() else { throw Refusal(message: "The file's server isn't running.") }
        return endpoint
    }

    private func json(_ request: URLRequest) async throws -> Any {
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw Refusal(message: "The server answered HTTP \(status).") }
        return try JSONSerialization.jsonObject(with: data)
    }

    /// The body of `lsp/status`.
    func status() async throws -> Any {
        let body = try await json(reached().request("lsp/status"))
        names = Set(((body as? [String: Any])?["specs"] as? [String: Any] ?? [:]).keys)
        return body
    }

    /// The names and types in the folder at `path`; '' is the server's root.
    func list(_ path: String) async throws -> Any {
        guard path.isEmpty || Self.staysInside(path) else { throw Refusal(message: "That isn't a folder's path.") }
        let folder = try await contents(path, ["type": "directory", "content": "1"])
        let entries = folder["content"] as? [[String: Any]] ?? []
        return entries.compactMap { entry -> [String: String]? in
            guard let name = entry["name"] as? String, let type = entry["type"] as? String else { return nil }
            return ["name": name, "type": type]
        }
    }

    /// The text of the file at `path`.
    func read(_ path: String) async throws -> String {
        guard Self.staysInside(path) else { throw Refusal(message: "That isn't a file's path.") }
        // Refused before the text is asked for, where the server says the size.
        let file = try await contents(path, ["content": "0"])
        guard file["type"] as? String != "directory" else { throw Refusal(message: "That is a folder.") }
        if let size = file["size"] as? Int, size > Self.longestFile { throw Refusal(message: "The file is too large.") }
        let whole = try await contents(path, ["type": "file", "format": "text", "content": "1"])
        guard whole["format"] as? String == "text", let text = whole["content"] as? String else {
            throw Refusal(message: "This is not a text file.")
        }
        return text
    }

    /// The server's answer about the file at `path`, whatever it is.
    func model(_ path: String, content: Bool) async throws -> [String: Any] {
        guard Self.staysInside(path) else { throw Refusal(message: "That isn't a file's path.") }
        return await answer(to: try request(
            path, content ? ["type": "file", "format": "base64", "content": "1"] : ["content": "0"]))
    }

    /// Whether the person agrees to a rename. A yes lets the page write each
    /// of its files once, until the rename ends; its own is the document's.
    func rename(_ rename: EditorRename) async throws -> Bool {
        guard !renaming, let document else { throw Refusal(message: "Another rename is under way.") }
        guard rename.files.allSatisfy({ Self.staysInside($0.path) }) else {
            throw Refusal(message: "That isn't a file's path.")
        }
        renaming = true
        // The page going, or starting again, is a no.
        guard await document.confirm(rename), renaming else {
            endRename()
            return false
        }
        writable = Set(rename.files.map(\.path)).subtracting([document.contentsPath])
        return true
    }

    func endRename() {
        writable = []
        guard renaming else { return }
        renaming = false
        document?.answerRename(false)
    }

    /// Writes `text` to a file of the rename, unless it is newer than
    /// `lastModified`, and gives the server's answer.
    func write(_ text: String, to path: String, lastModified: String) async throws -> [String: Any] {
        guard writable.remove(path) != nil else { throw Refusal(message: "This file isn't in the rename.") }
        let file = TextFileClient(endpoint: try reached(), path: path)
        return await answer(to: file.writeRequest(text, lastModified: lastModified))
    }

    /// Saves the page's own file.
    func save() async throws -> [String: Any] {
        guard let document else { throw Refusal(message: "The file is closed.") }
        return await document.saveRenamed()
    }

    /// The answer as `app-rename.ts` takes it: the status, and the contents
    /// model or why there is none. Status 0 when the server gave no answer.
    private func answer(to request: URLRequest) async -> [String: Any] {
        do {
            let (data, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            guard (200..<300).contains(status) else {
                let message = (body?["message"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                return ["status": status, "message": message ?? "The server answered HTTP \(status)."]
            }
            guard let body else { return ["status": 0, "message": "The server's answer could not be read."] }
            return ["status": status, "body": body]
        } catch {
            return ["status": 0, "message": error.localizedDescription]
        }
    }

    /// Whether no segment of `path` is empty or leaves its folder.
    private static func staysInside(_ path: String) -> Bool {
        !path.split(separator: "/", omittingEmptySubsequences: false)
            .contains { $0.isEmpty || $0 == "." || $0 == ".." }
    }

    /// The contents API's model of `path`.
    private func contents(_ path: String, _ query: [String: String]) async throws -> [String: Any] {
        try await json(request(path, query)) as? [String: Any] ?? [:]
    }

    private func request(_ path: String, _ query: [String: String]) throws -> URLRequest {
        var request = try reached().request(path.isEmpty ? "api/contents" : "api/contents/\(path)")
        if let url = request.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
            request.url = parts.url
        }
        request.cachePolicy = .reloadIgnoringLocalCacheData
        return request
    }

    private func connect(_ id: Int, to server: String) throws {
        guard names.contains(server), sockets[id] == nil, let request = Self.socketRequest(to: server, at: try reached())
        else { throw Refusal(message: "There is no such language server.") }
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = Self.longestMessage
        sockets[id] = socket
        socket.resume()
        // What is sent before the server answers waits in the task.
        tell(.open(id: id))
        receive(socket, id)
    }

    static func socketRequest(to server: String, at endpoint: ServerEndpoint) -> URLRequest? {
        // A name is one segment, whatever is in it.
        let plain = CharacterSet(charactersIn: "-._~").union(.alphanumerics)
        guard server != ".", server != "..",
              let name = server.addingPercentEncoding(withAllowedCharacters: plain),
              var parts = URLComponents(url: endpoint.url("lsp/ws"), resolvingAgainstBaseURL: false)
        else { return nil }
        parts.percentEncodedPath += "/\(name)"
        parts.scheme = parts.scheme == "https" ? "wss" : "ws"
        guard let url = parts.url else { return nil }
        var request = URLRequest(url: url)
        endpoint.authorize(&request)
        return request
    }

    private func receive(_ socket: URLSessionWebSocketTask, _ id: Int) {
        socket.receive { [weak self] result in
            Task { @MainActor in self?.received(result, from: socket, id) }
        }
    }

    private func received(
        _ result: Result<URLSessionWebSocketTask.Message, any Error>, from socket: URLSessionWebSocketTask, _ id: Int
    ) {
        // Closed here, or the page's before it loaded again.
        guard sockets[id] === socket else { return }
        switch result {
        case .success(let message):
            if case .string(let data) = message { tell(.message(id: id, data: data)) }
            receive(socket, id)
        case .failure:
            sockets[id] = nil
            socket.cancel()
            tell(.close(id: id))
        }
    }
}

/// The `ganymedeServer` handler, which answers each question; weak, since the
/// content controller keeps its handlers.
@MainActor
final class LanguageServerHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var servers: EditorLanguageServers?

    init(_ servers: EditorLanguageServers) {
        self.servers = servers
    }

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame, let servers,
              let question = LanguageServerQuestion(body: message.body)
        else { return replyHandler(nil, "refused") }
        // Sockets' questions are answered before the next message is taken,
        // so what is sent keeps its order.
        switch question {
        case .status:
            reply(replyHandler) { try await servers.status() }
        case .list(let path):
            reply(replyHandler) { try await servers.list(path) }
        case .read(let path):
            reply(replyHandler) { try await servers.read(path) }
        case .model(let path, let content):
            reply(replyHandler) { try await servers.model(path, content: content) }
        case .rename(let rename):
            reply(replyHandler) { try await servers.rename(rename) }
        case .write(let path, let text, let lastModified):
            reply(replyHandler) { try await servers.write(text, to: path, lastModified: lastModified) }
        case .save:
            reply(replyHandler) { try await servers.save() }
        case .renamed:
            servers.endRename()
            replyHandler(nil, nil)
        case .connect, .send, .close:
            do {
                try servers.act(on: question)
                replyHandler(nil, nil)
            } catch {
                replyHandler(nil, error.localizedDescription)
            }
        }
    }

    private func reply(
        _ handler: @escaping @MainActor @Sendable (Any?, String?) -> Void,
        with answer: @escaping @MainActor () async throws -> Any
    ) {
        Task { @MainActor in
            do {
                handler(try await answer(), nil)
            } catch {
                handler(nil, error.localizedDescription)
            }
        }
    }
}
