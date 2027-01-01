## 2027-01-01, New Text File (#1599)

- **Problem:** the editor opens and saves any text file (#1278), but nothing
  in the apps or the web UI made one.
- **New Text File…** asks for the whole name, from `untitled.txt`, makes an
  empty file and opens it in the text editor, data files too. It is in the
  browser's sidebar and command palette, the Mac's File menu and sidebar, and
  the iPad and iPhone sidebar's menus.
- **Never replacing:** after the look-up, an untitled file is made and
  renamed to the name, and deleted if the rename fails. If it is already gone
  and the name is there, the rename landed and only its answer was lost. A
  standard Jupyter server checks and then renames, so a file made at the same
  moment may be replaced. Browser storage saves straight to the name, with
  the same gap: its drive picks an untitled name without looking for a file
  that has it.
- **Web:** `createTextFile` (`lib/new-file.ts`). The name checks are the ones
  Rename uses, plus `.ipynb`. The sidebar names the file in a draft row:
  Enter makes it and clicking away cancels. The row stays until that click is
  delivered, so it lands on what was pressed. A file isn't opened over
  something the person opened while it was being made.
- **Apps:** `FileSource.newTextFile` writes with `.withoutOverwriting` on
  this device, and on a machine makes and renames as the web does.
