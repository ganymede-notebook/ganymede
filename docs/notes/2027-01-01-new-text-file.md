## 2027-01-01, New Text File (#1599)

- **Problem:** the editor opens and saves any text file (#1278), but nothing
  in the apps or the web UI made one.
- **New Text File…** asks for the whole name, from `untitled.txt`, makes an
  empty file and opens it in the text editor, data files too. It is in the
  browser's sidebar and command palette, the Mac's File menu and sidebar, and
  the iPad and iPhone sidebar's menus.
- **Web:** `createTextFile` (`lib/new-file.ts`) looks the path up, then saves
  through the contents API. The name checks are the ones Rename uses, plus
  `.ipynb`. The sidebar names the file in a draft row: Enter
  makes it and clicking away cancels. The row stays until that click is
  delivered, so it lands on what was pressed. A file isn't opened over
  something the person opened while it was being made.
- **Apps:** `FileSource.newTextFile` writes with `.withoutOverwriting` on
  this device. On a machine it asks whether the path is taken, then `PUT`s.
- **Limit:** the contents API has no create-only save, so where the file is
  made through it (the browser, the command palette, a connected machine) a
  file someone else makes between the look-up and the save is replaced.
