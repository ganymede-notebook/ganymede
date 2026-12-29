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
            PlaceMenuTitle(
                name: currentTitle, isOwnServer: isOwnServer, reachable: reachability.isReachable(current)
            )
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

/// The place switcher's label: the current place's name, the badge for this
/// Mac's own server, and a dot for whether it answers. A view of its own, as
/// a menu's label can't be read once it is in the menu.
struct PlaceMenuTitle: View {
    let name: String
    let isOwnServer: Bool
    let reachable: Bool
    @Environment(\.interfaceFonts) private var fonts

    var body: some View {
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

    private func title(badge: Bool) -> some View {
        HStack(spacing: fonts.length(6)) {
            Text(name).interfaceText(weight: .semibold).fontWeight(.semibold).lineLimit(1)
            if badge { ThisMacBadge() }
            Circle()
                .fill(reachable ? AnyShapeStyle(ThemeColor(.ready)) : AnyShapeStyle(Color.red))
                .frame(width: fonts.length(7), height: fonts.length(7))
                .accessibilityHidden(true)
            Image(systemName: "chevron.down").font(fonts.font(.caption2))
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
