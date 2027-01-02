## 2027-01-02, widget state after server runs: small gaps (#1661)

- A cell's change to a widget takes out only what that widget named before and
  no longer does, not everything it names: setting another key of a box no
  output shows keeps its children. Of what it let go, what an output shows or
  another entry that stays in the file names is kept: a child in two boxes, or
  moved to another, or a style two children share. A link's ends don't count:
  it goes with either of them. Replaced outputs still take everything. Not
  handled: a child let go that names its old box takes the box too, as before;
  ipywidgets' children don't name their parent.
- Entries handed to another kernel count toward its 64 MiB at once: older ones
  are dropped, never the ones just handed over.
- Taking the last entry out, by a run or a tool, removes the state object when
  only `state` and the version are in it, and `metadata.widgets` when nothing
  else is, also where an app wrote it: the app writes none for a notebook with
  no widgets. So the server no longer tracks whether it made the object.
- An e2e test covers an open app: a click while an agent runs a cell that
  changes the same widget and shows another stays in the file.
