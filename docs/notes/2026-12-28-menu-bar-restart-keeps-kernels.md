## 2026-12-28, Menu bar and MCP settings restarts keep kernels (#1343)

The menu bar's Restart Server and Restart to Update, and the restart after a
change of the MCP settings, now restart the background server in place where
it can, as an app update does (#1308). Decisions worth knowing:

- **A change of the MCP settings is one more way to be out of date.** A server
  whose `ganymede_started` is before the write, or that has none, is stale, so
  the queue, the busy retry and the questions are the ones an update uses. What
  is owed is kept in UserDefaults, so it survives a quit.
- **5 s of margin.** The server reads its config a moment before it stamps
  `ganymede_started`, so until a restart is made for a change, only a server
  started 5 s or more after the write counts as having read it.
- **Asked or tried once.** After Later, a full restart, a lost or late server,
  or a restart already queued, the app doesn't restart it again by itself for
  that change. The note stays until a check finds a server started after the
  write, whoever restarted it, or the full restart for a server the app can't
  check has run.
- **A new change tries again**, also for a process already asked about, and for
  one that came back late.
- **Restart Server doesn't wait for a busy kernel.** It asks, and a yes
  restarts fully, so a hung kernel can still be ended from the menu.
- **The menu bar asks again** if more would be lost by the yes than the
  question showed, and starts over if the server restarted meanwhile.
- **A server the app can't check** is restarted fully after a change, kernels
  included and without a question, as before: an unsigned build, one listening
  on all addresses, or one started from another copy of the app. One whose
  state can't be read gets one retry first, since it may only be restarting.
- What both targets need is in `BackgroundServerRestart.swift`: the requests,
  the wait after a 202, and the sentences about what a restart ends.
