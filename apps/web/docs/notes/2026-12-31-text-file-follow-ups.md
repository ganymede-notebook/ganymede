## 2026-12-31, Text files in the apps: read-only, missing and undone (#1566)

Small points from the check by hand and the last review of the shared editor.

- **A missing file counts as unsaved** (`EditorDocument.dirty`), so closing
  and quitting ask, and Save works. A save the app makes by itself (to the
  background, before a rename) still doesn't write the file again; one the
  person asks for does (`saveAsked`), and only when they were told it is gone
  and nothing else has taken its place.
- **Undo back to the file's text is saved again.** The document keeps the text
  the file has and compares it byte for byte with what the page sends. It
  doesn't during a save, which changes the file, or in a conflict.
- **A file the server can't write opens read-only,** by the contents model's
  `writable`, which the poll for changes reads too. The server now answers it
  with `access(2)`, as jupyter_server does: the mode alone called another
  user's file (`/etc/hosts`) writable. Notebooks and the sidebar follow it
  too. One that is locked while it has edits stays editable: Save says why it
  fails.
- **Edit › Find… (⌘F) on the Mac,** for notebooks, text files and terminals.
  With the keyboard in a terminal, or a terminal's tab in front, it opens the
  terminal's own find bar.
