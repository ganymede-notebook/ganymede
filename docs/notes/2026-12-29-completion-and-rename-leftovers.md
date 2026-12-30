## 2026-12-29, Leftovers of completion and rename in text files (#1534, #1549, #1554)

- A text document says what its last save came to, for a rename to know
  whether the open file was written. A document discarded while its save
  waited its turn kept the answer of the save before; it now says `nothing`,
  unless that save had written the same edits, or may have.
- Enter on a name typed out in full starts a line even when the server would
  send an import for it if asked: the answer may take seconds, and holding
  Enter for it, or taking the name each time, would cost every plain word a
  second Enter. The docs say so, and that Tab brings the import.
- Tests for a completion of a word longer than the text first read near the
  cursor, for an item that goes after the word rather than on from it, and
  for a whole name whose snippet has fields.
- A rename in cells looks once more whether the notebook can be edited, after
  the name is typed and the servers have answered. A line that starts with
  `from` after a backslash, as of `raise`, isn't read as an import.
