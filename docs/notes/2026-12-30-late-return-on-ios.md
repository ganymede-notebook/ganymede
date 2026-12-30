## 2026-12-30, One Return adds one line on a slow iPhone or iPad (#1567)

On iOS, CodeMirror lets WebKit handle Enter, Backspace and Delete. It runs
its own key handlers when WebKit's change arrives, or after 50 ms if none
has. On a slow device the change can come later than that. Then one Return
added two lines. A Backspace could delete twice.

`apps/web/src/lib/late-ios-keys.ts` stops the late change. It notes each of
these key presses, and whether CodeMirror has run it. When WebKit's
`beforeinput` comes for a key that has run, it prevents the change. Cells,
the expanded source view, text files and the DuckDB console all use it. It
does nothing on other systems.

The ⌃D, ⌃T, ⌃H, ⌃K and ⌃O keys of a hardware keyboard are not covered.

The tests run the real `@codemirror/view` as iOS in jsdom. One of them
expects two lines without the extension. If it fails, CodeMirror may have
fixed this itself. It has not been tried on a device.
