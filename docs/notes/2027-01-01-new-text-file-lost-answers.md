## 2027-01-01, New Text File's messages when a rename's answer is lost (#1612)

- **A machine unmounted during the rename (web):** the mount's `404 No machine
  "<id>" is mounted` was taken as "nothing there", so the page sent the delete
  and didn't say an untitled file may have been left. `notFound` now excludes
  that message, as the apps do (`isNotMounted`), so the look-up and the delete
  count as failed.
- **Other callers of `notFound`** get an error too, where they took the
  machine's files to be missing. Recents keeps a notebook whose machine isn't
  mounted, and checks it again later.
- **A name that differs from the untitled one only in case** (`Untitled.txt`):
  when the name is found, the untitled name is now looked up too. If it is
  gone, the rename landed and the file opens. Web and apps send the same
  requests.
- **Still open:** on a disk that ignores case, a rename that landed and lost
  its answer is still reported as failed, since the untitled name still
  answers.
