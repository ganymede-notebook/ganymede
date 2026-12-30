import WebKit
import XCTest

/// The text editor's way to language servers through the app (#1570): what
/// its page may ask, and on the Mac the whole way to a server and back.
@MainActor
final class EditorLanguageServersTests: XCTestCase {
    private var directory: URL!
    private var host: ServerHost?
    private var documents: [EditorDocument] = []

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: files, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: web, withIntermediateDirectories: true)
        try "<!doctype html>".write(to: web.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
        try "moon = 4\n".write(to: files.appendingPathComponent("a.py"), atomically: true, encoding: .utf8)
    }

    override func tearDown() async throws {
        for document in documents { document.close() }
        documents = []
        host?.stop()
        host = nil
        try? FileManager.default.removeItem(at: directory)
    }

    private var files: URL { directory.appendingPathComponent("files") }
    private var web: URL { directory.appendingPathComponent("web") }

    private func serve(_ more: [String: Any] = [:]) throws -> ServerEndpoint {
        let config: [String: Any] = [
            "root_dir": files.path,
            "static_dir": web.path,
            "cookie_secret_file": directory.appendingPathComponent("cookie_secret").path,
            "port": 0,
        ]
        let host = try ServerHost(config: config.merging(more) { $1 })
        self.host = host
        return try XCTUnwrap(ServerEndpoint(serverURL: host.url))
    }

    func testReadsThePagesQuestions() {
        XCTAssertEqual(LanguageServerQuestion(body: ["ask": "status"]), .status)
        XCTAssertEqual(LanguageServerQuestion(body: ["ask": "list", "path": "src"]), .list(path: "src"))
        XCTAssertEqual(
            LanguageServerQuestion(body: ["ask": "connect", "id": 1, "server": "ruff"]),
            .connect(id: 1, server: "ruff"))
        XCTAssertEqual(LanguageServerQuestion(body: ["ask": "send", "id": 1, "data": "{}"]), .send(id: 1, data: "{}"))
        XCTAssertEqual(LanguageServerQuestion(body: ["ask": "close", "id": 1]), .close(id: 1))
        XCTAssertNil(LanguageServerQuestion(body: ["ask": "fetch", "path": "api/kernels"]))
        XCTAssertNil(LanguageServerQuestion(body: ["ask": "send", "id": 1]))
        XCTAssertNil(LanguageServerQuestion(body: "status"))
    }

    func testASocketGoesToOneNamedServerWithTheTokenInAHeader() throws {
        let local = try XCTUnwrap(ServerEndpoint(string: "http://127.0.0.1:8888/base/", token: "secret"))
        let request = try XCTUnwrap(EditorLanguageServers.socketRequest(to: "a server/../1", at: local))
        XCTAssertEqual(request.url?.absoluteString, "ws://127.0.0.1:8888/base/lsp/ws/a%20server%2F..%2F1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "token secret")
        XCTAssertNil(EditorLanguageServers.socketRequest(to: "..", at: local))

        let machine = try XCTUnwrap(local.mounted(machine: "m1"))
        XCTAssertEqual(
            EditorLanguageServers.socketRequest(to: "ruff", at: machine)?.url?.absoluteString,
            "ws://127.0.0.1:8888/base/machines/m1/lsp/ws/ruff")
        let remote = try XCTUnwrap(ServerEndpoint(string: "https://h", token: ""))
        XCTAssertEqual(
            EditorLanguageServers.socketRequest(to: "ruff", at: remote)?.url?.absoluteString, "wss://h/lsp/ws/ruff")
    }

    func testListsNamesAndTypesInAFolderOfTheServerOnly() async throws {
        let endpoint = try serve()
        let servers = EditorLanguageServers { endpoint }
        let listed = try await servers.list("") as? [[String: String]]
        XCTAssertEqual(listed, [["name": "a.py", "type": "file"]])
        for path in ["..", "a/../..", "/etc", "a//b", "./a"] {
            do {
                _ = try await servers.list(path)
                XCTFail("listed \(path)")
            } catch is EditorLanguageServers.Refusal {
                // As it should.
            }
        }
    }

    func testRefusesASocketToAServerTheStatusDidNotName() throws {
        let endpoint = try XCTUnwrap(ServerEndpoint(string: "http://127.0.0.1:1", token: ""))
        let servers = EditorLanguageServers { endpoint }
        XCTAssertThrowsError(try servers.act(on: .connect(id: 1, server: "ruff")))
        XCTAssertThrowsError(try servers.act(on: .send(id: 1, data: "{}")))
        XCTAssertNoThrow(try servers.act(on: .close(id: 1)))
        XCTAssertEqual(servers.openSockets, 0)
    }

    // macOS only: an app for iPhone or iPad can't start a language server, and
    // a web view may never load in these tests there.
    #if os(macOS)
    /// A language server that marks the first four characters of any document
    /// it is given, and says where `moon` is defined.
    private static let script = #"""
    $| = 1;
    binmode STDIN; binmode STDOUT;
    sub say_ { my $b = '{"jsonrpc":"2.0",' . shift() . '}'; print "Content-Length: " . length($b) . "\r\n\r\n$b"; }
    my $range = '"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":4}}';
    while (1) {
      my $length = 0;
      while (1) {
        my $line = <STDIN>;
        exit unless defined $line;
        $line =~ s/\r?\n$//;
        last if $line eq '';
        $length = $1 if $line =~ /^Content-Length: (\d+)/i;
      }
      read(STDIN, my $body, $length);
      my ($id) = $body =~ /"id":("[^"]*"|\d+)/;
      my ($uri) = $body =~ /"uri":"([^"]*)"/;
      if ($body =~ /"method":"initialize"/) {
        say_(qq("id":$id,"result":{"capabilities":{"textDocumentSync":1,"definitionProvider":true}}));
      } elsif ($body =~ m{"method":"textDocument/didOpen"}) {
        say_(qq("method":"textDocument/publishDiagnostics","params":{"uri":"$uri","diagnostics":[{$range,"severity":1,"message":"No such moon"}]}));
      } elsif ($body =~ m{"method":"textDocument/definition"}) {
        $uri =~ s/a\.py$/b.py/;
        say_(qq("id":$id,"result":{"uri":"$uri",$range}));
      } elsif (defined $id) {
        say_(qq("id":$id,"result":null));
      }
    }
    """#

    private func serveScript() throws -> ServerEndpoint {
        let script = directory.appendingPathComponent("server.pl")
        try Self.script.write(to: script, atomically: true, encoding: .utf8)
        return try serve([
            "language_servers": ["moons": ["argv": ["/usr/bin/perl", script.path], "languages": ["python"]]],
        ])
    }

    private func waitUntil(_ what: String, _ condition: () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(60)
        while try await !condition() {
            guard ContinuousClock.now < deadline else {
                XCTFail("timed out: \(what)")
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    func testCarriesMessagesToAServerAndBack() async throws {
        let endpoint = try serveScript()
        let servers = EditorLanguageServers { endpoint }
        var heard: [LanguageSocketEvent] = []
        servers.tell = { heard.append($0) }
        _ = try await servers.status()

        try servers.act(on: .connect(id: 7, server: "moons"))
        try servers.act(on: .send(id: 7, data: #"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{}}}"#))
        try await waitUntil("the server answers") { heard.count > 1 }
        XCTAssertEqual(heard.first, .open(id: 7))
        guard case .message(7, let data) = heard[1] else { return XCTFail("\(heard[1])") }
        XCTAssertTrue(data.contains("definitionProvider"), data)

        host?.stop()
        host = nil
        try await waitUntil("the closing is heard") { heard.last == .close(id: 7) }
        XCTAssertEqual(servers.openSockets, 0)
    }

    /// The editor as the app bundles it, over the bridge, to a real server.
    func testTheBuiltEditorShowsAServersMarksAndOpensADefinition() async throws {
        let built = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // GanymedeTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // apple
            .appendingPathComponent("build/web", isDirectory: true)
        guard FileManager.default.fileExists(atPath: built.appendingPathComponent("file.html").path) else {
            throw XCTSkip("apps/apple/build/web/file.html not built yet: run apps/apple/scripts/bootstrap.sh")
        }
        let endpoint = try serveScript()
        let document = EditorDocument(EditorRequest(path: "a.py"), local: { endpoint })
        documents.append(document)
        await document.load()
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "EditorLanguageServersTests-\(UUID().uuidString)"))
        let page = FileEditorPage(
            document: document, root: built,
            themeStore: ThemeStore(defaults: defaults, updatesGlobalSnapshot: false),
            defaults: defaults, notificationCenter: NotificationCenter())
        document.attach(page: page)
        page.webView.frame = CGRect(x: 0, y: 0, width: 640, height: 480)
        try await waitUntil("the page is ready") { page.ready }

        try await waitUntil("the mark shows") {
            try await page.webView.evaluateJavaScript(
                "document.querySelector('.cm-lintRange-error')?.textContent ?? ''") as? String == "moon"
        }

        var asked: EditorRequest?
        document.openFile = { asked = $0 }
        _ = try await page.webView.evaluateJavaScript("""
        document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', {
          key: 'F12', code: 'F12', keyCode: 123, bubbles: true, cancelable: true })); ''
        """)
        try await waitUntil("the definition's file is asked for") { asked != nil }
        XCTAssertEqual(asked, EditorRequest(path: "b.py"))

        document.close()
        XCTAssertEqual(page.servers.openSockets, 0)
    }
    #endif
}
