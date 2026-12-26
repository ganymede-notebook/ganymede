## 2026-12-26, Figures after a top-level await in the apps' Python (#1340)

- A cell with a top-level `await` didn't show its matplotlib figure.
  `pyodide_kernel` awaits IPython's `run_cell_async` for it, which leaves
  `post_execute` and `post_run_cell` to the caller. `run_cell` and
  ipykernel trigger them; `pyodide_kernel` 0.8.7 doesn't.
- Python now wraps the shell's `run_cell_async` to trigger both in a
  `finally`, so a cell that raises or is interrupted runs them too.
- Only the call from the kernel's `run` is wrapped, checked by its caller's
  code object. `run_cell` calls `run_cell_async` as well, and would have
  fired both twice for every other cell.
