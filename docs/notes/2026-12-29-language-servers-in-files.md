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
  snippet items out, now insert their text.
- **Formatting.** VS Code's HTML and CSS servers advertise it only when
  `initializationOptions.provideFormatter` is set. A server's edits are
  applied to the text and diffed, so one that replaces the whole file still
  leaves the cursor with its text.
- **Cost.** CodeMirror's completion is one module with the bracket closing
  the editors already load, so its list is part of the app's first load
  (about 7 kB compressed). The client itself loads only for a file a server
  matches.
