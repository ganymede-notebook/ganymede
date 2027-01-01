## 2026-12-29, a UI test that times out waiting prints what the windows held

The nightly Apple UI tests failed on macOS at fbe05db (Dec 28) and 151dc7a
(Dec 29) in the same place: `MacMachineKernelsAndFilesUITests`'s
down-remote test chose the Gateway Box machine, clicked its notebook in the
sidebar, and then waited 20 seconds for the toolbar's kernel chip, which never
came. It passed in the dispatched run at 4c388f9 between them.

The log says only "Timed out waiting for element kernel-chip". The run's
screenshots and result bundle can't be read from CI's log, so nothing says
whether the notebook opened, which window was in front, or whether the chip
went into the toolbar's overflow.

`waitFor` now prints the accessibility tree of the app's first three windows,
250 lines of each at most, when its element doesn't come, between
`==== WINDOWS` and `==== WINDOWS END`. A passing test prints nothing. The next
failure of this test, or of any test that times out in `waitFor`, then shows
what was on screen instead.
