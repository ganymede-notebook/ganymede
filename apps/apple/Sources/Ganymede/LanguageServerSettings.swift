#if os(macOS)
import AppKit
import Foundation
import SwiftUI

/// A language server in `ganymede.toml`: a `[language_servers.<name>]` table.
struct ConfiguredLanguageServer: Identifiable, Equatable {
    let name: String
    let title: String
    let argv: [String]
    let languages: [String]
    /// The table as it was read.
    let table: NSDictionary

    var id: String { name }
    /// The table is the one Add writes, so removing it loses nothing.
    var isStandard: Bool {
        KnownLanguageServer.all.first { $0.name == name }.map { table.isEqual(to: $0.table) } ?? false
    }
    /// `argv = []` turns a server off without removing its table.
    var isOff: Bool { argv.isEmpty }
    /// The program's name, whether it is given alone or with its folder.
    var program: String { argv.first.map { ($0 as NSString).lastPathComponent } ?? "" }

    /// The servers of a decoded `ganymede.toml`, by title.
    static func all(in config: [String: Any]) -> [ConfiguredLanguageServer] {
        let tables = config["language_servers"] as? [String: Any] ?? [:]
        return tables.compactMap { name, value in
            guard let table = value as? [String: Any] else { return nil }
            let title = table["display_name"] as? String ?? ""
            return ConfiguredLanguageServer(
                name: name,
                title: title.isEmpty ? name : title,
                argv: table["argv"] as? [String] ?? [],
                languages: table["languages"] as? [String] ?? [],
                table: NSDictionary(dictionary: table))
        }
        .sorted { ($0.title.lowercased(), $0.name) < ($1.title.lowercased(), $1.name) }
    }
}

/// A language server Settings offers, with the table it adds. The names and
/// tables are those the documentation gives (docs/frontends.md,
/// apps/web/docs/apps-code.md).
struct KnownLanguageServer: Identifiable, Equatable {
    let name: String
    let title: String
    let argv: [String]
    let languages: [String]
    var mimeTypes: [String] = []
    /// The command that installs it.
    let install: String

    var id: String { name }
    var program: String { argv[0] }

    var table: [String: Any] {
        var table: [String: Any] = ["argv": argv, "languages": languages, "display_name": title]
        if !mimeTypes.isEmpty { table["mime_types"] = mimeTypes }
        return table
    }

    static let all = [
        KnownLanguageServer(
            name: "typescript-language-server", title: "TypeScript and JavaScript",
            argv: ["typescript-language-server", "--stdio"],
            languages: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
            // JupyterLab matches notebooks by these.
            mimeTypes: ["text/x.typescript", "application/typescript", "text/javascript"],
            install: "npm install -g typescript-language-server typescript@5"),
        KnownLanguageServer(
            name: "pyright", title: "Python (Pyright)",
            argv: ["pyright-langserver", "--stdio"], languages: ["python"],
            mimeTypes: ["text/x-python", "text/x-ipython"],
            install: "npm install -g pyright"),
        KnownLanguageServer(
            name: "ruff", title: "Python (Ruff)",
            argv: ["ruff", "server"], languages: ["python"],
            mimeTypes: ["text/x-python", "text/x-ipython"],
            install: "brew install ruff"),
        KnownLanguageServer(
            name: "vscode-html", title: "HTML",
            argv: ["vscode-html-language-server", "--stdio"], languages: ["html"],
            install: "npm install -g vscode-langservers-extracted"),
        KnownLanguageServer(
            name: "vscode-css", title: "CSS",
            argv: ["vscode-css-language-server", "--stdio"], languages: ["css", "scss"],
            install: "npm install -g vscode-langservers-extracted"),
        KnownLanguageServer(
            name: "rust-analyzer", title: "Rust",
            argv: ["rust-analyzer"], languages: ["rust"],
            install: "rustup component add rust-analyzer"),
        KnownLanguageServer(
            name: "gopls", title: "Go",
            argv: ["gopls"], languages: ["go"],
            install: "brew install gopls"),
    ]
}

/// What Settings › Kernels lists and offers: the servers in `ganymede.toml`,
/// and the known ones that aren't there. Both servers on this Mac read them
/// from that file, so a change is written there first, then `apply` gives it
/// to those running.
@MainActor
@Observable
final class LanguageServerSettings {
    private(set) var configured: [ConfiguredLanguageServer] = []
    /// Known servers whose program is on this Mac, not in the file.
    private(set) var available: [KnownLanguageServer] = []
    /// Known servers whose program isn't.
    private(set) var missing: [KnownLanguageServer] = []
    /// The configured ones whose program isn't found, by name.
    private(set) var notFound: Set<String> = []
    /// The server that Remove left, as its table had changed since it was
    /// shown. Its row says so.
    private(set) var changed: String?
    /// Why the file couldn't be read or written.
    private(set) var error: String?
    /// Why the app's server didn't take the last change. It does when it
    /// starts again.
    private(set) var applyError: String?

