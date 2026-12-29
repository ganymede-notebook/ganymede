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
- Kernel and servers race (`beside`): once one answers with items the
  servers have 150 ms more, the kernel 500, as only it knows names made
  while running. A later answer is dropped, not merged: the completer resets
  its selection on any new list and the model has no way to set it.
- A locked cell (`editable: false`) takes neither an import nor a rename.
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
