## 2026-12-28, App tests wait for the notebook's controller (#1442)

The mock pane in `App.test.tsx` hands `App` its controller in an effect,
after the pane is on the page, so a test that waited only for the pane
could send a command before `App` could run it. Tests that need the
controller now wait with `notebookReady()`: for the toolbar's status line,
or in a `chrome=native` page for a posted state with `notebookOpen`.

With the mock's hand-over delayed by 300 ms, one test still fails: "delivers
agent stop and reset calls made while agent-runtime is still importing". It
needs the next notebook's controller inside the `act` that opens it, which
the mock does without a delay.
