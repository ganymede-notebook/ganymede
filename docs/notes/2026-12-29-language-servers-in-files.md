## 2026-12-29, Language servers in text files (#1513)

The browser app's text editor asks the server's language servers for marks,
completion, hover, signature help, definition, rename and formatting
([apps-code.md](../../apps/web/docs/apps-code.md#language-servers-in-text-files)).

- **Cells' requests, not the library's extensions.**
  `@codemirror/lsp-client`'s editor extensions take one server for an editor.
  A file has every server that matches it, as a notebook does, so the file is
  a one-part document over the same connections and requests, and the marks,
  hover and prompts are the cells'. Only the list is new: CodeMirror's
  autocomplete, which cells don't use.
- **Verbatim text.** A notebook's document normalizes line breaks and adds a
  last one; a file's is the editor's text, so positions are the editor's. A
  `\r` with no `\n` after it is sent as a space.
- **Snippets.** A server is told snippets are taken, for cells too: it is
  initialized once, by whichever editor connects first, and VS Code's HTML
  and CSS servers offer no completion without it. Cells, which used to leave
  snippet items out, now insert them cut at the first field (`push()`, the
  cursor between): a cell has no fields to fill, and placeholder text would
  run as code.
- **Formatting.** VS Code's HTML and CSS servers advertise it only when
  `initializationOptions.provideFormatter` is set. A server's edits are
  applied to the text and diffed, so one that replaces the whole file still
  leaves the cursor with its text. The diff has one bound, for a 1 MB file
  to take under 200 ms: past it lines are paired ignoring the space around
  them, and past that the file is replaced with the cursor at its line and
  column.
- **Typing and Enter.** A list that opens by itself takes the next Enter, so
  it opens only for a name that something in it starts, or for a trigger
  character a server lists, which that server is told of. Letters found
  further on, and numbers, are left to Tab. typescript-language-server
  answers globals for a closing quote or a `/` when asked as invoked, and
  nothing when told of the character.
- **Long lines.** A file asks as it is typed in, so work for each item is
  bounded by the item's text: with 1,000 items on a 500 KB line, reading an
  answer went from about 3 s to 3 ms.
- **Late imports.** An item goes in at once; an import that comes with its
  resolve follows, and undo takes both where nothing came between.
- **Cost.** CodeMirror's completion is one module with the bracket closing
  the editors already load, so its list is part of the app's first load
  (about 7 kB compressed). The client itself loads only for a file a server
  matches.
