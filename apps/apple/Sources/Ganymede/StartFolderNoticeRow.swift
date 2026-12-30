import SwiftUI

/// Dismissible notice row shown in the Files tab when a machine's configured
/// start folder was missing on the server and the listing fell back to `/`
/// (#827).
struct StartFolderNoticeRow: View {
    let message: String
    let dismiss: () -> Void
    @Environment(\.interfaceFonts) private var interfaceFonts

    /// Larger, its words would break and push the files out of a narrow
    /// sidebar.
    private var fonts: InterfaceFonts { interfaceFonts.capped(at: 18) }

    var body: some View {
        HStack(alignment: .top, spacing: fonts.length(6)) {
            Image(systemName: "exclamationmark.triangle")
                .interfaceText()
                .foregroundStyle(.orange)
                .accessibilityHidden(true)
            Text(message)
                .font(fonts.font(.caption))
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
                // A list row's text is one line, which has no room when large.
                .transformEnvironment(\.lineLimit) { [fonts] in if fonts.size != nil { $0 = nil } }
            Spacer(minLength: fonts.length(4))
            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(fonts.font(.caption2, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Dismiss")
            .accessibilityLabel("Dismiss start folder notice")
        }
        .padding(.vertical, fonts.length(2))
        .environment(\.interfaceFonts, fonts)
    }
}
