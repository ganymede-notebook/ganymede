import SwiftUI

#if os(macOS)
/// An area's control to fill the window with it, or restore the layout
/// (#250).
struct FillButton: View {
    let fills: Bool
    /// The area, for the help tag: "panel", "inspector".
    let area: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: fills ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
        }
        .buttonStyle(.borderless)
        // No key on Fill: ⇧⌘↩ fills the area with the keyboard, which may not
        // be this one.
        .help(fills
            ? UserMenuKeyStore.shared.help(
                "Restore the layout", for: "menu:fill-window", fixed: AppMenuShortcut.fillWindow)
            : "Fill the window with the \(area)")
        .accessibilityLabel(fills ? "Restore Layout" : "Fill Window")
        .accessibilityIdentifier("\(area)-fill-button")
    }
}
#endif
