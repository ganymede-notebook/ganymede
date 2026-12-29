## 2026-12-28, Hover, signatures, definitions and renames from language servers (#1476)

In cells of languages other than TypeScript and JavaScript, the web app now
asks the language servers for hover, signature help, go to definition and
rename, over the connections it already holds for problems (#1461).

- `language-service.ts` keeps the cell, cursor, snapshot and edits, and asks
  a `LanguageBackend`: the kernel while its comm is open, else
  `lsp/features.ts` when a server is ready. The protocol stays in the chunk
  loaded on demand.
- Before a request the document's current text is sent, and the answer is
  read against that snapshot. Every capable server is asked at once and the
  first by name with an answer is used; a server whose capabilities aren't
  known is asked too.
- A rename is all of it or nothing: another file, a file operation, an edit
  across cells or on IPython syntax refuses it.
- Show or Hide Type Errors now hides the servers' marks and leaves the
  connections open.
- The client library merges arrays in its capabilities into objects, so the
  connection rewrites `signatureHelp`'s `documentationFormat` in
  `initialize` itself.
- A shared server keeps the first client's capabilities (#1461): where
  JupyterLab initialized it, its answers follow JupyterLab's.
- A parameter's label given as offsets is marked by them. An active
  parameter left out is the first; null or out of range marks none, since
  marking the first then would be wrong.
- A rename is refused when the old name is a whole word in text written
  over for the server, since the server can't have changed it there. From
  IPython: line magics, `!` lines and help take the name; a cell magic's
  own line does; its body only where IPython runs it in the notebook
  (`%%debug`) or expands `{name}` and `$name` in it (`%%sx`, `%%system`,
  `%%!`, which hand the body to `getoutput`). `%%bash`, `%%script` and
  `%%writefile` get their bodies as written.
- A rename, from the kernel too, is of the cursor's place when it was
  asked for; a change of text before it is sent drops it with a notice.
- "Defined in …" is a notice of its own kind, `info`, since nothing failed.
