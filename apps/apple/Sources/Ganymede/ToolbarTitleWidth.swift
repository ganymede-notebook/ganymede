#if os(macOS)
import AppKit
import Observation
import SwiftUI

/// The most width the Mac toolbar's notebook title may take (#1561). The
/// title gives way first: an item that doesn't fit beside it goes into the
/// toolbar's overflow menu, the kernel's chip and Run with it.
enum ToolbarTitleWidth {
    // Measured on macOS 26 from the frames a UI test reads.

    /// The gap after the sidebar.
    static let leading: CGFloat = 4
    /// The window buttons and the sidebar button, with no sidebar.
    static let leadingWithoutSidebar: CGFloat = 148
    /// Run's capsule (124), Share, More and Inspector's (119), the gaps
    /// before and after them (20), and 4 to spare.
    static let controls: CGFloat = 267
    /// A button that comes and goes. Trust was measured (44 and its gap);
    /// Access, Unmute and the update button are taken to be the same. The
    /// journal picker (172 and its gaps) is 4.
    static let extraWidth: CGFloat = 48
    /// The room around the title's words in its item.
    static let titlePadding: CGFloat = 24
    /// The title keeps this much, however narrow the window.
    static let narrowest: CGFloat = 80
    /// The title never takes more than this.
    static let widest: CGFloat = 320
    /// A detail column wider than this counts as this: the title is at
    /// `widest` there with every extra and a chip of up to 700 points, so
    /// resizing a wide window doesn't draw the toolbar again.
    static let widestDetail: CGFloat = 1850

    /// The widest state word, whose width the chip's state part holds: a
    /// chip that grows with "Running" and shrinks to "Idle" would shift
    /// every item after it (#867). "Connecting" is wider than "Restarting"
    /// (69.7pt against 62.1pt in the system font at 13pt).
    static let widestState = "Connecting"

    /// The chip's mark, spacings, chevron and button padding.
    private static let chipFurniture: CGFloat = 65

    /// The title's cap. `detailWidth` is the detail column's, 0 or less
    /// before it is measured; `extras` counts the items that come and go,
    /// in `extraWidth`s.
    static func most(detailWidth: CGFloat, sidebarShown: Bool, chipWidth: CGFloat, extras: Int) -> CGFloat {
        guard detailWidth > 0 else { return widest }
        let room = detailWidth
            - (sidebarShown ? leading : leadingWithoutSidebar)
            - chipWidth
            - controls
            - CGFloat(extras) * extraWidth
            - titlePadding
        return min(max(room, narrowest), widest)
    }

    /// The room of the items that come and go, in `extraWidth`s.
    static func extras(_ page: PageState, muted: Bool, updateReady: Bool) -> Int {
        var extras = 0
        if muted { extras += 1 }
        if !page.trusted { extras += 1 }
        if !(page.accessWanted ?? []).isEmpty { extras += 1 }
        if page.showsJournalPicker { extras += 4 }
        if updateReady { extras += 1 }
        return extras
    }

    /// The chip's first words. A console has a kernel but no status line
    /// (`HeaderStatus.make` is for notebooks), so its chip names the kernel
    /// alone.
    static func chipLead(header: HeaderStatus?, kernelName: String?) -> String {
        header?.chipLead ?? kernelName ?? "Kernel"
    }

    /// The kernel chip's width: its words, with the widest state where it
    /// has one, so the title keeps its width as the state changes.
    static func chipWidth(header: HeaderStatus?, kernelName: String?) -> CGFloat {
        var words = chipLead(header: header, kernelName: kernelName)
        if header?.chipState != nil { words += " · " + widestState }
        let font = NSFont.systemFont(ofSize: NSFont.systemFontSize)
        return ceil((words as NSString).size(withAttributes: [.font: font]).width) + chipFurniture
    }
}

/// The Mac window's detail column, in whole points; 0 before it is measured.
@MainActor
@Observable
final class DetailColumnWidth {
    var points: CGFloat = 0

    init(points: CGFloat = 0) { self.points = points }
}

/// A notebook's title in the Mac toolbar, with the save part under it where
/// there is something to say.
struct NotebookToolbarTitle: View {
    let title: String
    let header: HeaderStatus?
    let detailWidth: DetailColumnWidth
    let sidebarShown: Bool
    let kernelName: String?
    /// `ToolbarTitleWidth.extras`.
    let extras: Int

    /// The most the title may take beside the items there are now (#1561).
    private var mostWidth: CGFloat {
        ToolbarTitleWidth.most(
            detailWidth: detailWidth.points,
            sidebarShown: sidebarShown,
            chipWidth: ToolbarTitleWidth.chipWidth(header: header, kernelName: kernelName),
            extras: extras)
    }

    /// Both lines in full: either can be cut.
    private var help: String {
        [title, header?.saveNote].compactMap { $0 }.joined(separator: "\n")
    }

    private var saveNoteStyle: AnyShapeStyle {
        header?.saveNeedsAttention == true ? AnyShapeStyle(Color.red) : AnyShapeStyle(.secondary)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title)
                .font(.headline)
                // The page's own heading colour (#892, #856): driven by the
                // active theme in light and dark appearance.
                .foregroundStyle(ThemeColor(.titleText))
                .lineLimit(1)
                .truncationMode(.middle)
            if let note = header?.saveNote {
                Text(note)
                    .font(.caption)
                    .foregroundStyle(saveNoteStyle)
                    .lineLimit(1)
            }
        }
        // An agent's `metadata.title` can be a sentence: held to the room the
        // window has beside the other items, so it truncates instead of
        // pushing the kernel's button and the groups into the toolbar's
        // overflow menu (#1561). It keeps 80 points, so a small window, or a
        // journal's of 1000 points, can still overflow.
        .frame(maxWidth: mostWidth, alignment: .leading)
        // The toolbar's glass clips its item at the edge: room so the title's
        // first letter isn't cut off (#867).
        .padding(.horizontal, 8)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("notebook-title")
        .help(help)
    }
}
#endif
