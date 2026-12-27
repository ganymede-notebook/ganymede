/**
 * The interrupt buffer as Pyodide should see it.
 *
 * Pyodide polls for `SIGINT` by reading `buffer[0]` and then writing 0 to it, in
 * two steps, so a signal the page stores between them is erased and the
 * interrupt is lost: about 3 in 100 for a tight `while True: pass`. Here the
 * write only clears the value that was read.
 */
export function pyodideInterruptBuffer(buffer: Int32Array): Int32Array {
  let read = 0;
  const view = {
    get 0() {
      read = Atomics.load(buffer, 0);
      return read;
    },
    set 0(value: number) {
      Atomics.compareExchange(buffer, 0, read, value);
    },
  };
  // Pyodide only ever uses index 0.
  return view as unknown as Int32Array;
}

/**
 * An interrupt buffer for the Comlink worker, which is interrupted by
 * terminating it. It never holds a signal; having Pyodide read it is the point.
 *
 * WebKit's `Worker.terminate()` takes effect only while the thread runs
 * JavaScript: a loop that stays in wasm keeps a core busy, even after the page
 * closes (#1375). Given a buffer, Pyodide calls JavaScript to read index 0 at
 * its signal checks while Python runs, so a looping cell can be terminated.
 * Python in one long C call (`sum(range(10**15))`, a big NumPy operation)
 * reaches no check and still isn't stopped.
 */
export function pyodideTerminateCheckBuffer(): Int32Array {
  const view = {
    get 0() {
      return 0;
    },
    set 0(_value: number) {},
  };
  return view as unknown as Int32Array;
}
