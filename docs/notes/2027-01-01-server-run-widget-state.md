## 2027-01-01, server runs save widget state (#1631)

Cells run into a room (the execute endpoint and the MCP run tools) now save
`metadata.widgets`. `POST /api/notebooks/run` and `notebooks.run` already did,
in their saved copy.

- The handler passes a running cell's widget changes to the room once a
  second (`ganymede_exec::widget_change`), the rest when the cell is done. The
  room writes the document only then.
- An open app writes the same metadata and knows more (a person's slider
  moves never reach the server). So an entry already in the file gets only the
  keys the cell changed. From the cell's first widget change, an entry that
  differs from how the room last saw it was written by someone: what the cell
  changed before that is dropped, what it changes after applies. A change not
  yet sent (up to about a second) counts as coming after.
- A shown widget the file lacks is written from what is known, also if it was
  removed while the cell ran.
- Removed entries: those that outputs a run replaced, or MCP or the host API
  dropped or deleted, showed and nothing shows now, whoever wrote them; and
  those no output shows that have no state the kernel didn't give them (an app
  leaves out defaults). Links with an end among the removed go too.
- What is removed is kept, as the file had it, with what is known of the
  kernel's widgets. Showing the widget again saves the same values. A closed
  widget stays forgotten.
- Dropped values may be private, so they leave the file. A cell marked to drop
  its outputs saves no widget state. An app that has the notebook open still
  holds the widget and can save it again.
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
- A kernel handed over in a server restart or update starts with nothing
  known, so a widget made before it and first shown after has no saved state
  until something else saves it. The same goes for changes a background task
  makes after its cell ended: they are not heard.
- A scratch run adds to what is known, so a recorded cell can show a widget it
  made. Its change to a widget already saved isn't written to the file.
