## 2026-12-27, Widgets after reopening (#1383)

Widgets turned into `Widget(<id>)` text when a notebook was reopened or its
page reloaded, for two reasons. The outputs are drawn before the session
rejoins its kernel, and with no saved widget state there was no widget
renderer yet; the kernel joining redrew only outputs drawn from saved state.
And the state was written only before the page's own save, which a room, whose
server saves, almost never runs.

The renderer is now ours and registered once: it draws from the manager there
is and redraws itself when a kernel joins. Redrawing by `outputs.set` would
have edited the shared document and taken trust away in other clients. The
state is written a second after it changes, and on hide, reload and close.

Two things that are easy to get wrong:

- A kernel answers the restore after the cell it is running, so a first run's
  widgets arrive during the first restore. They count as changes; what that
  restore loads does not, or opening a notebook would edit it. A reconnect
  restores again, and what it brings is what changed while the page was away,
  so it counts too.
- The live state holds only the models with a comm. Writing it automatically
  would have dropped other cells' saved state after a restart, so a write
  keeps the saved entries that the outputs still show.

`e2e/widget-reopen.spec.ts` covers close and reopen, reload with and without
the kernel, the Run cell button, a change made while the kernel's socket is
down, and that opening alone leaves the file's bytes unchanged.
