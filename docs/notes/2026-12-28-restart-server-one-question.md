## 2026-12-28, one question per restart (#1523)

Two problems left from the review of #1521, both found by reading the code.

- **Restart Server** asked twice about a server that answers nothing. With
  neither kernels nor terminals counted it went in place: a question about
  terminals, a request that timed out after 30 s, then a question about a
  full restart. With no kernel count the menu bar now asks about a full
  restart straight away. If the server lists kernels by the time of the yes,
  it is restarted in place after all, so one slow answer doesn't end them.
  The app's own check still tries in place when it can count nothing, because
  it prefers to keep kernels.
- A second MCP change while the first one's check was out, then **Later**,
  left Settings saying Ganymede restarts the server when no cell is running,
  and nothing did. `Later` now answers for every write made before the
  question was put. After a settings write made while a check was out, the
  process is forgotten before the next check, as `settingsChanged` does, so
  a restart that left the same process is tried again.

Tested with the fakes in `MenuBarHelperTests` and `ThisMacChecksTests`, on
Linux.
