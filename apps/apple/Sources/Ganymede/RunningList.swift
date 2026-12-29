#if os(macOS)
import SwiftUI

/// Kernels that keep running when their notebook is closed or another is
/// opened, to find and shut down (#225): the navigator's Running tab (#246).
struct RunningList: View {
    var place: Place = .thisDevice
    var page: PageModel?
    var onOpenNotebook: (String) -> Void = { _ in }
    /// Terminals in any window (#246).
    var terminals = OpenTerminals.shared
    @State private var watcher = PageMemoryWatcher()
    @Environment(\.interfaceFonts) private var fonts

    var body: some View {
        let sessions = page?.state.sessions ?? []
        List {
            Section {
                ForEach(sessions) { session in
                    KernelRow(session: session, place: place, page: page, onOpenNotebook: onOpenNotebook)
                }
                if sessions.isEmpty {
                    InterfaceRowText("No kernels running").foregroundStyle(SidebarCaption())
                }
            } header: {
                Text("Kernels").interfaceHeader()
            }
            Section {
                ForEach(terminals.entries) { terminal in
                    Button(action: terminal.reveal) {
                        InterfaceTitleRow(title: terminal.title, systemImage: "terminal", lineLimit: 1) {
                            Text(terminal.inPanel ? "Panel" : "Tab")
                                .foregroundStyle(SidebarCaption()).font(fonts.font(.caption))
                                .interfaceCaption()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(terminal.title)
                    .contextMenu {
                        Button("Show", action: terminal.reveal)
                        Divider()
                        Button("Close Terminal", action: terminal.close)
                    }
                }
                if terminals.entries.isEmpty {
                    InterfaceRowText("No terminals open").foregroundStyle(SidebarCaption())
                }
            } header: {
                Text("Terminals").interfaceHeader()
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .accessibilityIdentifier("running-list")
        // The page asks the server for each kernel's memory only while
        // the list shows (#241).
        .onAppear { watcher.update(page: page, visible: true) }
        .onChange(of: page.map(ObjectIdentifier.init)) { _, _ in
            watcher.update(page: page, visible: true)
        }
        .onDisappear { watcher.update(page: nil, visible: false) }
    }
}

/// A running kernel in the Running list: its notebook, kernel and memory.
struct KernelRow: View {
    let session: PageState.Session
    var place: Place = .thisDevice
    var page: PageModel?
    var onOpenNotebook: (String) -> Void
    @Environment(\.interfaceFonts) private var fonts

    var body: some View {
        Button {
            open()
        } label: {
            InterfaceTitleRow(title: session.title, systemImage: "bolt.fill") {
                if let kernel = session.kernel {
                    Text(kernel).foregroundStyle(SidebarCaption()).font(fonts.font(.caption)).interfaceCaption()
                }
                if let memory = session.memoryLabel {
                    Text(memory)
                        .foregroundStyle(SidebarCaption())
                        .font(fonts.font(.caption).monospacedDigit())
                        .interfaceCaption()
                        .help("Kernel memory")
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(helpText)
        .contextMenu {
            Button("Open") { open() }
            Divider()
            Button("Shut Down Kernel") { page?.run("shutdown-kernel", arg: session.id) }
                .disabled(page == nil)
        }
    }

    private func open() {
        WorkspaceTabs.openOrFocus(
            WindowTarget.file(serverPath: session.path, in: place),
            serverPath: session.path,
            in: page,
            fallback: onOpenNotebook
        )
    }

    /// The path, the kernel, its state and its memory: a large size may leave
    /// no room for the last ones in the row.
    var helpText: String {
        var parts = [session.path]
        if let kernel = session.kernel { parts.append(kernel) }
        if let state = session.state { parts.append(PageState.statusLabel(state)) }
        if let memory = session.memoryLabel { parts.append(memory) }
        return parts.joined(separator: " · ")
    }
}
#endif
