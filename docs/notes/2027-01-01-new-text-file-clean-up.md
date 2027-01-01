## 2027-01-01, New Text File's clean-up looks first (#1604)

- **Problem:** when the rename's answer was lost, New Text File deleted its
  untitled file without looking. If the rename had landed and another client
  had since made a new file of that name, theirs was deleted.
- **Now:** after a failure other than a 409, the chosen name is looked up
  first. If it is there, that is the file. If the look-up fails, nothing is
  deleted and the message says an untitled file may have been left. Only if
  nothing is there is the untitled file deleted; should it already be gone,
  the name is looked up again. Web and apps send the same requests.
- **Still open:** the contents API has no conditional delete, so a rename
  that lands between the look-up and the delete, with a new untitled file made
  in that gap, can still lose that file.
