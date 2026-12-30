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
        XCTAssertEqual(LanguageServerQuestion(body: ["ask": "read", "path": "a.py"]), .read(path: "a.py"))
        XCTAssertNil(LanguageServerQuestion(body: ["ask": "read"]))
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

    func testReadsATextFileInTheServersFolderOnly() async throws {
        let endpoint = try serve()
        let servers = EditorLanguageServers { endpoint }
        let text = try await servers.read("a.py")
        XCTAssertEqual(text, "moon = 4\n")
        try FileManager.default.createDirectory(
            at: files.appendingPathComponent("folder"), withIntermediateDirectories: false)
        try Data(count: (10 << 20) + 1).write(to: files.appendingPathComponent("large.txt"))
        try Data([0xFF, 0xFE, 0x00]).write(to: files.appendingPathComponent("bytes.bin"))
        for path in ["", "../files/a.py", "folder/../a.py", "/a.py", "folder", "large.txt", "bytes.bin", "none.py"] {
            do {
                _ = try await servers.read(path)
                XCTFail("read \(path)")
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
    /// it is given, and says where `moon` is defined. It writes what it
    /// hears, and its end, to the file it is started with.
    private static let script = #"""
    $| = 1;
    my $log = shift;
    sub note { open(my $f, '>>', $log); print $f shift() . "\n"; close $f; }
    # The end of its input ends it: a TERM that comes with that would cut off the note.
    $SIG{TERM} = 'IGNORE';
    END { note('end') }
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
      my ($method) = $body =~ /"method":"([^"]*)"/;
      note("$method " . ($uri =~ m{([^/]*)$})[0]);
      if ($body =~ /"method":"initialize"/) {
        say_(qq("id":$id,"result":{"capabilities":{"textDocumentSync":1,"definitionProvider":true,"referencesProvider":true}}));
      } elsif ($body =~ m{"method":"textDocument/didOpen"}) {
        say_(qq("method":"textDocument/publishDiagnostics","params":{"uri":"$uri","diagnostics":[{$range,"severity":1,"message":"No such moon"}]}));
      } elsif ($body =~ m{"method":"textDocument/definition"}) {
        $uri =~ s/a\.py$/b.py/;
        say_(qq("id":$id,"result":{"uri":"$uri",$range}));
      } elsif ($body =~ m{"method":"textDocument/references"}) {
        my $there = $uri =~ s/a\.py$/b.py/r;
        say_(qq("id":$id,"result":[{"uri":"$uri",$range},{"uri":"$there",$range}]));
      } elsif (defined $id) {
        say_(qq("id":$id,"result":null));
      }
    }
    """#

    private func serveScript() throws -> ServerEndpoint {
        let script = directory.appendingPathComponent("server.pl")
        try Self.script.write(to: script, atomically: true, encoding: .utf8)
        return try serve([
            "language_servers": ["moons": ["argv": ["/usr/bin/perl", script.path, log.path], "languages": ["python"]]],
        ])
    }

    private var log: URL { directory.appendingPathComponent("heard") }

    /// What the language server heard, by method and file name.
    private func heard() -> [String] {
        ((try? String(contentsOf: log, encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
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

    func testAnEditorThatGoesWithoutBeingClosedLeavesItsServer() async throws {
        let endpoint = try serveScript()
        var servers: EditorLanguageServers? = EditorLanguageServers { endpoint }
        weak var gone = servers
        _ = try await servers?.status()
        try servers?.act(on: .connect(id: 1, server: "moons"))
        try servers?.act(on: .send(
            id: 1, data: #"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{}}}"#))
        try await waitUntil("the server hears") { !heard().isEmpty }
        XCTAssertFalse(heard().contains("end"))

        servers = nil
        XCTAssertNil(gone)
        try await waitUntil("the server ends with its last client") { heard().contains("end") }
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

        // The app's calls reach the page, and through it the server. The
        // page's selection follows the cursor only with the keyboard in it.
        let window = NSWindow(
            contentRect: page.webView.frame, styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = page.webView
        document.reveal(EditorPosition(line: 0, character: 2))
        XCTAssertTrue(window.firstResponder === page.webView)
        try await waitUntil("the cursor is at the place") {
            try await page.webView.evaluateJavaScript("""
            (() => {
              const s = getSelection();
              return s.rangeCount ? s.anchorNode.textContent + ':' + s.anchorOffset : '';
            })()
            """) as? String == "moon:2"
        }
        document.edited("moon = 5\n")
        await document.save()
        try await waitUntil("the save is told") { heard().contains("textDocument/didSave a.py") }

        _ = try await page.webView.evaluateJavaScript("""
        document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', {
          key: 'F12', code: 'F12', keyCode: 123, bubbles: true, cancelable: true })); ''
        """)
        try await waitUntil("the definition's file is asked for") { document.jump != nil }
        XCTAssertEqual(
            document.takeJump(),
            EditorJump(request: EditorRequest(path: "b.py"), position: EditorPosition(line: 0, character: 0)))

        // The list of references reads the other file through the app.
        try "moon = 6 # there\n".write(to: files.appendingPathComponent("b.py"), atomically: true, encoding: .utf8)
        _ = try await page.webView.evaluateJavaScript("""
        document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', {
          key: 'F12', code: 'F12', keyCode: 123, shiftKey: true, bubbles: true, cancelable: true })); ''
        """)
        try await waitUntil("the references show") {
            (try await page.webView.evaluateJavaScript(
                "document.querySelector('.references-list')?.textContent ?? ''") as? String)?
                .contains("moon = 6 # there") == true
        }

        try FileManager.default.moveItem(
            at: files.appendingPathComponent("a.py"), to: files.appendingPathComponent("c.py"))
        document.relocate(to: "c.py")
        try await waitUntil("the new name is told") { heard().contains("textDocument/didOpen c.py") }

        page.handle(["type": "notice", "message": "Found nothing."], isMainFrame: true)
        XCTAssertEqual(document.notice, "Found nothing.")

        // A page that ends leaves its server, and the next one has it again.
        XCTAssertEqual(page.servers.openSockets, 1)
        page.webViewWebContentProcessDidTerminate(page.webView)
        XCTAssertEqual(page.servers.openSockets, 0)
        try await waitUntil("the next page connects") { page.servers.openSockets == 1 }
        page.handle(["type": "ready"], isMainFrame: true)
        XCTAssertEqual(page.servers.openSockets, 0, "a page that starts has no sockets yet")

        document.close()
        XCTAssertEqual(page.servers.openSockets, 0)
    }
    #endif
}
