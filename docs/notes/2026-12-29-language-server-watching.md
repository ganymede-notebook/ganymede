## 2026-12-29, Language servers hear of files changed on disk (#1547)

pyright, told that its client watches nothing, answers from what it read:
after a `git checkout` it still listed references that were gone. The relay
now says in `initialize` that the client watches files, keeps the server's
registrations for `workspace/didChangeWatchedFiles`, and watches the
workspace folders the editors share (`ganymede-lsp`'s `watch.rs`).

- The relay and not the page: it is beside the files, one for every client,
  and works with no tab to poll from.
- Workspace folders alone are watched. A lone `rootUri` is often the whole
  root dir (the web app's) or JupyterLab's `.virtual_documents`, and pyright,
  given no folder, takes no notice of the changes it is told. The client is
  always said to watch: the server is initialized once, a folder may come
  later, and pyright never watches by itself.
- A folder that isn't there, or lost its watch, has no event to announce its
  return (its parent isn't watched), so it is looked for every 2 s, only
  while there is one. A directory deleted while a program holds it open
  keeps its watch and says nothing, so each flush also checks that a folder
  is still the directory that was watched.
- A watch a directory on Linux, so `node_modules` and the like cost none.
  macOS and Windows watch each folder whole and filter.
- The patterns are matched by `glob.rs`: `globset` would have added `bstr`.
  Absolute patterns match the whole path, since a server told that relative
  patterns aren't taken may send those.
- The watch's thread must never block the OS watcher's: adding a watch waits
  on that thread, so events go to a bounded queue with `try_send`, and a full
  one counts as lost events.
- No open or close events (`EventKindMask::CORE`): a server reading a project
  fills the queue with them. In a test, 5,000 files deleted and rewritten
  while 4 threads read them told the server of 3,274 to 3,902 of them with
  those events, and of all 5,000 without.
- A loss is made up for by watching again and walking the folders for files
  whose mtime or ctime is since the queue was last empty. Deletions in a loss
  can't be known.

Checked by hand with pyright 1.1.414 and ruff through the built server,
against a build without the change: a use written to a file on disk joins the
references, `git checkout` of a branch changing 200 files and back moves them
both ways (without, the 200 files' references stayed after going back), a
`ruff.toml` written on disk changes ruff's diagnostics, and a project with
25,000 directories under `node_modules` takes 4 inotify watches. With the
root dir `/`, an editor naming only that costs no watch, and a second adding a
project folder has its uses added and removed on disk in the references. As the only
folder, a project deleted and made again, or not there when told, is followed.
