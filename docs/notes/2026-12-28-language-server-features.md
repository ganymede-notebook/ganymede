## 2026-12-28, Completion from language servers (#1486)

In cells of languages other than TypeScript and JavaScript, Tab now also
lists what the language servers offer, before a kernel without starting
one.

- A third provider (`server-completion.ts`) sits between the kernel's and
  the context's in the shared manager; `lsp/features.ts`, loaded on demand,
  converts the protocol behind `LanguageBackend.completion`.
- JupyterLab's reconciliator merges replies in provider order, fits their
  different starts to the latest one and drops repeated names, so the
  kernel's item wins and the cell's words still follow, as they did beside
  the kernel's alone.
- Its completer model can't say which range an item replaces, or apply
  edits elsewhere: `createPatch` is given only the text. The app's model
  finds the chosen item by it, returns that item's own range, and applies an
  item with `additionalTextEdits` itself, under a rename's rules. Lines may
  also be put above a line magic, which leaves it as it was.
- Resolving an item writes the provider's copy over the fitted one, so the
  model restores names afterwards.
- A server gets 0.9 seconds, under the manager's second, so a slow one
  doesn't take the others' items with it.
- Kernel and servers race: once one answers with items the other has 150 ms
  (`beside`). A later answer is dropped, not merged: the completer resets
  its selection on any new list and the model has no way to set it.
- The completer itself sets the query to the prefix the inserted texts
  share. A server's item narrows only by what was typed, and a second Tab
  doesn't fill in a prefix that would leave nothing listed.
- A text that comes without a range replaces back over what it repeats
  (`data.frame` after `data.fr`).
- A chosen item waits up to 0.3 seconds for a resolve under way. A choice
  that can't be made as listed now says so in the pane's notice.
- The client declares `additionalTextEdits` as not resolvable, so pyright
  sends them with the list. A server another editor initialized may send
  them only on resolve; they are used if they are above the cursor.
- The documentation panel was off in this app. It is now on for notebooks
  where a server completes; TypeScript notebooks are as they were.
- The capabilities the client library builds are replaced in `initialize`
  for completion, since its lists merge into objects.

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
