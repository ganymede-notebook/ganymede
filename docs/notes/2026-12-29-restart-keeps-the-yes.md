## 2026-12-29, a late kernel count keeps the yes (#1530)

Left from the review of #1527. When the menu bar couldn't count the kernels it
asks about a full restart, and if the server lists kernels by the time of the
yes it restarts in place. It did that by starting over, which dropped the yes,
so terminals the question had named were asked about again. It now goes on in
place with what the yes covered: those terminals, and kernels that can't be
kept, since the question said that restarting stops them. More terminals, a busy
kernel or another server still ask, as do a refused restart and a new version
that reports a problem starting. A yes to a question that showed no kernel
covers none. If an update is found waiting after an earlier restart in place, the
yes stands for the full restart, since one in place wouldn't take the update.

Tested with the `MenuRestart` fake in `MenuBarHelperTests`, on Linux.
