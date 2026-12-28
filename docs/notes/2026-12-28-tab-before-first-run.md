## 2026-12-28, Tab before a notebook's first run (#1454)

Tab did nothing until a cell had run: a notebook starts no kernel on open,
and only a run started one. Tab and Shift+Tab in a code cell now start it
too, wait for `kernel_info`, then ask, unless the cell, its text, the
cursor, the mode or the focus changed meanwhile. A kernel that dies while
booting, or is swapped for another (JupyterLab disposes the old
connection), leaves `kernel.info` pending for good, so the wait also ends on
`dead` and `disposed`, and Tab still offers the cell's words. Tab at a
line's start was swallowed: our binding lacked JupyterLab's
`:not(.jp-mod-at-line-beginning)`. Only the plain Tab binding has it, so a
rebound Complete key still completes there.
