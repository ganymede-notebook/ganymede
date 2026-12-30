## 2026-12-29, Sidebar and tab text size leftovers (#1518)

- A folder's error and the offline line wrap, at the standard size too:
  `InterfaceRowText` takes a text style and `wraps`.
- While a text size is set, Find's "No matches" and "Searching…" are a row
  under the files' heading. Over the middle of a short list, large text
  covered that heading. Unset, they are where they were.
- The unit tests don't compile `NativeChrome.swift` or `MachineWindow.swift`,
  so the rows they test moved to files of their own, which `project.yml` lists:
  `RunningList`, `FolderContents`, `PlaceMenu`, `StartFolderNoticeRow` and
  `FindStatusViews`.
