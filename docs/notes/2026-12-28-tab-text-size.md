## 2026-12-28, Tab strip text size (#1451)

The Mac's tab strip now follows the text size set for the sidebar,
`interfaceSize`. The Settings section is now "Sidebar, Inspector and Tabs".
When unset, nothing changes.

- `TabStripLayout.Metrics` holds the strip's scaled widths and heights, for
  layout, drawing and drag geometry. The static constants are the standard
  sizes, which the iPad's strip still reads.
- The strip is its own row under the toolbar, not in the title bar, so its
  height has no limit of its own.
- Its width does limit it: the text grows only while the selected tab, at its
  narrowest, fits beside the + button. That is a 542-point strip for 32 points,
  and about 19 points in a 320-point one.
- At the standard size the + button is the borderless menu it was. At any
  other it is a plain menu button, which draws its label at the label's size.
- A kernel's busy spinner is AppKit's, so it is scaled as a picture.
- The drag image has its own panel, so it reads the setting when it is shown.
- In a connected machine's page header, the status goes under the name when
  both don't fit on a line at the chosen size.
