#if os(macOS)
import SwiftUI

// What Find says while it has no rows (#879). While a size is set it is a row
// under the files' heading (#1518): over the middle of the list, where it is
// otherwise, larger text covers a heading in a short window.

extension FindLayout.Status {
    /// The words for it; nil for none.
    var message: String? {
        switch self {
        case .none: nil
        case .searching: "Searching…"
        case .nothing(let stoppedEarly): stoppedEarly ? "No matches in the files searched" : "No matches"
        }
    }
}

/// Find's files section: the heading, its rows and, while a size is set, the
/// status.
struct FindFilesSection<Rows: View>: View {
    let title: String
    let status: FindLayout.Status
    @ViewBuilder let rows: Rows
    @Environment(\.interfaceFonts) private var fonts

    var body: some View {
        Section {
            rows
            if fonts.size != nil, let message = status.message {
                InterfaceRowText(message).foregroundStyle(SidebarCaption())
            }
        } header: {
            Text(title).interfaceHeader()
        }
    }
}

/// The status over the middle of the list, while no size is set.
struct FindStatusOverlay: View {
    let status: FindLayout.Status
    @Environment(\.interfaceFonts) private var fonts

    var body: some View {
        if fonts.size == nil, let message = status.message {
            Text(message).foregroundStyle(SidebarCaption())
        }
    }
}
#endif
