import { describe, expect, it, vi } from 'vitest';
import { PYODIDE_CELL_HOOKS_BOOTSTRAP } from './pyodide-cell-hooks.worker';
import {
  PYODIDE_DEBUG_REPLY_KEY,
  PYODIDE_DEBUG_REQUEST_KEY,
  PYODIDE_INSPECTOR_BOOTSTRAP,
} from './pyodide-inspector';
import { PYODIDE_SUBSHELL_BOOTSTRAP } from './pyodide-subshells.worker';

vi.mock('@jupyterlite/pyodide-kernel/lib/comlink.worker', () => {
  class PyodideComlinkKernel {
    _pyodide?: {
      runPython?: (code: string) => unknown;
      setInterruptBuffer?: (buffer: Int32Array) => void;
    };
    async initGlobals(): Promise<void> {}
  }
  return { PyodideComlinkKernel };
});

describe('pyodide-comlink.worker prototype hooks (#1119)', () => {
  it('installs _ganymede_inspector during initGlobals and replies to debug requests', async () => {
    const posted: unknown[] = [];
    const postSpy = vi.spyOn(globalThis, 'postMessage').mockImplementation(msg => {
      posted.push(msg);
    });

    try {
      const { PyodideComlinkKernel } =
        await import('@jupyterlite/pyodide-kernel/lib/comlink.worker');
      await import('./pyodide-comlink.worker');

      const kernel = new PyodideComlinkKernel() as unknown as {
        _pyodide?: {
          runPython?: (code: string) => unknown;
          setInterruptBuffer?: (buffer: Int32Array) => void;
        };
        initGlobals: (opts: unknown) => Promise<void>;
      };

      const pyHandler = vi.fn((raw: string) => {
        const req = JSON.parse(raw) as { command: string };
        return JSON.stringify({ success: true, body: { echoed: req.command } });
      });
      const runPython = vi.fn(() => pyHandler);
      const setInterruptBuffer = vi.fn<(buffer: Int32Array) => void>();
      kernel._pyodide = { runPython, setInterruptBuffer };

      await kernel.initGlobals({ location: '' });
      expect(runPython).toHaveBeenCalledWith(PYODIDE_INSPECTOR_BOOTSTRAP);
      // A comm message beside a cell must keep the cell's parent here too (#1277).
      expect(runPython).toHaveBeenCalledWith(PYODIDE_SUBSHELL_BOOTSTRAP);
      expect(runPython).toHaveBeenCalledWith(PYODIDE_CELL_HOOKS_BOOTSTRAP);

      // With a buffer, Pyodide runs JavaScript at its signal checks, which
      // WebKit needs to terminate a looping cell (#1375). Index 0 never signals.
      // It goes in after the Python the patches load.
      expect(setInterruptBuffer).toHaveBeenCalledTimes(1);
      expect(setInterruptBuffer.mock.invocationCallOrder[0]).toBeGreaterThan(
        Math.max(...runPython.mock.invocationCallOrder),
      );
      const buffer = setInterruptBuffer.mock.calls[0]![0];
      expect(Object.getOwnPropertyDescriptor(buffer, 0)?.get).toBeTypeOf('function');
      expect(buffer[0]).toBe(0);
      buffer[0] = 2;
      expect(buffer[0]).toBe(0);

      globalThis.dispatchEvent(
        new MessageEvent('message', {
          data: {
            [PYODIDE_DEBUG_REQUEST_KEY]: { id: 7, command: 'inspectVariables', arguments: {} },
          },
        }),
      );

      expect(posted).toEqual([
        {
          [PYODIDE_DEBUG_REPLY_KEY]: {
            id: 7,
            success: true,
            body: { echoed: 'inspectVariables' },
          },
        },
      ]);
    } finally {
      postSpy.mockRestore();
    }
  });
});
