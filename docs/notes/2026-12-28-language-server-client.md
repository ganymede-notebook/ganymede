## 2026-12-28, Problems from language servers in cells (#1461)

The web app now runs a language client (`apps/web/src/lib/lsp/`, on
`@codemirror/lsp-client`, loaded only where `lsp/status` lists a server).
A notebook's code cells are one virtual document, and each server's
diagnostics are mapped back to cells.

- The relay shares one process between sockets. The first client passed
  each socket's `initialize` on: ruff exits when another arrives during the
  first handshake, and answers `-32601` once it runs, which the client takes
  as already initialized (a connected machine can still run that relay).
- The relay numbers a shared document's versions itself; see below for what
  the client now gets.
- `vite dev` and `vite preview` needed `/lsp` in their proxy.

## 2026-12-28, One handshake and diagnostics by text in the relay (#1461)

Review of the client found the shared process wrong for two editors at
once. ruff exits if anything but `initialized` follows its `initialize`
answer, so two tabs opening on a cold server killed it, and once it runs it
refuses a second `initialize`.

- `router.rs` initializes the process once and answers later clients with
  the kept result. The relay sends `initialized` itself when the server
  answers, so a client that leaves or goes silent holds up no one.
- `documents.rs` sends diagnostics about an open document only to the
  clients whose text the server has, in their own versions, and keeps the
  last for a client that joins or catches up.
- A process being ended can still write; its messages no longer reach the
  next process's clients (they could now answer its `initialize`).

## 2026-12-28, Client fixes from review (#1461)

- A move and a reload give a cell another shared model under the same id;
  both watchers (problems and type errors) now follow it.
- Reconnects wait a random part of the backoff, half to all of it.
- `match` and `case` start a block only when the line ends in `:`; more of
  IPython's help and assignment forms are masked. A version from disk keeps
  the servers: the cells' language goes into it before the model reads it.
- Two tabs on one notebook are covered end to end, and with real ruff and
  pyright: two notebooks opened together on cold servers both get marks
  from one process each.
- A `pyrightconfig.json` at the root had no effect: pyright read it in a
  direct test only when `initialize` named `workspaceFolders`, and
  `@codemirror/lsp-client` sends `rootUri` alone. `workspaceFolders` isn't
  sent: pyright then lists every Python file under the root before its first
  answer, and the Mac app's server has the root `/`.
- A command's value is masked as `_0`, a name nobody defines. A short one
  was masked as `[]`, a list to pyright, which marked `files.s` after
  `files = !ls`.
