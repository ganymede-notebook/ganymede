#if os(macOS)
import SwiftUI
import XCTest

/// Settings › Kernels, Language Servers (#1578): what `ganymede.toml` has, what
/// is offered, and what Add and Remove write.
@MainActor
final class LanguageServerSettingsTests: XCTestCase {
    private var dir: URL!
    private var applied = 0

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("ganymede-servers-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private var bin: URL { dir.appendingPathComponent("bin") }
    private var file: URL { dir.appendingPathComponent("ganymede.toml") }
    private var text: String { (try? String(contentsOf: file, encoding: .utf8)) ?? "" }

    private func write(_ text: String) throws {
        try text.write(to: file, atomically: true, encoding: .utf8)
    }

    /// A program on the test's PATH.
    private func install(_ program: String, mode: Int = 0o755) throws {
        let path = bin.appendingPathComponent(program).path
        XCTAssertTrue(FileManager.default.createFile(atPath: path, contents: Data(), attributes: [.posixPermissions: mode]))
    }

    private func settings() -> LanguageServerSettings {
        let bin = bin.path
        let settings = LanguageServerSettings(
            store: SystemGanymedeConfigStore(directory: dir.path), path: { "/nowhere:\(bin)" },
            toolchains: dir.appendingPathComponent("toolchains"),
            apply: { [weak self] in self?.applied += 1 })
        settings.refresh()
        return settings
    }

    func testListsTheFilesServersAndSaysWhichProgramsAreNotFound() throws {
        try install("moons")
        try write("""
        [language_servers.there]
        argv = ["moons", "--stdio"]
        languages = ["python"]
        display_name = "Moons"

        [language_servers.path]
        argv = ["\(bin.path)/moons"]

        [language_servers.gone]
        argv = ["no-such-server"]

        [language_servers.off]
        argv = []
        """)
        let settings = settings()

        XCTAssertEqual(settings.configured.map(\.title), ["gone", "Moons", "off", "path"])
        XCTAssertEqual(settings.configured[1].argv, ["moons", "--stdio"])
        XCTAssertEqual(settings.configured[1].languages, ["python"])
        XCTAssertTrue(settings.configured[2].isOff)
        XCTAssertEqual(settings.notFound, ["gone"])
        XCTAssertNil(settings.error)
    }

    func testOffersKnownServersByWhetherTheirProgramIsHere() throws {
        try install("ruff")
        try install("gopls", mode: 0o644)  // Not a program.
        try install("pyright-langserver")
        // Pyright under another name is there already.
        try write("""
        [language_servers.types]
        argv = ["/opt/pyright-langserver", "--stdio"]
        """)
        let settings = settings()

        XCTAssertEqual(settings.available.map(\.name), ["ruff"])
        XCTAssertTrue(settings.missing.contains { $0.name == "gopls" })
        XCTAssertFalse((settings.available + settings.missing).contains { $0.name == "pyright" })
    }

    func testAddsAndRemovesOneTableAndKeepsTheRest() throws {
        try install("ruff")
        let before = """
        # Mine
        cull_idle_secs = 600

        [language_servers.moons]
        argv = ["moons"] # by hand

        """
        try write(before)
        let settings = settings()

        settings.add(try XCTUnwrap(settings.available.first))
        XCTAssertNil(settings.error)
        XCTAssertEqual(applied, 1)
        XCTAssertTrue(text.contains("# Mine"))
        XCTAssertTrue(text.contains(#"argv = ["moons"] # by hand"#), text)
        XCTAssertEqual(settings.configured.map(\.name), ["moons", "ruff"])
        XCTAssertEqual(settings.configured[1].argv, ["ruff", "server"])
        XCTAssertEqual(settings.configured[1].languages, ["python"])
        XCTAssertTrue(settings.available.isEmpty)
        // Removing asks first unless Add would bring back the same table.
        XCTAssertEqual(settings.configured.map(\.isStandard), [false, true])

        settings.remove(settings.configured[1])
        XCTAssertNil(settings.changed)
        XCTAssertEqual(applied, 2)
        XCTAssertEqual(settings.configured.map(\.name), ["moons"])
        XCTAssertEqual(settings.available.map(\.name), ["ruff"])
        XCTAssertFalse(text.contains("ruff"), text)
        XCTAssertTrue(text.contains(#"argv = ["moons"] # by hand"#), text)
    }

    func testAddLeavesATableWrittenSinceTheListWasRead() throws {
        try install("ruff")
        let settings = settings()
        let ruff = try XCTUnwrap(settings.available.first)
        let mine = """
        [language_servers.ruff]
        argv = ["ruff", "server", "--preview"]

        """
        try write(mine)

        settings.add(ruff)

        XCTAssertEqual(text, mine)
        XCTAssertEqual(applied, 0)
        XCTAssertEqual(settings.configured.first?.argv, ["ruff", "server", "--preview"])
        XCTAssertEqual(settings.configured.first?.isStandard, false)
    }

    func testRemoveLeavesATableChangedSinceTheListWasRead() throws {
        try install("ruff")
        let settings = settings()
        settings.add(try XCTUnwrap(settings.available.first))
        let shown = try XCTUnwrap(settings.configured.first)
        XCTAssertTrue(shown.isStandard)
        try write(text.replacingOccurrences(of: #""server""#, with: #""server", "--preview""#))
        let mine = text
        XCTAssertTrue(mine.contains("--preview"))

        settings.remove(shown)

        XCTAssertEqual(text, mine)
        XCTAssertEqual(applied, 1, "Only the Add")
        XCTAssertEqual(settings.changed, "ruff", "Its row says so")
        let changed = try XCTUnwrap(settings.configured.first)
        XCTAssertEqual(changed.argv, ["ruff", "server", "--preview"])
        XCTAssertFalse(changed.isStandard)
        settings.remove(changed)
        XCTAssertNil(settings.changed)
        XCTAssertFalse(text.contains("ruff"), text)
    }

    /// rustup's `rust-analyzer` is there, and runs only once the component is.
    func testRustupsStandInIsNotTheProgram() throws {
        try install("rustup")
        let proxy = bin.appendingPathComponent("rust-analyzer")
        let rustup = bin.appendingPathComponent("rustup")
        for link in [
            { try FileManager.default.createSymbolicLink(at: proxy, withDestinationURL: rustup) },
            { try FileManager.default.linkItem(at: rustup, to: proxy) },
        ] {
            try link()
            let settings = settings()
            XCTAssertTrue(settings.missing.contains { $0.name == "rust-analyzer" })
            XCTAssertFalse(settings.available.contains { $0.name == "rust-analyzer" })

            let toolchain = dir.appendingPathComponent("toolchains/stable/bin")
            try FileManager.default.createDirectory(at: toolchain, withIntermediateDirectories: true)
            XCTAssertTrue(FileManager.default.createFile(
                atPath: toolchain.appendingPathComponent("rust-analyzer").path, contents: Data(),
                attributes: [.posixPermissions: 0o755]))
            settings.refresh()
            XCTAssertTrue(settings.available.contains { $0.name == "rust-analyzer" })
            try FileManager.default.removeItem(at: dir.appendingPathComponent("toolchains"))
            try FileManager.default.removeItem(at: proxy)
        }
        // One of its own beside rustup.
        try install("rust-analyzer")
        XCTAssertTrue(settings().available.contains { $0.name == "rust-analyzer" })
    }

    func testFindsRustupsToolchains() {
        let home = URL(fileURLWithPath: "/Users/me")
        XCTAssertEqual(
            LanguageServerSettings.rustupToolchains(environment: [:], home: home).path,
            "/Users/me/.rustup/toolchains")
        XCTAssertEqual(
            LanguageServerSettings.rustupToolchains(environment: ["RUSTUP_HOME": "/opt/rustup"], home: home).path,
            "/opt/rustup/toolchains")
    }

    func testAFailureToTakeAChangeIsShownUntilAServerHasIt() {
        let settings = settings()
        settings.applied(failure: "no")
        XCTAssertEqual(settings.applyError, "no")
        settings.applied(failure: nil)
        XCTAssertNil(settings.applyError)
    }

    func testSaysWhyTheFileCannotBeReadAndWritesNothing() throws {
        try install("ruff")
        let settings = settings()
        let ruff = try XCTUnwrap(settings.available.first)
        try write("not toml [")

        settings.add(ruff)
        XCTAssertNotNil(settings.error)
        XCTAssertEqual(text, "not toml [")
        XCTAssertEqual(applied, 0)

        try write("")
        settings.refresh()
        XCTAssertNil(settings.error)
    }

    /// Every table Settings adds is one the server takes.
    func testTheRunningServerTakesEveryKnownServer() async throws {
        let host = try ServerHost(config: [
            "root_dir": dir.path, "quiet": true, "token": "t", "ip": "127.0.0.1", "port": 0,
        ])
        defer { host.stop() }
        let before = try await names(at: host)
        XCTAssertNil(before, "It has none, so it has no status")

        let tables = Dictionary(uniqueKeysWithValues: KnownLanguageServer.all.map { ($0.name, $0.table as Any) })
        try host.setLanguageServers(tables)
        let after = try await names(at: host)
        XCTAssertEqual(after, KnownLanguageServer.all.map(\.name).sorted())

        XCTAssertThrowsError(try host.setLanguageServers(["bad": ["argv": 4]]))
        try host.setLanguageServers([:])
        let last = try await names(at: host) ?? []
        XCTAssertEqual(last, [])
        host.stop()
        XCTAssertThrowsError(try host.setLanguageServers([:]))
    }

    private func names(at host: ServerHost) async throws -> [String]? {
        let server = try XCTUnwrap(ServerEndpoint(serverURL: host.url))
        var request = URLRequest(url: server.base.appendingPathComponent("lsp/status"))
        request.setValue("token t", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        let status = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        return (status?["specs"] as? [String: Any])?.keys.sorted()
    }
}
#endif
