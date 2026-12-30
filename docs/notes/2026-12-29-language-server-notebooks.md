## 2026-12-29, Language servers and a notebook's project (#1552)

A Python notebook that imported a module beside it showed an unresolved
import, and pyright and ruff ignored the project's settings.

- The page names the notebook's document at the notebook's own URI, not under
  `.virtual_documents`. The file there is the notebook's JSON, but the open
  text is what pyright and ruff read, and the relay writes shadow files only
  below `.virtual_documents`, so nothing is written. JupyterLab is unchanged.
- The cost: a server that reads a document from disk, as
  `requires_documents_on_disk` is for, now reads the JSON when the page is
  its client.
- The project is found and named as a text file's is (#1538). The waiting for
  it (two seconds, ended by a question) is shared, in `lib/lsp/project.ts`.
- A rename or move in the apps gives the pane a new key, so its connections
  are made again. Within the old pane, the next edit looks again.
- A definition in another file under the server's folder now opens it from a
  cell, as from a text file. Text files already counted references in
  notebooks without listing them.
- pyright 1.1.414 finds the uses in an open notebook, but its rename leaves
  them out, so the edit never reached the refusal that was there. A Python
  rename in a text file now asks for the references first, and is refused
  when one is in a notebook.
- Without a project pyright renames an imported or library name where the
  notebook or file uses it and leaves its definition. A rename asks for the
  definition first, and is refused when that is in a file the rename leaves
  alone, unless it renames only the name an `as` gives an import: an `as` of
  `with`, or the same name imported without one, keeps the refusal. Text files are
  checked for Python only: another server's rename of an import may be right
  as it is.
- By hand with pyright 1.1.414 and ruff 0.16.9, a notebook below a
  `pyproject.toml`: its `reportUnusedImport = "error"` and ruff's
  `extend-select = ["B006"]` both applied, and the module beside it resolved.