    @ObservationIgnored private let store: any GanymedeConfigStore
    @ObservationIgnored private let path: () -> String
    @ObservationIgnored private let toolchains: URL
    @ObservationIgnored private let apply: () -> Void

    /// `path` is the PATH programs are looked for on: the app's own, which it
    /// takes from the login shell (`LoginShell`), as its server does.
    /// `toolchains` is rustup's folder of them.
    init(
        store: any GanymedeConfigStore,
        path: @escaping () -> String = { getenv("PATH").map { String(cString: $0) } ?? "" },
        toolchains: URL = LanguageServerSettings.rustupToolchains(),
        apply: @escaping () -> Void
    ) {
        self.store = store
        self.path = path
        self.toolchains = toolchains
        self.apply = apply
    }

    /// Reads the file and looks for the programs again.
    func refresh() {
        changed = nil
        do {
            show(try store.read())
            error = nil
        } catch {
            show([:])
            self.error = error.localizedDescription
        }
    }

    func add(_ server: KnownLanguageServer) {
        // Written since the list was read, by hand or by another program: that
        // one stays as it is.
        write(server.name, server.table) { $0 == nil }
    }

    /// The app's server took the last change or started with the file as it
    /// is, or why it didn't take it.
    func applied(failure: String?) { applyError = failure }

    /// Removes the table `server` was read from. One changed since stays, and
    /// the list shows it as it is now.
    func remove(_ server: ConfiguredLanguageServer) {
        write(server.name, NSNull()) { $0 == nil || $0 == server.table }
        if error == nil, configured.contains(where: { $0.name == server.name }) { changed = server.name }
    }

