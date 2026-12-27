## 2026-12-26, Mac toolbar and ⌘N at launch (#1264)

- The Run/Share/More group in the Mac toolbar is one `NSSegmentedControl`.
  On macOS 27 SwiftUI passes a Button's `.disabled` to its segment and not a
  Menu's, so a disabled Share menu stayed lit and opened. With no notebook,
  Share is now a disabled Button with the same label. Disabling the whole
  `ControlGroup` works too, but dims More and the inspector with it.
- Run in a journal was our own bug: its `.disabled` never looked at the
  journal. It now follows `editsCells`. The arrow beside it stays on, since
  Restart Kernel is valid there.
- A notebook window has no system title, so nothing stretched between the
  kernel chip and the trailing groups, and they moved 36 pt left when Trust
  or Access went (#1267). A `ToolbarSpacer(.flexible)` had no effect in any
  placement; an empty `.principal` item holds the groups at the right edge.
  On macOS 26 Run's left edge still moves 2 pt as its neighbor goes; the
  test allows that.
- Restoring a window replaces its untouched first page. The menus'
  `@FocusedValue` catches up a moment later, and ⌘N in between went to the
  replaced page and was lost (#1286). A tab the window drops now has its
  page marked retired (`retireResources()`), and ⌘N on a retired page opens
  the notebook in the window. The mark can't go in `retireWebView()`: a
  tab's view calls that before it makes its first web view, so every live
  page would count as retired, and ⌘N would stop reusing an empty start tab.
  The gap is short: ⌘N at fixed times after launch missed it in about 50
  launches, and ⌘N sent when the restore finished hit it.
- A `device.on` handler's `console.log` after its cell ended shows only
  sometimes (#1266), and the cause is in cdp-kernel. Console output from the
  browser Worker carries no cell, and the kernel gives it the parent of the
  last message it handled, a comm message included. The page closes its
  widget-control comm right after the first run. If that `comm_close`
  reaches the kernel after the cell has ended, the handler's lines get the
  `comm_close` as their parent, and no cell shows them. Nothing is worked
  around here.
- Under `-UITesting`, a link's x-callback answers go to `sent-callbacks.txt`
  in the test's root in place of being opened (#1335): opened, they would go
  to whichever app on the Mac takes the scheme.
- An app built or run from a removable volume, or one whose Node kernel is on
  one, makes macOS ask for access to it, and UI tests then hang on the
  question. Keep DerivedData and the kernel's Node on the internal disk.
- The web end-to-end tests for `jupyter.tex` and the 3D plot example are in
  `apps/web/e2e/jupyter-math-plots.spec.ts` (#1335). The plot's HTML loads
  plotly.js from its CDN, pinned by its hash, so that test runs only with
  `E2E_NETWORK=1`, in the nightly WebKit run's network step.
- On iPhone and iPad, the buttons that add a cell stayed on screen while a
  machine's notebook was read-only, and did nothing (#1335). The touch rules
  that show them came later in `jupyter.css` than the read-only rule and won;
  that rule is now `!important`.
