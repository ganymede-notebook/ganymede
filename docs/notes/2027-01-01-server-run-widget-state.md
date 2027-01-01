## 2027-01-01, server runs save widget state (#1631)

Cells run into a room (the execute endpoint and the MCP run tools) now save
`metadata.widgets`. `POST /api/notebooks/run` and `notebooks.run` already did,
in their saved copy.

- The run records what each cell's comm messages changed
  (`NotebookRun::record_widget_changes`) instead of keeping whole state. The
  room keeps the accumulated state, so there is one copy.
- An open app writes the same metadata and knows more (a person's slider
  moves never reach the server). So an entry already in the file gets only the
  keys the cell changed, one that changed while the cell ran is left alone,
  and one no output shows is removed only if it still equals what the server
  has.
- The write is in the same edit as the cell's outputs, also for a failed or
  interrupted cell. Notebook metadata doesn't touch the clean-run stamp or
  the "changed by others" marks.
- Numbers compare by value: a JavaScript client writes a kernel's `1.0` as
  `1`.
- What the room has heard of lives as long as the room. After it closes, a
  re-run leaves the earlier run's entries in the file, since the server only
  removes widgets it knows.
