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
state is written a second after it changes, 30 seconds after the first
unwritten change at the latest, and on hide, reload, close and kernel restart.

Things that are easy to get wrong:

- A kernel answers the restore after the cell it is running, so a first run's
  widgets arrive during the first restore. They count as changes; what that
  restore loads does not, or opening a notebook would edit it. A reconnect
  restores again, and what it brings is what changed while the page was away,
  so it counts too.
- The live state holds only the models with a comm. Writing it automatically
  would have dropped other cells' saved state after a restart, so a write
  keeps the saved entries that the outputs still show.
- cdp-kernel doesn't tell one window what another changed, so a window's live
  state can be older than the file's. A write takes only the widgets that
  changed here since the last one (or that the first restore found different
  from the file, or that changed while it ran) and leaves the file's entry for the rest.
- A restart keeps the kernel's manager and marks every comm dead, which
  empties the live state. The pending write goes in `disconnect()`, before
  that.
- A trailing delay alone never fires for a widget the kernel keeps updating,
  hence the maximum wait.
- A restore can fail on the kernel or on the file's own state. Only the first
  may keep the file's state from being overwritten, or a bad state would stay
  for good. `set_state` asks the kernel for its comms too, so that failure
  counts as the kernel's.
- `session.ready` never settles when the join fails, so the pane says when the
  join has ended.

`e2e/widget-reopen.spec.ts` covers close and reopen, reload with and without
the kernel, the Run cell button, two windows on one notebook, a change made while the kernel's socket is
down, a restart under a widget that never rests, and that opening alone leaves
the file's bytes unchanged.
