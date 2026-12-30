import SwiftUI

/// A rename a language server found to reach other files (#1575), as the
/// editor's page asks the person about it.
struct EditorRename: Identifiable, Equatable {
    struct File: Equatable {
        /// The file's contents path.
        var path: String
        /// How many places change in it.
        var places: Int
    }

    let id = UUID()
    var from: String
    var to: String
    var files: [File]

    init(from: String, to: String, files: [File]) {
        self.from = from
        self.to = to
        self.files = files
    }

    /// As the page sends it; nil for anything else.
    init?(body: [String: Any]) {
        guard let from = body["from"] as? String, let to = body["to"] as? String,
              let files = body["files"] as? [[String: Any]], !files.isEmpty
        else { return nil }
        self.init(from: from, to: to, files: [])
        for file in files {
            guard let path = file["path"] as? String, let places = file["places"] as? Int else { return nil }
            self.files.append(File(path: path, places: places))
        }
    }

    static func == (one: Self, other: Self) -> Bool {
        one.from == other.from && one.to == other.to && one.files == other.files
    }
}

/// Every file a rename changes, and the person's yes or no.
private struct EditorRenameSheet: View {
    let rename: EditorRename
    let answer: (Bool) -> Void

    @Environment(\.dynamicTypeSize) private var typeSize

    private var count: String { rename.files.count == 1 ? "1 file" : "\(rename.files.count) files" }

    /// `name` with a break allowed anywhere: a long one is split with a hyphen
    /// otherwise, which reads as part of it.
    private static func breakable(_ name: String) -> String {
        name.map(String.init).joined(separator: "\u{200B}")
    }

    private func title(_ shown: (String) -> String) -> String {
        "Rename “\(shown(rename.from))” to “\(shown(rename.to))” in \(count)?"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // All of it scrolls: large text can fill the sheet.
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    Text(title(Self.breakable))
                        .font(.headline)
                        .accessibilityLabel(title { $0 })
                    Text("The files are saved now. Undo covers only the file you are editing.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .padding(.bottom, 6)
                    ForEach(rename.files, id: \.path) { file in
                        HStack(alignment: .firstTextBaseline) {
                            Text(Self.breakable(file.path))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityLabel(file.path)
                            Text(file.places == 1 ? "1 change" : "\(file.places) changes")
                                .foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { answer(false) }
                    .keyboardShortcut(.cancelAction)
                Button("Rename") { answer(true) }
                    .keyboardShortcut(.defaultAction)
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("editor-rename-confirm")
            }
        }
        .padding(20)
        #if os(macOS)
        .frame(width: 460, height: 320)
        #else
        // At half height the largest text leaves the files out of sight.
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        #endif
    }
}

extension View {
    /// Asks about a rename the page of `document` wants to make in other files.
    func editorRename(of document: EditorDocument) -> some View {
        sheet(item: Binding(
            get: { document.renaming },
            // Put away without an answer, which is a no.
            set: { if $0 == nil { document.answerRename(false) } }
        )) { rename in
            EditorRenameSheet(rename: rename) { document.answerRename($0) }
        }
    }
}
