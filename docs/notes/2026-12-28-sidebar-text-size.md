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
- The tab strip stops growing at 15 points: six tabs have no more room in the
  sidebar's narrowest width.
- The Find field is AppKit's, so it takes the size from the environment
  itself.
- The web page drops the key when it reads the setting, and saves only the
  browser's own setting, so it can't take it out of the app's.
- In the Running tab, a kernel's name and memory give way to the notebook's
  title when the row is too narrow for all of them.
- `MacFilesSidebarUITests` sets the size in Settings and measures the real
  sidebar; the unit tests can't host it.
