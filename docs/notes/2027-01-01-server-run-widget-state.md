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
- An app leaves out keys at their defaults, `_model_name` among them, so its
  entry can't be merged with what runs heard. For each widget the kernel's
  process keeps one or the other: what runs heard, or the entry the server
  took out of a file, as it was, with later kernel changes applied. A widget
  shown again gets that entry back, else one written from what runs heard.
  The entry is still kept then, for another notebook or a lost write. What a
  run removes goes to a running kernel that holds the widget, if one does.
- The running cell's changes not yet written are kept in the same place, so
  an entry removed while it runs is kept with them, unless an app wrote the
  entry after them.
- An entry is removed when outputs that showed it are replaced by a run, or
  dropped or deleted by MCP or the host API, and nothing shows it now; or when
  the kernel closes the widget. Links with a removed end go too. Entries an
  app's own edit orphans are the app's to drop.
- What the replaced outputs showed, and what widgets the cell closed or changed
  held, is read from the entries as they were before the cell's changes; what
  is shown from the entries after them. So a box that is closed or given other
  children takes its old ones.
- What an MCP or host API removal takes goes to a running kernel that holds one
  of the dropped widgets (the last to run the notebook, if several do), else
  the session's, else the last to run the notebook
  (`POST /api/kernels/{id}/execute` needs no session).
- A kernel's kept widgets are limited to 64 MiB of state and buffers. Over it,
  those changed longest ago are dropped: one shown later for the first time, or
  again, then has no saved state. Widgets the running cell opened are saved all
  the same.
- Dropped values may be private, so they leave the file. A cell marked to drop
  its outputs saves no widget state. An app that has the notebook open still
  holds the widget and can save it again.
- The server and an app each write all of `metadata.widgets` as one key, so of
  two concurrent writes one wins. Not fixed
  ([ganymede#1641](https://github.com/ganymede-notebook/ganymede/issues/1641)).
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
  makes after its cell ended: they are not heard. Neither is fixed
  ([ganymede#1641](https://github.com/ganymede-notebook/ganymede/issues/1641)).
- A scratch run adds to what is known, so a recorded cell can show a widget it
  made. Its change to a widget already saved isn't written to the file.
