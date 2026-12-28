## 2026-12-28, Problems from language servers in cells (#1461)

The web app now runs a language client (`apps/web/src/lib/lsp/`, on
`@codemirror/lsp-client`, loaded only where `lsp/status` lists a server).
A notebook's code cells are one virtual document, and each server's
diagnostics are mapped back to cells.

- The relay shares one process between sockets, so a second client's
  `initialize` reaches a running server. pyright answers it again; ruff
  answers `-32601`, which the client takes as already initialized.
- The relay numbers a shared document's versions from its first opener, so
  the client drops diagnostics only for versions older than its own.
- The relay drops a second tab's identical `didOpen`, so a server that
  doesn't republish on its own (ruff) shows that tab nothing until an edit.
- `vite dev` and `vite preview` needed `/lsp` in their proxy.
