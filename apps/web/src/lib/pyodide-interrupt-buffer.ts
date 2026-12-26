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
