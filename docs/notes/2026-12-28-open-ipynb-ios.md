## 2026-12-28, Opening .ipynb files from Files and Mail on iPad and iPhone (#1409)

The iOS app now declares `org.jupyter.ipynb`, and a file from outside the
served folders opens in a working copy that is written back to it.

Why a copy: iOS grants the app that one file, not its folder, and the
server saves with a temporary file and a rename, which the grant doesn't
allow. A one-file mount in the server would have needed changes to rooms,
watchers, file ids and overlap checks, and an uncoordinated write in
place. A copy needs no server change, and writing back through
`NSFileCoordinator` is what iCloud Drive and other providers expect.

The write into the original isn't atomic, so the record is marked while
it happens. A marked record whose original is the start of the copy is
our own cut write, not someone else's change.

Every copy is watched from launch, not only those opened in that run: a
restored tab or a recent opens a copy without going through `open`.
