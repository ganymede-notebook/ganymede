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
- The connection names the folder before `didOpen`. It names one, and the
  page looks for one, only where `lsp/status` says `workspaceFolders`: an
  older relay, as a connected machine may run, passes a removal straight on.
- The relay counts who added each folder, since clients share a server
  process, and answers `workspace/workspaceFolders` itself. It knows no
  language: which files mark a project is the page's business. It says in
  `initialize` that the client takes folders, since JupyterLab's doesn't.

Adding or removing a folder unsettles the documents pyright already has open:
it answers no hover or references about them until they are opened again,
notebooks' too. So the relay closes every document before a change of folders
and opens it again after, under the lock that document messages take. Checked
by hand with pyright 1.1.414: a notebook's hover and references stayed through
another tab adding a folder and leaving, and without the reopening were gone
after the add.
