## 2026-12-26, web: the API Reference tests let the app's effects run before a key (#1353)

`App.test.tsx > API Reference in the browser (#1178) > … > the inspector’s key
(⌃⌥0) > and the palette’s row says Show over the reference, and shows it`
failed web-build on main at 877df11: after ⌃⌥0 the Variables inspector never
showed. `waitFor` gives up at about 1 s, so the 1019 ms in the log isn't a late
inspector; the two other tests on that key passed in 42 and 29 ms in the same
run.

The key opens the inspector at once when it reaches the app, so the likely
cause is a dropped key. `App.tsx` adds its `keydown` listener in an effect,
and that listener ignores the inspector's key until a notebook is shown. The
tests' `start()` waited only for the toolbar's status line, which can be in
the DOM before that effect has run. `start()` now ends with
`await act(async () => {})`, as the console test does for the same reason
(#1459), so every API Reference test presses keys after the app's effects.
The CI miss itself didn't reproduce locally.
