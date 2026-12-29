## 2026-12-29, Language server projects (#1538)

A text file's language servers are now told the project it is in, as a
workspace folder. Without one, pyright ignores a project's `pyproject.toml`
and `pyrightconfig.json` and finds references only in open files. Naming the
server's root instead would have it read every file there, and the Mac app's
root is `/`.

- The page finds the project: the nearest folder with a project file for the
  file's language (`lib/lsp/project.ts`), listed through the pane's contents
  manager, so a connected machine's file is looked up on that machine. The
  document waits for it, two seconds at most.
- The connection names the folder before `didOpen`, and closes and reopens
  the document around a change.
- The relay counts who added each folder, since clients share a server
  process, and answers `workspace/workspaceFolders` itself. It knows no
  language: which files mark a project is the page's business.

Checked by hand with pyright 1.1.414: references in `moons.py` went from that
file alone to the whole project with the folder, and stayed so after one of two
clients left. Pyright answers nothing about a document that stays open after its
folder is removed, until it is reopened. The page reopens around its own
changes, and tabs on one file name one folder, so it takes a client that names
none (JupyterLab's editor, say) with the same file open.
