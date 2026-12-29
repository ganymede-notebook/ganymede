## 2026-12-28, completion: a test for a cell changed after the cursor (#1520)

Choosing a language server's completion is refused when the cell changed
while the list was open. Only the part before the cursor and a cell that got
shorter were tested. Two cases now change the text after the cursor, one
longer and one as long. Without the check both insert the item instead of
refusing, the longer one over the line break too.

`apps-code.md` now also says that a rename is refused when a cell it would
change is locked. That includes TypeScript cells, whose released rename
changes a locked cell.