    /// Writes `value` for `name` when `allowed` takes the table there now.
    private func write(_ name: String, _ value: Any, if allowed: (NSDictionary?) -> Bool) {
        do {
            let tables = try store.read()["language_servers"] as? [String: Any]
            let now = (tables?[name] as? [String: Any]).map { NSDictionary(dictionary: $0) }
            if allowed(now) {
                try store.set(["language_servers": [name: value]])
                apply()
            }
            refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func show(_ config: [String: Any]) {
        let folders = path().split(separator: ":").map(String.init)
        configured = ConfiguredLanguageServer.all(in: config)
        notFound = Set(configured.filter { !$0.isOff && !finds($0.argv[0], in: folders) }.map(\.name))
        let programs = Set(configured.map(\.program))
        let names = Set(configured.map(\.name))
        let others = KnownLanguageServer.all.filter { !names.contains($0.name) && !programs.contains($0.program) }
        available = others.filter { finds($0.program, in: folders) }
        missing = others.filter { !finds($0.program, in: folders) }
    }

    /// Whether `program` can be started: a path as it is, a name on `folders`.
    private func finds(_ program: String, in folders: [String]) -> Bool {
        let candidates = program.contains("/")
            ? [program] : folders.map { ($0 as NSString).appendingPathComponent(program) }
        return candidates.contains { path in
            var isFolder: ObjCBool = false
            return FileManager.default.fileExists(atPath: path, isDirectory: &isFolder)
                && !isFolder.boolValue && FileManager.default.isExecutableFile(atPath: path)
                && (!Self.isRustupProxy(path) || toolchainsHave((program as NSString).lastPathComponent))
        }
    }

    /// rustup puts a `rust-analyzer` beside itself that only says the component
    /// is missing until it is added. It is rustup's own file: a link to it, or
    /// the same file under another name.
    private static func isRustupProxy(_ path: String) -> Bool {
        let url = URL(fileURLWithPath: path)
        guard url.lastPathComponent != "rustup" else { return false }
        func file(_ url: URL) -> NSObjectProtocol? {
            (try? url.resolvingSymlinksInPath().resourceValues(forKeys: [.fileResourceIdentifierKey]))?
                .fileResourceIdentifier
        }
        guard let it = file(url), let rustup = file(url.deletingLastPathComponent().appendingPathComponent("rustup"))
        else { return false }
        return it.isEqual(rustup)
    }

    private func toolchainsHave(_ program: String) -> Bool {
        let all = try? FileManager.default.contentsOfDirectory(at: toolchains, includingPropertiesForKeys: nil)
        return (all ?? []).contains {
            FileManager.default.isExecutableFile(atPath: $0.appendingPathComponent("bin/\(program)").path)
        }
    }

    nonisolated static func rustupToolchains(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        home: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        let rustup = environment["RUSTUP_HOME"].map { URL(fileURLWithPath: $0) }
            ?? home.appendingPathComponent(".rustup")
        return rustup.appendingPathComponent("toolchains")
    }
}

/// Settings › Kernels (#1578): the language servers this Mac's own Ganymede servers
/// run.
struct LanguageServersSection: View {
    let settings: LanguageServerSettings
    /// That the background server still uses earlier settings, and why it
    /// couldn't restart.
    var restartNote: String?
    var restartError: String?
    /// The server whose removal is asked about.
    @State private var removing: ConfiguredLanguageServer?

    var body: some View {
        Section {
            ForEach(settings.configured) { row($0) }
            if settings.configured.isEmpty, settings.error == nil {
                Text("No language servers.").foregroundStyle(.secondary)
            }
            ForEach(settings.available) { server in
                HStack {
                    names(server.title, "\(server.program) is on this Mac")
                    Spacer()
                    Button("Add") { settings.add(server) }
                        .accessibilityLabel("Add \(server.title)")
                        .accessibilityIdentifier("language-server-add-\(server.name)")
                }
            }
            if !settings.missing.isEmpty {
                DisclosureGroup("Not on This Mac") {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(settings.missing) { server in
                            HStack {
                                names(server.title, server.install, monospaced: true)
                                Spacer()
                                Button("Copy") { copyToPasteboard(server.install) }
                                    .accessibilityLabel("Copy the command that installs \(server.title)")
                            }
                        }
                    }
                    .padding(.leading, 12)
                    .padding(.vertical, 4)
                }
            }
            if let error = settings.error {
                Text("Ganymede couldn’t read or change ganymede.toml: \(error)")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            if let error = settings.applyError {
                Text("The app’s server uses this once Ganymede is opened again: \(error)")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            if let restartNote {
                Text(restartNote).font(.caption).foregroundStyle(.secondary)
            }
            if let restartError {
                Text("Could not restart the background server: \(restartError)")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        } header: {
            HStack {
                Text("Language Servers")
                Spacer()
                Button("Refresh") { settings.refresh() }
                    .accessibilityLabel("Refresh language servers")
            }
        } footer: {
            Text("They add problems, completion, documentation and renames for text files and Python cells. Ganymede starts one when a file or notebook in its language opens, with your permissions. What is open now uses a server added here once it is opened again. They are kept in ganymede.toml. You can add others or change them there. A server that is running reads the file when it restarts, or at the next Add or Remove here.")
        }
        .onAppear { settings.refresh() }
        .confirmationDialog(
            "Remove \(removing?.title ?? "")?",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
            presenting: removing
        ) { server in
            Button("Remove", role: .destructive) { settings.remove(server) }
                .accessibilityIdentifier("language-server-remove-confirm")
        } message: { server in
            Text("Its settings in ganymede.toml, [language_servers.\(server.name)], were written outside this window. Add can’t bring them back.")
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            settings.refresh()
        }
    }

    private func row(_ server: ConfiguredLanguageServer) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                names(server.title, detail(server))
                if settings.notFound.contains(server.name) {
                    Text("\(server.argv[0]) isn’t on this Mac")
                        .font(.caption)
                        .foregroundStyle(.red)
                }
                if settings.changed == server.name {
                    Text("Not removed: it changed in ganymede.toml meanwhile. This is how it is now.")
                        .font(.caption)
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("language-server-changed-\(server.name)")
                }
            }
            Spacer()
            Button("Remove") {
                if server.isStandard { settings.remove(server) } else { removing = server }
            }
                .accessibilityLabel("Remove \(server.title)")
                .accessibilityIdentifier("language-server-remove-\(server.name)")
        }
    }

    private func detail(_ server: ConfiguredLanguageServer) -> String {
        let command = server.isOff ? "Off" : KernelSpecs.shellCommand(server.argv)
        return ([command] + (server.languages.isEmpty ? [] : [server.languages.joined(separator: ", ")]))
            .joined(separator: " · ")
    }

    private func names(_ title: String, _ detail: String, monospaced: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            Text(detail)
                .font(monospaced ? .system(.caption, design: .monospaced) : .caption)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
    }
}
#endif
