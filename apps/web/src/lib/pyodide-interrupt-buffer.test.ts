import { describe, expect, it } from 'vitest';
import { pyodideInterruptBuffer } from './pyodide-interrupt-buffer';

const SIGINT = 2;

describe('pyodideInterruptBuffer', () => {
  it('hands Pyodide a signal once', () => {
    const buffer = new Int32Array(new SharedArrayBuffer(4));
    const view = pyodideInterruptBuffer(buffer);
    Atomics.store(buffer, 0, SIGINT);
    expect(view[0]).toBe(SIGINT);
    view[0] = 0;
    expect(view[0]).toBe(0);
  });

  it('keeps a signal that arrives between the read and the clear', () => {
    const buffer = new Int32Array(new SharedArrayBuffer(4));
    const view = pyodideInterruptBuffer(buffer);
    expect(view[0]).toBe(0);
    Atomics.store(buffer, 0, SIGINT);
    view[0] = 0;
    expect(view[0]).toBe(SIGINT);
  });
});
