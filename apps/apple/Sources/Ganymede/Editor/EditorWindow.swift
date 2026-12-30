import SwiftUI

/// A window, or on iPhone a full-screen view, editing one text file on the
/// app's own server or a connected machine's mount (#122, #855). It reloads
/// the file when it changes on disk and there are no edits, and asks what
/// to do when there are.
struct EditorWindow: View {
    @State private var document: EditorDocument
    /// True while the tab holding it isn't selected: its page is then out of
    /// the accessibility tree (#1227).
    var hidesFromAccessibility = false
    #if os(macOS)
    private let ownWindow: Bool
    @Environment(\.openWindow) private var openWindow
    #endif
    #if os(iOS)
    @Environment(AppModel.self) private var model
    /// Shown on iPhone, where the editor covers the notebook: closes it.
    var onClose: (() -> Void)?
    /// True when hosted inside an iPad tab in `IPadTabHost`, where the tab
    /// strip and shared iPad toolbar own navigation title, Save, and Close.
    var embeddedInTab = false
    @State private var confirmingClose = false
    /// Shows another file, where a definition is (#1570).
    private var openFile: ((EditorRequest, EditorPosition) -> Void)?
    #endif

    #if os(macOS)
    init(request: EditorRequest, ownWindow: Bool = true) {
        _document = State(initialValue: EditorDocument(request))
        self.ownWindow = ownWindow
    }

    init(document: EditorDocument, ownWindow: Bool = true, hidesFromAccessibility: Bool = false) {
        _document = State(initialValue: document)
        self.ownWindow = ownWindow
        self.hidesFromAccessibility = hidesFromAccessibility
    }
    #else
    init(
        request: EditorRequest, embeddedInTab: Bool = false, openFile: ((EditorRequest, EditorPosition) -> Void)? = nil,
        onClose: (() -> Void)? = nil
    ) {
        _document = State(initialValue: EditorDocument(request))
        self.openFile = openFile
        self.embeddedInTab = embeddedInTab
        self.onClose = onClose
    }

    /// A document that outlives this view: an iPad tab keeps it alive across
    /// tab switches.
    init(
        document: EditorDocument, embeddedInTab: Bool = false, hidesFromAccessibility: Bool = false,
        openFile: ((EditorRequest, EditorPosition) -> Void)? = nil, onClose: (() -> Void)? = nil
    ) {
        _document = State(initialValue: document)
        self.openFile = openFile
        self.embeddedInTab = embeddedInTab
        self.hidesFromAccessibility = hidesFromAccessibility
        self.onClose = onClose
    }
    #endif

    /// The window's title: the file, and on the Mac the name of the machine
    /// whose it is (#855), as a machine's notebook window has it; the id
    /// when the remote is gone.
    private var title: String {
        #if os(macOS)
        guard let machine = document.machine else { return document.name }
        return "\(document.name) · \(AppModel.shared.machineName(machine) ?? machine)"
        #else
        document.name
        #endif
    }

