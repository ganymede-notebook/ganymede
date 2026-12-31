## 2026-12-30, Moves heard with /private in the path (#1588)

- **Cause:** `AppKernels.moved` followed a notebook kept as `/private/tmp/…`
  when it heard `/tmp/…`, but not the reverse. A grant kept as `/tmp/…` stayed
  behind when the move came as `/private/tmp/…`. A server rooted at `/` can
  report that, and can report `/private` on the old path only.
- **Fix:** `AppKernels.movedPath` matches a path under `/var`, `/tmp` or `/etc`
  with `/private` dropped from all three paths
  (`WidgetNotebooks.normalizedDarwinPath`). The path keeps its own form, with
  or without `/private`, unless the new place has no `/private` spelling. Any
  other path goes where the move says.
- **Both movers:** `KernelHost.moved` and `AppKernels.moved` use one helper,
  `AppKernels.follow`. `KernelHost` rewrites the shared ledger store first.
- **Two spellings can meet:** a move out of `/tmp` sends both to one path. A
  kept Deny wins over an Always there.
- **Tested:** `testAMoveFollowsANotebookKeptWithPrivateInItsPath`,
  `testAKeptDenyWinsWhenTwoSpellingsMeet` and
  `testKernelHostFollowsBothSpellingsOfAMove`. They run in the Apple test
  target, not on Linux. On Linux, the two helpers were compiled with the real
  path and ledger code and checked against the same ledger cases. Not tried on
  a Mac or a device.
