## 2026-12-28, A notebook stays read-only until its room has the lock (#1406)

When another server let go of a notebook, text typed in the first second
or so could vanish. The contents API called the file `writable` as soon as
the lock was free, but this server's room only takes the lock on its next
retry, up to a second later, and undoes edits until then. The page trusted
`writable` and let the person type.

`writable` now stays false while a room of this server is still read-only
on the file. The room keeps a `Waiting` guard while it waits, which
`Locks::read_only_here` (was `owned_elsewhere`) checks first, before
whether this server holds the lock: with two rooms on one file (a symlink),
one can have it while the other still undoes edits.

`read-only-lock.spec.ts` hit this in CI but usually passed over it: it
looked for the typed text in the cell, where it shows until the undo
arrives. It now waits for the text to reach the file. With the server's
retry slowed to four seconds and no fix, the old check passed 7 of 8 runs
and the new one failed all 4.
