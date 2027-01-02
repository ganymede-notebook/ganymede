## 2027-01-01, server runs save widget state (#1631)

Cells run into a room (the execute endpoint and the MCP run tools) now save
`metadata.widgets`. `POST /api/notebooks/run` and `notebooks.run` already did,
in their saved copy.

- The handler passes a running cell's widget changes to the room, at most
  about once a second (`ganymede_exec::widget_change`). The room writes the
  document only when the cell is done.
- An open app writes the same metadata and knows more (a person's slider
  moves never reach the server). So an entry already in the file gets only the
  keys the cell changed. When the entry differs from how the room last saw it,
  someone wrote it: what the cell changed before that is dropped, what it
  changes after applies. A change still held back (up to about a second) when
  an app writes counts as coming after.
- An entry no output shows is removed if every state key it has is as the
  kernel left it, with the same buffers: an app leaves out defaults.
- Dropping outputs (`keep_outputs: false`, `cell_clear_outputs`) or deleting a
  cell through MCP takes the entries only those outputs showed, whoever wrote
  them: the values may be private. A cell marked to drop its outputs saves no
  widget state.
- The server and an app each write all of `metadata.widgets` as one key, so of
  two concurrent writes one wins. Not fixed.
- The write is in the same edit as the cell's outputs, also for a failed or
  interrupted cell. Notebook metadata doesn't touch the clean-run stamp or
  the "changed by others" marks.
- Numbers compare by value: a JavaScript client writes a kernel's `1.0` as
  `1`.
- What runs heard of each widget is kept with the kernel's process
  (`RunningKernel::process_state`), not the room, which closes when idle. A
  shutdown, death or restart drops it.
- A scratch run adds to what is known, so a recorded cell can show a widget it
  made. Its change to a widget already saved isn't written to the file.
