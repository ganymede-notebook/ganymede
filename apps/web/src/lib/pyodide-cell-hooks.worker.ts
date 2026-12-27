/**
 * IPython's after-cell events for a cell with a top-level `await` (#1340),
 * Worker side, patched onto either Worker kernel's prototype by the two
 * Worker shims.
 *
 * IPython's `run_cell` triggers `post_execute` and `post_run_cell`, but
 * `run_cell_async`, which `pyodide_kernel` 0.8.7 awaits for such a cell,
 * leaves them to its caller, and the kernel's `run` triggers neither. So
 * matplotlib's figures weren't drawn. They are triggered here as ipykernel
 * does, and only for that caller: `run_cell` reaches `run_cell_async` too.
 */
export const PYODIDE_CELL_HOOKS_BOOTSTRAP = `
def _ganymede_setup_cell_hooks():
    import functools
    import sys
    from pyodide_kernel import kernel_instance as kernel

    shell = kernel.interpreter
    run_cell_async = shell.run_cell_async
    kernel_run = type(kernel).run.__code__

    async def with_after_events(cell):
        result = None
        try:
            result = await cell
            return result
        finally:
            # A callback that fails shows its own error here, and would take
            # the place of the cell's: the kernel reports the last one.
            failed = shell._last_traceback
            value = getattr(sys, "last_value", None)
            shell.events.trigger("post_execute")
            shell.events.trigger("post_run_cell", result)
            if failed is not None:
                shell._last_traceback = failed
                sys.last_value = value

    @functools.wraps(run_cell_async)
    def run_cell_async_for_caller(*args, **kwargs):
        cell = run_cell_async(*args, **kwargs)
        # Checked as it is called: who awaits it later doesn't matter.
        if sys._getframe(1).f_code is kernel_run:
            return with_after_events(cell)
        return cell

    shell.run_cell_async = run_cell_async_for_caller

_ganymede_setup_cell_hooks()
del _ganymede_setup_cell_hooks
`;

export interface CellHooksPatchablePrototype {
  initGlobals(options: unknown): Promise<void>;
}

export function attachPyodideCellHooks(proto: CellHooksPatchablePrototype): void {
  const baseInitGlobals = proto.initGlobals;
  proto.initGlobals = async function (
    this: { _pyodide?: { runPython?(code: string): unknown } },
    options: unknown,
  ) {
    await baseInitGlobals.call(this, options);
    this._pyodide?.runPython?.(PYODIDE_CELL_HOOKS_BOOTSTRAP);
  };
}
