## 2026-12-28, Opening .ipynb files from Files and Mail on iPad and iPhone (#1409)

The iOS app now declares `org.jupyter.ipynb`, and a file from outside the
served folders opens in a working copy that is written back to it.

The type's handler rank is `Owner`. With `Default`, a tap in Files showed
a text preview with a Ganymede button, even with Ganymede picked under
Always Open With.

Why a copy: iOS grants the app that one file, not its folder, and the
server saves with a temporary file and a rename, which the grant doesn't
allow. A one-file mount in the server would have needed changes to rooms,
watchers, file ids and overlap checks, and an uncoordinated write in
place. A copy needs no server change, and writing back through
`NSFileCoordinator` is what iCloud Drive and other providers expect.

The write into the original isn't atomic, so the record is marked while
it happens and the bytes are kept beside the index. A marked record whose
original is those bytes, or their start, is our own write, whole or cut,
not someone else's change, even after a newer save.

A copy is followed by its path and inode and by the page's rename and
delete reports, never by being the only notebook left: a duplicate has
the same bytes, and writing it over the original would lose it. With no
evidence the record stops writing.

Pruning reads the original and removes a copy only when the two hold the
same bytes.

Every copy is watched from launch, not only those opened in that run: a
restored tab or a recent opens a copy without going through `open`. Only
those that differ are synced then; the rest when a page shows them, so
launch and each return don't read every original.

One sync of a record runs and at most one waits behind it, however many
triggers there are, so a stalled original holds one thread. The run
Shortcuts wait a moment for the room's save and write back before they
return, since iOS may then suspend the app.

On the iPhone the notebook screen waits for "Send crash reports?" to
close. The question is an alert that comes up at launch, and a push made
while it does is lost: SwiftUI empties the navigation path again, or keeps
it and UIKit still shows the list. That also lost the notebook reopened at
launch (#1225), and its record.
