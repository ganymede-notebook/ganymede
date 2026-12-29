import SwiftUI

#if os(macOS)
/// One-line notice at the top of a machine window when its server is on a
/// loopback address and failed a `ThisMacVerifier` check (#887): names the
/// failed check and what to do, and goes away once the window is upgraded
/// to This Mac.
struct ThisMacNoticeBar: View {
    let message: String

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(.orange)
                    .accessibilityHidden(true)
                Text(message)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
            }
            .font(.caption)
            .foregroundStyle(.primary)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.bar)
            .help(message)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("this-mac-notice")
            .accessibilityLabel(message)
            Divider()
        }
    }
}
#endif

/// Files section header in the native sidebar (#827): when inside a subfolder
/// on a connected machine (`parent != nil`), offers a back button to step up
/// toward the server root.
struct FilesSectionHeader: View {
    let title: String
    let parent: URL?
    var preserveCase = false
    let onGoUp: (URL) -> Void

    var body: some View {
        if let parent {
            let parentName = FolderEntry.serverPath(parent).isEmpty ? "/" : parent.lastPathComponent
            Button {
                onGoUp(parent)
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.left")
                    Text(title)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            #if os(macOS)
            .buttonStyle(.plain)
            #else
            .buttonStyle(.borderless)
            .foregroundStyle(.secondary)
            #endif
            .textCase(nil)
            .help("Go up to \(parentName)")
            .accessibilityLabel("Go up to \(parentName)")
        } else if preserveCase {
            Text(title)
                .textCase(nil)
        } else {
            Text(title)
        }
    }
}
