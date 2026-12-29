import SwiftUI

/// A text file's editor: the shared editor in the document's web view (#1502).
#if os(macOS)
struct FileEditorView: NSViewRepresentable {
    let document: EditorDocument

    func makeNSView(context: Context) -> FileEditorContainer {
        let container = FileEditorContainer()
        container.page = document.filePage()
        return container
    }

    func updateNSView(_ container: FileEditorContainer, context: Context) {
        container.page = document.filePage()
        container.adoptIfFree()
    }
}
#else
struct FileEditorView: UIViewRepresentable {
    let document: EditorDocument
    /// True while its iPad tab isn't selected (#1227).
    var hidesFromAccessibility = false

    func makeUIView(context: Context) -> FileEditorContainer {
        let container = FileEditorContainer()
        container.page = document.filePage()
        return container
    }

    func updateUIView(_ container: FileEditorContainer, context: Context) {
        container.page = document.filePage()
        container.adoptIfFree()
        container.hidesFromAccessibility = hidesFromAccessibility
    }
}
#endif