    var body: some View {
        VStack(spacing: 0) {
            if document.changedOnDisk {
                bar("“\(document.name)” changed on disk, and has unsaved edits here.") {
                    Button("Use the File on Disk") { Task { await document.load() } }
                    Button("Save Mine") { Task { await document.overwrite() } }
                }
            } else if document.missing {
                bar(document.missingNotice) {
                    Button("Save It Here Again") { Task { await document.overwrite() } }
                }
            } else if document.loaded, let problem = document.problem {
                bar(problem) {
                    Button("Try Again") { Task { await document.retry() } }
                }
            }
            if document.loaded, let notice = document.notice {
                bar(notice) {
                    Button("Dismiss") { document.notice = nil }
                }
                .accessibilityIdentifier("editor-notice")
            }
            if document.loaded {
                FileEditorView(document: document, hidesFromAccessibility: hidesFromAccessibility)
            } else if let problem = document.problem {
                VStack(spacing: 12) {
                    Text(problem)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                    Button("Try Again") { Task { await document.load() } }
                }
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onAppear { document.openFile = showFile }
        #if os(macOS)
        .task {
            // A document shown before keeps its edits; the poll below
            // still notices changes on disk.
            if !document.loaded { await document.load() }
            // Changes on disk, from another app or a kernel.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                await document.checkForChanges()
            }
        }
        .modifier(OwnEditorWindow(enabled: ownWindow, title: title, document: document))
        #else
        .modifier(IOSEditorChrome(
            enabled: !embeddedInTab,
            title: title,
            document: document,
            onClose: leave,
            confirmingClose: $confirmingClose
        ))
        .task {
            // A document shown before keeps its edits; the poll below
            // still notices changes on disk.
            if !document.loaded { await document.load() }
            // Changes on disk, from another app or a kernel.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                await document.checkForChanges()
            }
        }
        // iOS may end a scene in the background without asking, so dirty
        // edits are saved on the way there while holding off shared SSH tunnel
        // teardown until the save completes or times out (#1066).
        .editorBackgroundSave(document: document, model: model)
        .confirmationDialog(
            "Save the changes to “\(document.name)”?", isPresented: $confirmingClose, titleVisibility: .visible
        ) {
            Button("Save") {
                Task {
                    if await document.save() { leave?() }
                }
            }
            Button("Don’t Save", role: .destructive) { leave?() }
        }
        #endif
    }

    private func showFile(_ request: EditorRequest, at position: EditorPosition) {
        #if os(macOS)
        EditorDocument.willShow(request, at: position)
        WorkspaceTabs.openEditor(request, preferredWindow: document.window) { openWindow(value: $0) }
        #else
        // A tab stays; the iPhone's screen shows the other file in this one's place.
        guard !embeddedInTab else {
            openFile?(request, position)
            return
        }
        Task {
            await document.giveWay { openFile?(request, position) }
        }
        #endif
    }

    #if os(iOS)
    /// Closes the iPhone's screen, and with it the file's connections.
    private var leave: (() -> Void)? {
        onClose.map { close in
            {
                document.leave()
                close()
            }
        }
    }
    #endif

    private func bar<Buttons: View>(_ message: String, @ViewBuilder buttons: () -> Buttons) -> some View {
        HStack {
            Text(message)
                .font(.callout)
                .foregroundStyle(.secondary)
                .lineLimit(3)
            Spacer()
            buttons()
        }
        .padding(8)
        .background(.bar)
    }
}

#if os(macOS)
private struct OwnEditorWindow: ViewModifier {
    let enabled: Bool
    let title: String
    let document: EditorDocument

    func body(content: Content) -> some View {
        if enabled {
            content
                .navigationTitle(title)
                .toolbar {
                    ToolbarItem(placement: .primaryAction) {
                        Button("Save") { Task { await document.save() } }
                            .disabled(!document.dirty)
                    }
                }
                .frame(minWidth: 480, minHeight: 320)
                .background(WindowReader { document.attach(to: $0) })
                .focusedSceneValue(\.editorDocument, document)
                .onReceive(NotificationCenter.default.publisher(for: NSWindow.willCloseNotification)) { note in
                    guard let window = document.window, note.object as? NSWindow === window else { return }
                    document.leave()
                }
        } else {
            content
        }
    }
}
#else
private struct IOSEditorChrome: ViewModifier {
    let enabled: Bool
    let title: String
    let document: EditorDocument
    let onClose: (() -> Void)?
    @Binding var confirmingClose: Bool

    func body(content: Content) -> some View {
        if enabled {
            content
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if let onClose {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Close") {
                                if document.dirty { confirmingClose = true } else { onClose() }
                            }
                            .accessibilityIdentifier("editor-close-button")
                        }
                    }
                    ToolbarItem(placement: .primaryAction) {
                        Button("Save") { Task { await document.save() } }
                            .disabled(!document.dirty)
                            .accessibilityIdentifier("editor-save-button")
                    }
                }
        } else {
            content
        }
    }
}
#endif
