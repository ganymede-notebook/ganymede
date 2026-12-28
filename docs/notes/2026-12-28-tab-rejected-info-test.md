## 2026-12-28, the rejected kernel_info test ends on its own (#1467)

The Tab test for a kernel that rejects its info also marked the kernel dead,
which ends the wait by itself, so a broken rejection handler passed. Only the
case where the kernel dies while booting emits `dead` now. Shift+Tab has the
rejection case too, so a rejection can't count as an answer.
