## 2026-12-30, Renaming a notebook under /private/var (#1584)

- **Cause:** `URL.standardizedFileURL` drops the leading `/private` of
  `/private/var` and `/private/tmp` only while the file exists.
  `Place.notifyLocalMove` worked out the old path after the move, so it could
  report `/private/var/…` for a notebook that `AppKernels` keeps as `/var/…`.
- **Fix:** `Place.rename`, which both sidebars use, reads the old local path
  before the move and passes it to `notifyLocalMove`.
- **A server rooted at `/`** can also name a file `/private/tmp/…`, and
  `AppKernels` keeps that path as it is. `AppKernels.moved` now follows such
  a notebook too, when it hears the short path.
- **The effect was narrow:** a page on the app's own server also reports the
  rename (`file-moved`, the relay's `moved`, `KernelHost.moved`), with paths
  joined to the root or mount as given. A window of this Mac's background
  server does not. Widgets (`WidgetCleanup`) and share entries
  (`ShareNotebooks.move`) already matched both spellings. So grants, folder
  access and secrets could stay behind when no such page heard of the rename.
- **iPad and iPhone:** by reading the code, a real device was affected the
  same way. The app's files are under `/private/var` there, and `AppKernels`
  keeps the path under the mount as given (`/var/…`,
  `MountTable.resolveNotebookPath`). Not tried on a device, and the
  simulator's files are elsewhere.
