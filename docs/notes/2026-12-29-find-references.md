## 2026-12-29, Find References (#1541)

Shift-F12 and the Command Palette list where the name at the cursor of a
text file is used, in a panel under the editor. `references()` on the server
backend (`lsp/features.ts`) asks `textDocument/references` with the
declaration; `lsp/file-servers.ts` turns the URIs into contents paths, with
go-to-definition's rule for what isn't opened from here; the page holds the
list, so it outlives the pane it came from as places in other files open.

- The lines of the asked file are the text the servers read. Other files are
  read through the contents API when the panel shows, four at a time and at
  most 50. A list isn't updated as files change, so after edits a place may
  be off by the lines added above it.
- A place chosen in another file is marked only once that file opens at it,
  so a cancelled "unsaved changes" question leaves the list as it was.
- The list moves the focus to its first place after every search, also one
  picked from the palette with a pointer.
- A file renamed or moved while listed keeps its old path in the list.
