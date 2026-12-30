## 2026-12-30, language servers in the Mac's Settings (#1578)

Settings › Kernels lists the language servers in `ganymede.toml` and adds or
removes one.

- The file is the only record, since both servers on the Mac read it. Nothing
  about language servers is kept in the app's own settings. A change is written
  as a patch of one table, so comments and tables written by hand stay.
- The app's server takes the new set while it runs (#1577). Restarting it, as an
  MCP change does, would end its kernels. The change goes through the queue the
  server's starts use, because a start that is waiting may have read the file
  before it was written, and it reads the file again when its turn comes.
- The background server reads the file only at its start, so it is owed a
  restart in the same way as for MCP settings. The texts about that now say
  "settings" instead of "MCP settings".
- Known servers are looked for on the app's PATH, which is the login shell's and
  what the server starts programs with. Which are running isn't shown: a window
  may be on either server, and only one of them could be asked from here without
  saying which.
- rustup puts a `rust-analyzer` in its `bin` that fails until the component is
  added, so a program that is rustup's own file counts only when a toolchain has
  the real one.
- Remove compares the table with the one it was shown for. A row can be out of
  date, as Ganymede's own editor can change the file with Settings open.
  If they differ it leaves the table and the row says so. Putting the question
  up again from the question's own button would depend on when its sheet closes.
- Settings doesn't install anything. It gives the command to copy.
