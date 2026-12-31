## 2026-12-31, Renaming an open text file on the Mac (#1566)

- **A text file's tab follows a rename in the sidebar,** in every window, as on
  the iPad: `SidebarFileMoves.moved` told only the pages. The tab's request,
  which the saved window layout keeps, and its document change together, so
  unsaved edits are saved to the new name. Before, the editor said the file was
  gone.
- **File › Rename… is on for a text file.** It goes through the sidebar's own
  file source, so a machine's file is renamed on the machine, and the sidebars
  list their folders again. It doesn't save first, as it does for a notebook:
  the edits stay in the tab. It is off while the file is missing.
- **The sidebar reads the item's path before it moves or trashes it.** For a
  file under `/private/var` or `/private/tmp`, `standardizedFileURL` drops
  `/private` only while the file exists, so afterwards no tab matched. The UI
  test found it; pages had the same fault. `SidebarFileMoves.rename` and
  `trash` hold those steps, so a unit test covers them. `Place.notifyLocalMove` still has
  it (#1584).
