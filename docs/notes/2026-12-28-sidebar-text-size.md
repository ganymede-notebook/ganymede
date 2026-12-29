## 2026-12-28, Sidebar text size (#1451)

The Mac's Settings has a size for the sidebar's text and symbols, under
Appearance. It is `interfaceSize` in the code font setting, clamped to 8 to
32 points of body text. When unset, nothing changes.

- `InterfaceFonts` holds the fonts and scaled lengths, and reaches views
  through the environment. It is named for the interface because inspectors
  and tabs are to use the same setting.
- Views shared with iPad and iPhone read the environment's unset default
  there, so they keep their fonts.
- While a size is set it also sets `sidebarRowSize`, over Sidebar icon size in
  System Settings.
- While a size is set, a row draws its symbol and title in a plain `HStack`.
  A sidebar `Label` keeps a fixed column for the symbol, which overlaps the
  title from about 24 points, and `sidebarRowSize` doesn't widen it.
- That row colors its symbol as a sidebar's `Label` does: the text's color while
  selected, since the selection is in the accent color too, and gray in an
  inactive window.
- The sidebar's row of navigator buttons stops growing at 15 points: six
  buttons have no more room in the sidebar's narrowest width.
- The Find field is AppKit's, so it takes the size from the environment
  itself.
- The web page drops the key when it reads the setting, and saves only the
  browser's own setting, so it can't take it out of the app's.
- In the Running tab, a kernel's name and memory show whole, or not at all when
  the row has no room for them beside the notebook's title.
- A borderless menu ignores every font, so the place menu is a plain button's
  menu while a size is set.
- A sidebar's list replaces the font of a row that is only a `Text` when that
  font is the list's own, so "No kernels running" kept its size. Such a text now
  sits in an `HStack` (`InterfaceRowText`), and wraps while a size is set.
- `MacFilesSidebarUITests` sets the size in Settings and measures the real
  sidebar; the unit tests can't host it.
