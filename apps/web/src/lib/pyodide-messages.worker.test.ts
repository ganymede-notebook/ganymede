// The Worker-side patch that makes the Python kernel's messages read as a
// server kernel's (#1096). e2e/pyodide-client.spec.ts runs it in Pyodide.
import { describe, expect, it, vi } from 'vitest';
import {
  attachPyodideMessages,
  type MessagesPatchablePrototype,
  PYODIDE_MESSAGES_BOOTSTRAP,
} from './pyodide-messages.worker';

function patched(runPython = vi.fn()) {
  const proto = {
    initGlobals: async () => {},
    mapToObject: (value: unknown) => value,
  } as MessagesPatchablePrototype & { _pyodide?: { runPython: typeof runPython } };
  proto._pyodide = { runPython };
  attachPyodideMessages(proto);
  return proto;
}

describe('pyodide-messages.worker', () => {
  it('gives numbers and nulls where toJs() gave BigInts and undefined, at any depth', () => {
    const bytes = new Uint8Array([0, 255]);
    const rows = [new Map<string, unknown>([['a', undefined]]), [undefined, -(2n ** 60n)]];
    const out = patched().mapToObject(
      new Map<string, unknown>([
        ['id', 2n ** 60n],
        ['median', undefined],
        ['rows', rows],
        ['buffers', [bytes]],
        ['kept', [0, false, '', null]],
      ]),
    ) as { buffers: unknown[] };

    expect(out).toStrictEqual({
      id: 2 ** 60,
      median: null,
      rows: [{ a: null }, [null, -(2 ** 60)]],
      buffers: [bytes],
      kept: [0, false, '', null],
    });
    expect(out.buffers[0]).toBe(bytes);
    // As JSON.parse reads the digits a server kernel sends.
    expect(Number(2n ** 53n + 1n)).toBe(JSON.parse('9007199254740993'));
  });

  it('looks into the plain objects toJs() makes of dicts, and nothing else', () => {
    const when = new Date(0);
    const out = patched().mapToObject({
      value: { n: 2n ** 60n, none: undefined, rows: [{ a: undefined }] },
      when,
      ['__proto__']: 1,
    }) as { when: unknown };
    expect(out).toStrictEqual({
      value: { n: 2 ** 60, none: null, rows: [{ a: null }] },
      when,
      ['__proto__']: 1,
    });
    expect(out.when).toBe(when);
  });

  it('runs its Python after the kernel has its globals', async () => {
    const runPython = vi.fn();
    await patched(runPython).initGlobals({});
    expect(runPython).toHaveBeenCalledExactlyOnceWith(PYODIDE_MESSAGES_BOOTSTRAP);
  });
});
