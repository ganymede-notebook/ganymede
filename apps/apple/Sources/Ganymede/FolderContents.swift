#if os(macOS)
import SwiftUI

/// What a sidebar row can do, handed down the tree.
struct FolderActions {
    var openPath: String?
    /// Whether a notebook, by server path, has a running kernel (#225).
    var isRunning: (String) -> Bool
    /// Whether a folder, by file URL, is expanded.
    var isExpanded: (URL) -> Binding<Bool>
    /// A click made this row the list's selection (#787).
    var select: (FolderEntry) -> Void
    /// A folder's contents were listed: the folder's URL as the contents
    /// were given it, and its rows (#791).
    var listed: ([FolderEntry], URL) -> Void
    var open: (FolderEntry) -> Void
    /// A click opened the file: `open`, then the keyboard goes back to the page.
    var openByClick: (FolderEntry) -> Void
    var openInNewTab: (FolderEntry) -> Void
    var newNotebook: (URL) -> Void
    var newTextFile: (URL) -> Void
    var newFolder: (URL) -> Void
    var reveal: (FolderEntry) -> Void
    var rename: (FolderEntry) -> Void
    var duplicate: (FolderEntry) -> Void
    var trash: (FolderEntry) -> Void
    var place: Place = .thisDevice
    /// Whether the menu items that change files are enabled: not while a
    /// file operation runs or the machine is offline (#753).
    var canChange = true
    /// The window's machine doesn't answer.
    var offline = false
    var machineName: String?
}

/// One folder's items; a subfolder lists its own when it is expanded.
struct FolderContents: View {
    let folder: URL
    let source: any FileSource
    let actions: FolderActions
    let generation: Int
    var onError: ((Error) -> Bool)? = nil
    @Environment(\.interfaceFonts) private var fonts
    @State private var entries: [FolderEntry] = []
    @State private var error: String?

    var body: some View {
        Group {
            ForEach(entries) { entry in
                if entry.isDirectory {
                    let isExpanded = actions.isExpanded(entry.url)
                    DisclosureGroup(isExpanded: isExpanded) {
                        FolderContents(folder: entry.url, source: source, actions: actions, generation: generation)
                    } label: {
                        FolderRowLabel(name: entry.name, isExpanded: isExpanded, select: { actions.select(entry) })
                            .contextMenu { menu(for: entry) }
                            // The label's row is the folder's selectable
                            // row (#787).
                            .tag(entry)
                    }
                } else {
                    let canOpen = entry.canOpen(in: actions.place)
                    // Not a `Button`: in a list with a selection it can keep
                    // the click from selecting the row (#787). A tap gesture
                    // alongside the list's own selects the row and opens it.
                    HStack {
                        InterfaceLabel(title: entry.title, systemImage: entry.isNotebook ? "book.pages" : "doc.text")
                        Spacer()
                        if entry.isNotebook, actions.isRunning(entry.serverPath) {
                            // Its kernel is running.
                            Circle()
                                .fill(ThemeColor(.ready))
                                .frame(width: fonts.length(6), height: fonts.length(6))
                                .accessibilityLabel("Kernel running")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                    // Only a file that can't open here is dimmed: the rest keeps
                    // the list's own tint and selected-row colour.
                    .opacity(canOpen ? 1 : 0.5)
                    .simultaneousGesture(
                        TapGesture().onEnded {
                            actions.select(entry)
                            if canOpen { actions.openByClick(entry) }
                        }
                    )
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(canOpen ? .isButton : [])
                    .accessibilityHint(canOpen ? "" : "Can't open here")
                    .accessibilityAction { if canOpen { actions.open(entry) } }
                    .padding(.vertical, fonts.length(1))
                    // The open notebook's row, in a quiet grey (#873), so it
                    // doesn't read as a second selection beside the
                    // system's own, which keeps the accent while the list
                    // has focus.
                    .listRowBackground(
                        entry.serverPath == actions.openPath
                            ? Color.primary.opacity(0.08) : Color.clear
                    )
                    .contextMenu { menu(for: entry) }
                    .tag(entry)
                }
            }
            if let error {
                // The sidebar's offline line says it once for all folders.
                if !actions.offline {
                    SidebarCaptionLine(text: error)
                }
            } else if entries.isEmpty {
                InterfaceRowText("No files").foregroundStyle(SidebarCaption())
            }
        }
        .onChange(of: folder) {
            entries = []
            error = nil
        }
        .task(id: "\(folder.absoluteString)#\(generation)") { await load() }
    }

    /// Runs as the view's task: a newer folder or refresh cancels it, and
    /// a cancelled listing changes nothing.
    private func load() async {
        do {
            let listed = try await source.list(folder)
            guard !Task.isCancelled else { return }
            entries = listed
            error = nil
            actions.listed(listed, folder)
        } catch {
            guard !Task.isCancelled else { return }
            if onError?(error) == true { return }
            self.error = FileSourceError.message(error, place: actions.place, machineName: actions.machineName)
        }
    }

    @ViewBuilder
    private func menu(for entry: FolderEntry) -> some View {
        if entry.isDirectory {
            Button("Open in New Tab") { actions.openInNewTab(entry) }
            Button("New Notebook Here") { actions.newNotebook(entry.url) }
                .disabled(actions.offline)
            Button("New Text File Here…") { actions.newTextFile(entry.url) }
                .disabled(!actions.canChange)
            Button("New Folder Here") { actions.newFolder(entry.url) }
                .disabled(!actions.canChange)
        } else {
            Button("Open") { actions.open(entry) }
                .disabled(!entry.canOpen(in: actions.place))
            if entry.isNotebook {
                Button("Open in New Tab") { actions.openInNewTab(entry) }
            }
        }
        Divider()
        Button("Rename…") { actions.rename(entry) }
            .disabled(!actions.canChange)
        // A machine's contents API copies files, not folders.
        if actions.place.isThisDevice || !entry.isDirectory {
            Button("Duplicate") { actions.duplicate(entry) }
                .disabled(!actions.canChange)
        }
        if actions.place.isThisDevice {
            Button("Show in Finder") { actions.reveal(entry) }
        }
        Divider()
        Button(RemoveAction(place: actions.place).menuTitle) { actions.trash(entry) }
            .disabled(!actions.canChange)
    }
}

/// A sentence the sidebar says in a row of its own, such as a folder's error,
/// in a caption that wraps rather than being cut (#1518).
struct SidebarCaptionLine: View {
    let text: String

    var body: some View {
        InterfaceRowText(text, style: .caption, wraps: true).foregroundStyle(SidebarCaption())
    }
}

/// The Files list's rows above the folder: that the machine doesn't answer,
/// and that the start folder is missing (#827).
struct FolderSidebarLeadingRows: View {
    let reachable: Bool
    let machineName: String?
    let serverStopped: Bool
    let notice: String?
    let onDismissNotice: () -> Void

    var body: some View {
        if !reachable {
            MachineOfflineLine(machineName: machineName, serverStopped: serverStopped)
        }
        if let notice {
            StartFolderNoticeRow(message: notice, dismiss: onDismissNotice)
        }
    }
}

/// The sidebar's line for a machine that doesn't answer.
struct MachineOfflineLine: View {
    let machineName: String?
    let serverStopped: Bool

    var body: some View {
        SidebarCaptionLine(text: MachineOfflineCaption.text(machineName: machineName, serverStopped: serverStopped))
    }
}
#endif
