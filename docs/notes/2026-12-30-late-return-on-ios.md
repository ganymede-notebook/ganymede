## 2026-12-30, One Return adds one line on a slow iPhone or iPad (#1567)

On iOS, CodeMirror lets WebKit handle Enter, Backspace and Delete. It runs
its own key handlers when WebKit's change arrives, or after 50 ms if none
has. On a slow device the change can come later than that. Then one Return
added two lines. A Backspace could delete twice.

`apps/web/src/lib/late-ios-keys.ts` stops the late change. It notes each key
that CodeMirror ran from its timer. When WebKit's `beforeinput` for that key
comes, it prevents the change. If CodeMirror holds a newer key at that moment,
the change goes through: CodeMirror runs the newer key in its place, and the
change of that one is prevented instead. When in doubt, it lets the change through, which
is what happens without it. Cells, the expanded source view, text files and the
DuckDB console all use it. It does nothing on other systems.

Its limits:

- Two different keys within 50 ms, such as Backspace then Return: CodeMirror
  runs only one of them, and the result is the same as before.
- Presses of one key within 50 ms of each other: CodeMirror merges them, and
  the result can be one line short where the late double used to make up for
  it. Four Returns in two such pairs gave three lines in the review's
  simulation, about 1% of its random sequences.
- The ⌃D, ⌃T, ⌃H, ⌃K and ⌃O keys of a hardware keyboard are not covered.
- If a change comes more than two seconds after CodeMirror ran the key, it is
  applied again.
- If a key's change never comes, the next change for that key within two
  seconds is taken for it.

The tests run the real `@codemirror/view` as iOS in jsdom. One of them
expects two lines without the extension. If it fails, CodeMirror may have
fixed this itself.

It was tried on GitHub's iPad simulator with a build that held the app's main
thread for 200 ms on each Return (Actions run 52864229666). WebKit's change
then came about 10 ms after CodeMirror ran the key. Four Returns made eight
lines without the extension and four with it. It has not been tried on a
device.
