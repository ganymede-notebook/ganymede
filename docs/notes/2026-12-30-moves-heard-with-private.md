## 2026-12-30, Moves heard with /private in the path (#1588)

- **Cause:** `AppKernels.moved` followed a notebook kept as `/private/tmp/…`
  when it heard `/tmp/…`, but not the reverse. A grant kept as `/tmp/…` stayed
  behind when the move came as `/private/tmp/…`. A server rooted at `/` can
  report that, and can report `/private` on the old path only.
- **Fix:** `AppKernels.movedPath` first matches the path as heard, then with
  `/private` dropped from all three paths
  (`WidgetNotebooks.normalizedDarwinPath`). A path matched only the second way
  keeps its own spelling. This also covers a move out of `/tmp`.
- **Tested:** `testAMoveFollowsANotebookKeptWithPrivateInItsPath` has the
  reverse cases. It runs on macOS CI only. On Linux, the helper was compiled
  with the real path functions and checked against the same table. Not tried
  on a Mac or a device.
