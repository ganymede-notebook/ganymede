## 2027-01-01, New Text File's clean-up looks first (#1604)

- **Problem:** when the rename's answer was lost, New Text File deleted its
  untitled file without looking. If the rename had landed and another client
  had since made a new file of that name, theirs was deleted.
- **Now:** after a failure other than a 409, the chosen name is looked up
  first. If a file is there, the rename is taken to have landed and nothing is
  deleted. If the look-up fails, nothing is deleted and the message says an
  untitled file may have been left. Only if nothing is there is the untitled
  file deleted; should it already be gone, the name is looked up again. Web
  and apps send the same requests.
- **A name that differs only in case** (`Untitled.txt`): on a disk that
  ignores case the untitled file answers the look-up, so that proves nothing
  and the message says it may have been left.
- **Still open:** the contents API can't say whose file it found, and has no
  conditional delete. If the rename failed and another client made the chosen
  name at that moment, theirs opens and our untitled file stays. A rename
  that lands between the look-up and the delete, with a new untitled file made
  in that gap, can still lose that file.
- **Also:** the Mac field's `selectText` override is gone. AppKit ends the
  edit in `selectText`, after which the field selects all its text anyway.
