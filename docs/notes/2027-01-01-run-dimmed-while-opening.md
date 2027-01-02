## 2027-01-01, Run is dimmed until the notebook has opened (#1637)

- The page sets its path when it starts to open a notebook, and drops `run` and the other notebook commands until the notebook is in. The apps enabled Run on the path alone, so a tap then did nothing.
- `PageState.notebookTakesCommands` now gates the Run controls, and `editsCells` uses it. A page that doesn't report `notebookOpen` counts as open.
- The iPhone's Run pill and its outline's run menu set their own colors, so they now also set their own dimmed look.
- The wide iPad toolbar's Run is now dimmed, like the Mac's, where it did nothing: in the journal view and in a notebook another server owns.
- The API reference's Insert is unchanged: it can be asked for while the notebook opens, and is held until it has.
- A run asked for once the notebook is open already waits for the kernel, so nothing there changed.
- The failed runs' recordings showed no run dropped while the kernel connected:
  - iPad run 52816209850: the tap landed on the arrow beside Run, because the toolbar was still moving, and opened the menu. #1598 fixed that in the tests the next day.
  - iPhone run 53169091639: the run was sent, and the remote machine didn't answer in 30 seconds on a slow runner. The app showed that as a notice.
