## 2027-01-02, type marks go once the name exists (#1675)

A cell was checked only after an edit to it. A name declared by a cell run
later, `--out` of a cell magic for one, stayed marked. The kernel already
answered right; the app didn't ask.

- A finished cell is read from iopub (`execute_input`, then `idle`), not
  `NotebookActions.executed`, which misses runs by other clients.
- Only cells with marks, or a check on its way, are asked again. Asking every
  cell would cost more the longer the notebook is.
