## 2027-01-01, The text editor and an unmounted machine (#1614)

- **Before (web):** the mount's `404 No machine "<id>" is mounted` was taken as
  a deleted file: a save marked it deleted on disk, and a rename across files
  said "it was deleted."
- **Now:** the editor shows the mount's message. A save says `The file could not
  be saved: No machine "<id>" is mounted`, keeps the edits unsaved and writes
  nothing, as does Save Mine on a file already marked deleted.
- **Browser storage is unchanged:** its drive answers a 404 of its own, so a
  file gone there still reads as deleted.
