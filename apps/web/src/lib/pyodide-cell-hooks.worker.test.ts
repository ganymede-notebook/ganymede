import { describe, expect, it, vi } from 'vitest';
import { attachPyodideCellHooks, PYODIDE_CELL_HOOKS_BOOTSTRAP } from './pyodide-cell-hooks.worker';

describe('pyodide-cell-hooks.worker (#1340)', () => {
  it('runs its Python once the kernel has its globals', async () => {
    const calls: string[] = [];
    const runPython = vi.fn((_code: string) => calls.push('runPython'));
    const proto = {
      initGlobals: async (_options: unknown) => {
        await Promise.resolve();
        calls.push('initGlobals');
      },
      _pyodide: { runPython },
    };
    attachPyodideCellHooks(proto);
    await proto.initGlobals.call(proto, {});
    expect(calls).toEqual(['initGlobals', 'runPython']);
    expect(runPython).toHaveBeenCalledWith(PYODIDE_CELL_HOOKS_BOOTSTRAP);
  });
});
