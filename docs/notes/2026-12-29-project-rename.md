## 2026-12-29, Renames across files (#1542)

Rename Symbol in a text file now changes other files too, after a dialog.
`lib/lsp/project-rename.ts` reads every other file and checks that each range
replaced reads the old name before anything is asked or written. The open file
is changed in the editor and saved by its `TextDocument` first; the rest are
written one at a time with the contents API's `last_modified` check, which the
save in `text-document.ts` shares.

The check of the old name is all that stands for unsaved edits in another
tab: the shared server plans from that text, and the rename is refused only
when the edits move or alter a renamed place. Edits elsewhere in the file (a
line added after the last use) don't stop it, and that editor then says the
file changed on disk. Edits in another app are never seen by the server.

Servers count a byte order mark differently in a file they read from disk:
typescript-language-server leaves it out of the first line's columns, pyright
1.1.414 counts it. Both readings are tried, and the one that reads the old
name is used.

A file can fail after others are written. Nothing is rolled back:
the message names what was written and what wasn't.

Pyright 1.1.414 doesn't notice files changed on disk by anything, so a plan
could miss a use added to a file it had read, and the old-name check would
still pass. So after the first answer the page sends
`workspace/didChangeWatchedFiles` for the files it names and asks again,
once more if the second answer names others, and refuses after that. After
writing it sends the same, or a second rename would change only the open
file. Pyright takes the notification though it registered no watcher with
this client. A file the first answer doesn't name isn't announced.
