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
            LanguageServerQuestion(body: ["ask": "model", "path": "a.py", "content": true]),
            .model(path: "a.py", content: true))
        XCTAssertEqual(
            LanguageServerQuestion(body: [
                "ask": "rename", "from": "a", "to": "b", "files": [["path": "a.py", "places": 2]],
            ]),
            .rename(EditorRename(from: "a", to: "b", files: [.init(path: "a.py", places: 2)])))
        XCTAssertNil(LanguageServerQuestion(body: ["ask": "rename", "from": "a", "to": "b", "files": [[:]]]))
        XCTAssertNil(LanguageServerQuestion(body: ["ask": "rename", "from": "a", "to": "b", "files": []]))
        XCTAssertEqual(
            LanguageServerQuestion(body: ["ask": "write", "path": "a.py", "text": "", "lastModified": "t"]),
            .write(path: "a.py", text: "", lastModified: "t"))
        XCTAssertNil(LanguageServerQuestion(body: ["ask": "write", "path": "a.py", "text": ""]))
        XCTAssertEqual(LanguageServerQuestion(body: ["ask": "renamed"]), .renamed)
        XCTAssertEqual(LanguageServerQuestion(body: ["ask": "save"]), .save)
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

    private func refuses(_ what: String, _ work: () async throws -> Any) async throws {
        do {
            _ = try await work()
            XCTFail("allowed: \(what)")
        } catch is EditorLanguageServers.Refusal {
            // As it should.
        }
    }

    /// Servers whose page asks about renames in `a.py`.
    private func renaming() throws -> (EditorLanguageServers, EditorDocument) {
        let endpoint = try serve()
        let document = EditorDocument(EditorRequest(path: "/a.py"), local: { endpoint })
        documents.append(document)
        let servers = EditorLanguageServers { endpoint }
        servers.document = document
        return (servers, document)
    }

    private func ask(_ servers: EditorLanguageServers, _ document: EditorDocument, _ paths: [String]) async throws
        -> Task<Bool, any Error> {
        let rename = EditorRename(from: "moon", to: "luna", files: paths.map { .init(path: $0, places: 1) })
        let answer = Task { try await servers.rename(rename) }
        while document.renaming == nil { await Task.yield() }
        XCTAssertEqual(document.renaming, rename)
        return answer
    }

    func testWritesOnlyTheFilesAgreedToOnceEach() async throws {
        let (servers, document) = try renaming()
        let b = files.appendingPathComponent("b.py")
        try "moon\n".write(to: b, atomically: true, encoding: .utf8)
        let model = try await servers.model("b.py", content: true)
        XCTAssertEqual(model["status"] as? Int, 200)
        let body = try XCTUnwrap(model["body"] as? [String: Any])
        XCTAssertEqual(body["content"] as? String, Data("moon\n".utf8).base64EncodedString())
        let modified = try XCTUnwrap(body["last_modified"] as? String)
        let gone = try await servers.model("none.py", content: false)
        XCTAssertEqual(gone["status"] as? Int, 404)
        XCTAssertNotNil(gone["message"])
        try await refuses("a model outside") { try await servers.model("../b.py", content: false) }

        try await refuses("a write unasked") { try await servers.write("", to: "b.py", lastModified: modified) }
        try await refuses("a rename outside") {
            try await servers.rename(EditorRename(from: "a", to: "b", files: [.init(path: "../b.py", places: 1)]))
        }
        XCTAssertNil(document.renaming)

        let no = try await ask(servers, document, ["a.py", "b.py"])
        try await refuses("a second rename") {
            try await servers.rename(EditorRename(from: "a", to: "b", files: [.init(path: "b.py", places: 1)]))
        }
        document.answerRename(false)
        let refused = try await no.value
        XCTAssertFalse(refused)
        XCTAssertNil(document.renaming)
        try await refuses("a write after a no") { try await servers.write("", to: "b.py", lastModified: modified) }

        let yes = try await ask(servers, document, ["a.py", "b.py", "c.py"])
        document.answerRename(true)
        let agreed = try await yes.value
        XCTAssertTrue(agreed)
        try await refuses("the page's own file") { try await servers.write("", to: "a.py", lastModified: modified) }
        try await refuses("another file") { try await servers.write("", to: "d.py", lastModified: modified) }
        let written = try await servers.write("luna\n", to: "b.py", lastModified: modified)
        XCTAssertEqual(written["status"] as? Int, 200)
        XCTAssertEqual(try String(contentsOf: b, encoding: .utf8), "luna\n")
        try await refuses("a second write") { try await servers.write("", to: "b.py", lastModified: modified) }
        servers.endRename()
        try await refuses("a write after the end") { try await servers.write("", to: "c.py", lastModified: modified) }
        XCTAssertEqual(try String(contentsOf: b, encoding: .utf8), "luna\n")
    }

    func testAPageThatGoesTakesItsQuestionAndItsFilesAlong() async throws {
        let (servers, document) = try renaming()
        let waiting = try await ask(servers, document, ["b.py"])
        servers.closeAll()
        let answer = try await waiting.value
        XCTAssertFalse(answer)
        XCTAssertNil(document.renaming)

        let yes = try await ask(servers, document, ["b.py"])
        document.answerRename(true)
        _ = try await yes.value
        servers.closeAll()
        try await refuses("a write once closed") { try await servers.write("", to: "b.py", lastModified: "") }
    }

    func testANewerFileIsNotWrittenOver() async throws {
        let (servers, document) = try renaming()
        let b = files.appendingPathComponent("b.py")
        try "moon\n".write(to: b, atomically: true, encoding: .utf8)
        let body = try await servers.model("b.py", content: false)["body"] as? [String: Any]
        let modified = try XCTUnwrap(body?["last_modified"] as? String)
        try "newer\n".write(to: b, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.modificationDate: Date().addingTimeInterval(60)], ofItemAtPath: b.path)
        let yes = try await ask(servers, document, ["b.py"])
        document.answerRename(true)
        _ = try await yes.value
        let answer = try await servers.write("luna\n", to: "b.py", lastModified: modified)
        XCTAssertEqual(answer["status"] as? Int, 409)
        XCTAssertEqual(try String(contentsOf: b, encoding: .utf8), "newer\n")
    }

    func testSaysWhatCameOfSavingThePagesFile() async throws {
        let (servers, document) = try renaming()
        await document.load()
        func save() async throws -> (saved: Bool, unsure: Bool, conflict: String?, problem: String?) {
            let answer = try await servers.save()
            return (
                answer["saved"] as? Bool == true, answer["unsure"] as? Bool == true,
                answer["conflict"] as? String, answer["problem"] as? String)
        }
        var came = try await save()
        XCTAssertFalse(came.saved, "nothing was written")
        XCTAssertFalse(came.unsure)

        document.edited("luna = 4\n")
        came = try await save()
        XCTAssertTrue(came.saved)
        XCTAssertFalse(came.unsure)
        let a = files.appendingPathComponent("a.py")
        XCTAssertEqual(try String(contentsOf: a, encoding: .utf8), "luna = 4\n")

        document.edited("mine\n")
        try "theirs\n".write(to: a, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.modificationDate: Date().addingTimeInterval(60)], ofItemAtPath: a.path)
        came = try await save()
        XCTAssertFalse(came.saved)
        XCTAssertFalse(came.unsure)
        XCTAssertEqual(came.conflict, "changed")
        XCTAssertNil(came.problem)
    }

    func testSaysWhenNothingTellsWhetherThePagesFileWasSaved() async throws {
        URLProtocol.registerClass(LostSaves.self)
        defer { URLProtocol.unregisterClass(LostSaves.self) }
        LostSaves.look = .model
        let endpoint = try XCTUnwrap(ServerEndpoint(string: "http://\(LostSaves.host)", token: ""))
        let document = EditorDocument(EditorRequest(path: "a.py"), local: { endpoint })
        documents.append(document)
        await document.load()
        XCTAssertTrue(document.loaded, document.problem ?? "")
        document.edited("luna = 4\n")

        for (look, save, unsure) in [
            (LostSaves.Answer.model, LostSaves.Answer.lost, true),
            (.model, .status(504), true),
            (.model, .status(403), false),
            // Never sent: the look before it failed.
            (.lost, .model, false),
        ] {
            LostSaves.look = look
            LostSaves.save = save
            let came = await document.saveRenamed()
            XCTAssertEqual(came["saved"] as? Bool, false, "\(look), \(save)")
            XCTAssertEqual(came["unsure"] as? Bool, unsure, "\(look), \(save)")
            XCTAssertNotNil(came["problem"], "\(look), \(save)")
        }
    }

    func testTellsAnUnansweredSaveFromARefusedOne() {
        for status in [0, 408, 502, 504] {
            XCTAssertTrue(TextFileClient.Failure(message: "", status: status).unanswered, "\(status)")
        }
        for status in [400, 403, 404, 409, 500, 503] {
            XCTAssertFalse(TextFileClient.Failure(message: "", status: status).unanswered, "\(status)")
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
        say_(qq("id":$id,"result":{"capabilities":{"textDocumentSync":1,"definitionProvider":true,"referencesProvider":true,"renameProvider":true}}));
      } elsif ($body =~ m{"method":"textDocument/didOpen"}) {
        say_(qq("method":"textDocument/publishDiagnostics","params":{"uri":"$uri","diagnostics":[{$range,"severity":1,"message":"No such moon"}]}));
      } elsif ($body =~ m{"method":"textDocument/definition"}) {
        $uri =~ s/a\.py$/b.py/;
        say_(qq("id":$id,"result":{"uri":"$uri",$range}));
      } elsif ($body =~ m{"method":"textDocument/references"}) {
        my $there = $uri =~ s/a\.py$/b.py/r;
        say_(qq("id":$id,"result":[{"uri":"$uri",$range},{"uri":"$there",$range}]));
      } elsif ($body =~ m{"method":"textDocument/rename"}) {
        my $there = $uri =~ s/a\.py$/b.py/r;
        my $edit = qq({$range,"newText":"luna"});
        say_(qq("id":$id,"result":{"changes":{"$uri":[$edit],"$there":[$edit]}}));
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
        // Edited in the page: it counts its edits, which `edited(_:)` would put out of step.
        _ = try await page.webView.evaluateJavaScript("""
        document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Tab', code: 'Tab', keyCode: 9, bubbles: true, cancelable: true })); ''
        """)
        try await waitUntil("the edit is heard") { document.dirty }
        // Before the undo, which leaves nothing to save.
        await document.save()
        try await waitUntil("the save is told") { heard().contains("textDocument/didSave a.py") }
        page.command("undo")
        try await waitUntil("the edit is undone") { page.canRedo }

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

        // A rename in both files: asked about, then this one is saved and the
        // other written.
        _ = try await page.webView.evaluateJavaScript("""
        document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', {
          key: 'F2', code: 'F2', keyCode: 113, bubbles: true, cancelable: true })); ''
        """)
        try await waitUntil("the new name is asked for") {
            try await page.webView.evaluateJavaScript("""
            (() => {
              const input = document.querySelector('.rename-prompt input');
              if (!input) return false;
              input.value = 'luna';
              input.form.requestSubmit();
              return true;
            })()
            """) as? Bool == true
        }
        try await waitUntil("the rename is asked about") { document.renaming != nil }
        XCTAssertEqual(
            document.renaming,
            EditorRename(from: "moon", to: "luna", files: [.init(path: "a.py", places: 1), .init(path: "b.py", places: 1)]))
        document.answerRename(true)
        try await waitUntil("the rename is told") { document.notice != nil }
        XCTAssertEqual(document.notice, "Renamed in 2 files.")
        XCTAssertFalse(document.dirty)
        for (name, text) in [("a.py", "luna = 4\n"), ("b.py", "luna = 6 # there\n")] {
            XCTAssertEqual(try String(contentsOf: files.appendingPathComponent(name), encoding: .utf8), text)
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

/// A server of one text file that answers a look at it and a save as told.
private final class LostSaves: URLProtocol {
    enum Answer {
        case model, lost
        case status(Int)
    }

    static let host = "lost-saves.test"
    nonisolated(unsafe) static var look = Answer.model
    nonisolated(unsafe) static var save = Answer.model

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == host }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let status: Int
        switch request.httpMethod == "PUT" ? Self.save : Self.look {
        case .lost:
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        case .model: status = 200
        case .status(let code): status = code
        }
        let model = #"{"format": "text", "content": "moon = 4\n", "last_modified": "2026-01-01T00:00:00Z"}"#
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((status == 200 ? model : "{}").utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
