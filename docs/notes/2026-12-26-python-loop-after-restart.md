## 2026-12-26, stop a looping Python cell when its kernel restarts in WebKit (#1375)

Without `SharedArrayBuffer` (a page that isn't cross-origin isolated, or a
browser that has none), Python runs on the Comlink Worker, and Interrupt and
Restart terminate it. In WebKit, `Worker.terminate()` stops JavaScript, and a
wasm loop that calls a JavaScript function, but not a loop that stays in wasm
or calls only a host function such as `Math.random`. `while True: pass` is such
a loop, so its thread kept using the CPU after the restart, and after the page
closed. The loop after a restart was measured in Playwright's WebKit on Linux
and macOS, not in Safari.

This was found while looking for why `pyodide-kernel.spec.ts` often fails its
first attempt in WebKit: WebKit gave up on running `/sw.js` after 60 s. The web
processes of the two tests that interrupt a loop on the Comlink Worker stayed
busy until the browser closed. That takes CPU from the specs
after them on a 3-core runner, until a failed test makes Playwright start a new
browser, which fits the retries that pass. In six of the eight failed runs
compared, the slow stretch began at or after the first of those tests
(51989100680 and five nightly runs). In the other two (52017330562 and
52008590740) it began earlier, before any such loop, so this doesn't explain
them.

The Comlink Worker now gives Pyodide an interrupt buffer that never holds a
signal (`pyodideTerminateCheckBuffer`). Pyodide reads it in JavaScript at its
signal checks, so `terminate()` takes effect there. The coincident Worker
already had a buffer, and restarting it in a loop leaves nothing running. A
tight loop on the Comlink Worker is now somewhat slower, about as fast as on
the coincident Worker, which has always made these checks. The WebKit runs of
`pyodide-interrupt.spec.ts` check with `ps` that no web process stays busy.

Not covered: Python in one long C call, such as `sum(range(10**15))` or a big
NumPy operation, reaches no signal check, so WebKit still doesn't stop it.
