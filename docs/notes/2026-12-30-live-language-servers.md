## 2026-12-30, changing a running server's language servers (#1577)

The Mac app will let a person add language servers in Settings. Its embedded
server runs kernels too, and restarting it for a changed `[language_servers]`
would end them, so the C ABI has `ganymede_server_set_language_servers`.

`LspManager` keeps its sessions behind a lock and compares specs: only a
server that changed or went is stopped. `connect` holds the lock while it
starts a process, so none is started for a server that has just been removed.
A single-root server now always has a manager, and one with no servers answers
404 at `/lsp/*` as before.

There is no REST route for this: a page of the server could otherwise name a
program to run. `ganymede serve` takes a changed config by restarting in
place, which keeps its kernels.
