## 2027-01-02, a Python example (#1652)

The apps run Python with no install, and no example showed it. **15 Python**
reads `runs.csv` with pandas, plots it, and shows controls and `%pip install`.

- Every example asked for the TypeScript kernel, in the copy step, the build
  script and its tests. A notebook's language now comes from its fences
  (```` ```py ````), and the copy asks for the app's own Python first: a
  `python3` on the machine may not have pandas.
- Its saved outputs come from ipykernel, run by `uv` with the versions in
  Pyodide's lock file. Pyodide itself needs the built app around it, for the
  file and for `display`, so an end-to-end test covers that.
- The `interact` cell has no saved output: a saved ipywidgets slider does
  nothing on the docs site until a kernel runs.
