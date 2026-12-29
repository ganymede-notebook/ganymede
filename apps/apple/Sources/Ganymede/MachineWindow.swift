import SwiftUI

/// The place switcher (#701): the current place's name with a dot for
/// reachable or offline, and a menu of the places to open. Opening one
/// shows its window; the caller decides how. A machine the app verified is
/// this Mac's own server wears a "This Mac" badge (#883) beside the
/// switcher's name, and " — This Mac" in the menu, where a menu item is its
/// title alone: it is listed with the machines, and its windows are this
/// Mac's place.
struct PlaceMenu: View {
    let entries: [PlaceEntry]
    let current: Place
    let reachability: PlaceReachability
    let pick: (Place) -> Void
    @Environment(\.interfaceFonts) private var fonts

    private var currentTitle: String {
        entries.first { $0.place == current }?.title ?? Places.deviceName
    }

    var body: some View {
        Menu {
            ForEach(entries) { entry in
                Button {
                    pick(entry.place)
                } label: {
                    row(entry)
                }
            }
        } label: {
            Group {
                if fonts.size == nil {
                    title(badge: isOwnServer)
                } else {
                    // The badge shows whole or not at all.
                    ViewThatFits(in: .horizontal) {
                        title(badge: isOwnServer)
                        title(badge: false)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: fonts.size == nil ? .leading : .center)
            .contentShape(Rectangle())
        }
        .modifier(PlaceMenuStyle(sized: fonts.size != nil))
        .interfaceText()
        .interfaceControlSize()
        .accessibilityIdentifier("place-menu")
        .accessibilityLabel(
            "Place: \(currentTitle)\(current.isThisMac ? ", this Mac's own server" : ""), "
                + "\(reachability.isReachable(current) ? "reachable" : "offline")")
    }

    private var isOwnServer: Bool {
        current.isThisMac && current.machineID != ThisMacServers.backgroundMountID
    }

    /// The current place's name, whether it is this Mac's own server, and a
    /// dot for whether it answers.
    private func title(badge: Bool) -> some View {
        HStack(spacing: fonts.length(6)) {
            Text(currentTitle).interfaceText(weight: .semibold).fontWeight(.semibold).lineLimit(1)
            if badge { ThisMacBadge() }
            Circle()
                .fill(reachability.isReachable(current) ? AnyShapeStyle(ThemeColor(.ready)) : AnyShapeStyle(Color.red))
                .frame(width: fonts.length(7), height: fonts.length(7))
                .accessibilityHidden(true)
            Image(systemName: "chevron.down").font(fonts.font(.caption2))
        }
    }

    /// One place in the menu: its name, whether it answers, and whether it
    /// is this Mac's own (#883). An `NSMenu` flattens an item to its title,
    /// so the badge's capsule would not show there: the title says it.
    private func row(_ entry: PlaceEntry) -> some View {
        let offline = !reachability.isReachable(entry.place)
        let own = entry.place.isThisMac && entry.place.machineID != ThisMacServers.backgroundMountID
            ? " — This Mac" : ""
        return HStack(spacing: 6) {
            if entry.place == current { Image(systemName: "checkmark") }
            Text(entry.title + own + (offline ? " · offline" : ""))
        }
    }
}

/// A borderless menu draws its title at the system's size whatever font it
/// has, so a sized one is a plain button's, which draws its label as it is.
private struct PlaceMenuStyle: ViewModifier {
    let sized: Bool

    func body(content: Content) -> some View {
        if sized {
            content.menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden)
        } else {
            content.menuStyle(.borderlessButton)
        }
    }
}

/// The badge a machine that is this Mac's own server wears (#883).
struct ThisMacBadge: View {
    @Environment(\.interfaceFonts) private var fonts

    var body: some View {
        Text("This Mac")
            .font(fonts.font(.caption2, weight: .semibold))
            .transformEnvironment(\.lineLimit) { [fonts] in if fonts.size != nil { $0 = 1 } }
            .padding(.horizontal, fonts.length(5))
            .padding(.vertical, fonts.length(1))
            .background(Capsule().fill(Color.primary.opacity(0.1)))
            .foregroundStyle(SidebarCaption())
    }
}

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
