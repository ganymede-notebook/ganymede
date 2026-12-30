#if os(macOS)
import XCTest

/// What the text editor's window does with a language server's answers that
/// reach other files (#1572, #1575): it asks about a rename in a sheet, and
/// opens the file a definition is in at the place.
@MainActor
final class MacEditorLanguageServerUITests: MacMachineUITestCase {
    /// Knows one name: at the start of `a.py`, and defined in line 3 of
    /// `b.py`. It writes the methods it hears to the file it is started with.
    private static let script = #"""
    $| = 1;
    my $log = shift;
    binmode STDIN; binmode STDOUT;
    sub say_ { my $b = '{"jsonrpc":"2.0",' . shift() . '}'; print "Content-Length: " . length($b) . "\r\n\r\n$b"; }
    sub range_ { my $line = shift; return qq("range":{"start":{"line":$line,"character":0},"end":{"line":$line,"character":4}}); }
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
      open(my $f, '>>', $log); print $f "$method\n"; close $f;
      (my $there = $uri) =~ s/a\.py$/b.py/;
      my ($here_range, $there_range) = (range_(0), range_(2));
      if ($method eq 'initialize') {
        say_(qq("id":$id,"result":{"capabilities":{"textDocumentSync":1,"definitionProvider":true,"renameProvider":true}}));
      } elsif ($method eq 'textDocument/definition') {
        say_(qq("id":$id,"result":{"uri":"$there",$there_range}));
      } elsif ($method eq 'textDocument/rename') {
        say_(qq("id":$id,"result":{"changes":{"$uri":[{$here_range,"newText":"luna"}],"$there":[{$there_range,"newText":"luna"}]}}));
      } elsif (defined $id) {
        say_(qq("id":$id,"result":null));
      }
    }
    """#

    private func key(_ key: XCUIKeyboardKey, _ flags: XCUIElement.KeyModifierFlags = []) {
        ensureForeground()
        app.typeKey(key, modifierFlags: flags)
    }

    func testAsksAboutARenameInOtherFilesAndOpensADefinition() throws {
        let folder = try folderOnThisMac()
        let script = folder.appendingPathComponent("state/server.pl").path
        let log = folder.appendingPathComponent("state/heard.txt").path
        try putFolder("state")
        try putFolder("state/config")
        try putText("state/server.pl", Self.script)
        try putText("state/config/ganymede.toml", """
        [language_servers.moons]
        argv = ["/usr/bin/perl", "\(script)", "\(log)"]
        languages = ["python"]

        """)
        try putText("a.py", "moon = 4\n")
        try putText("b.py", "# one\n# two\nmoon = 6\n")
        launchApp(
            root: folder, windowSize: "1000x700", keepState: true,
            extraArguments: ["--uitest-state", folder.appendingPathComponent("state").path])
        ensureForeground()

        let row = sidebarRow("a.py")
        waitFor(row, timeout: 30)
        row.click()
        let editor = editorText
        waitFor(editor, timeout: 20)
        XCTAssertTrue(waitUntil(timeout: 30) {
            self.text(self.inFolder("state/heard.txt"))?.contains("textDocument/didOpen") == true
        }, "The language server has the file: \(text(inFolder("state/heard.txt")) ?? "nil")")

        // The rename, refused first.
        editor.click()
        key(.upArrow, .command)
        askToRename()
        let sheet = app.sheets.firstMatch
        waitFor(sheet, timeout: 15)
        XCTAssertTrue(sheet.staticTexts.matching(NSPredicate(format: "label CONTAINS 'b.py' OR value CONTAINS 'b.py'"))
            .firstMatch.exists, "The sheet names the other file: \(sheet.debugDescription)")
        sheet.buttons["Cancel"].firstMatch.click()
        waitForDisappear(sheet)
        XCTAssertEqual(text(inFolder("a.py")), "moon = 4\n")
        XCTAssertEqual(text(inFolder("b.py")), "# one\n# two\nmoon = 6\n")

        editor.click()
        key(.upArrow, .command)
        askToRename()
        let rename = app.sheets.firstMatch.buttons["editor-rename-confirm"].firstMatch
        waitFor(rename, timeout: 15)
        rename.click()
        XCTAssertTrue(waitUntil(timeout: 15) {
            self.text(self.inFolder("b.py")) == "# one\n# two\nluna = 6\n"
        }, "The other file is written: \(text(inFolder("b.py")) ?? "nil")")
        XCTAssertEqual(text(inFolder("a.py")), "luna = 4\n")
        waitFor(element("editor-notice"), timeout: 10)

        // The definition, in the other file's own tab.
        editor.click()
        key(.upArrow, .command)
        key(.F12)
        XCTAssertTrue(waitUntil(timeout: 20) { self.app.windows.firstMatch.title == "b.py" },
                      "The definition's file is shown: \(app.windows.firstMatch.title)")
        XCTAssertTrue(waitUntil(timeout: 20) { self.shows("luna = 6") }, "Its text is there")
        // Typed where the cursor is: at the name, in its third line.
        app.typeText("x")
        key("s", .command)
        XCTAssertTrue(waitUntil(timeout: 15) {
            self.text(self.inFolder("b.py")) == "# one\n# two\nxluna = 6\n"
        }, "The cursor is at the definition: \(text(inFolder("b.py")) ?? "nil")")
    }

    /// Settings › Kernels lists the file's servers and removes one (#1578).
    func testSettingsListsAndRemovesALanguageServer() throws {
        let folder = try folderOnThisMac()
        try putFolder("state")
        try putFolder("state/config")
        try putText("state/config/ganymede.toml", """
        # Kept
        [language_servers.moons]
        argv = ["no-such-moons", "--stdio"]
        languages = ["python"]

        """)
        launchApp(
            root: folder, windowSize: "1000x700", keepState: true,
            extraArguments: ["--uitest-state", folder.appendingPathComponent("state").path])
        ensureForeground()

        let settings = openSettings("Kernels")
        let remove = settings.buttons["language-server-remove-moons"].firstMatch
        XCTAssertTrue(waitUntil(timeout: 20) {
            if remove.exists, remove.isHittable { return true }
            settings.scrollViews.firstMatch.scroll(byDeltaX: 0, deltaY: -300)
            return false
        }, "The server is listed: \(settings.debugDescription)")
        XCTAssertTrue(settings.staticTexts.matching(
            NSPredicate(format: "value CONTAINS 'no-such-moons isn’t on this Mac'")).firstMatch.exists)
        // Written by hand, so it asks first.
        remove.click()
        let confirm = settings.sheets.firstMatch.buttons["language-server-remove-confirm"].firstMatch
        waitFor(confirm, timeout: 10)
        settings.sheets.firstMatch.buttons["Cancel"].firstMatch.click()
        waitForDisappear(confirm)
        XCTAssertTrue(text(inFolder("state/config/ganymede.toml"))?.contains("moons") == true)
        remove.click()
        waitFor(confirm, timeout: 10)
        confirm.click()
        XCTAssertTrue(waitUntil(timeout: 10) {
            guard let toml = self.text(self.inFolder("state/config/ganymede.toml")) else { return false }
            return !toml.contains("moons")
        }, "It is gone from the file: \(text(inFolder("state/config/ganymede.toml")) ?? "nil")")
        waitForDisappear(remove)
    }

    /// Renames the name at the cursor to `luna` with F2.
    private func askToRename() {
        key(.F2)
        let name = app.webViews.textFields.firstMatch
        waitFor(name, timeout: 10)
        key("a", .command)
        app.typeText("luna\n")
    }

    private func key(_ key: String, _ flags: XCUIElement.KeyModifierFlags) {
        ensureForeground()
        app.typeKey(key, modifierFlags: flags)
    }

    /// Whether an editor on screen has `text`.
    private func shows(_ text: String) -> Bool {
        elements("editor-text-view").descendants(matching: .textView).allElementsBoundByIndex
            .contains { ($0.value as? String)?.contains(text) == true }
    }
}
#endif
