## 2026-12-29, Renames across files (#1542)

Rename Symbol in a text file now changes other files too, after a dialog.
`lib/lsp/project-rename.ts` reads every other file and checks that each range
replaced reads the old name before anything is asked or written. The open file
is changed in the editor and saved by its `TextDocument` first; the rest are
written one at a time with the contents API's `last_modified` check, which the
save in `text-document.ts` shares.

The check of the old name is also what refuses a file with unsaved edits in
another tab: the shared server read that text, and the disk differs.

Servers count a byte order mark differently in a file they read from disk:
typescript-language-server leaves it out of the first line's columns, pyright
1.1.414 counts it. Both readings are tried, and the one that reads the old
name is used.

A file can fail after others are written. Nothing is rolled back:
the message names what was written and what wasn't.

Pyright 1.1.414 doesn't notice the files written: a second rename straight
after changed only the open file. After writing, the page sends
`workspace/didChangeWatchedFiles` for those files, which pyright takes though
it registered no watcher with this client. typescript-language-server notices
by itself. A change made to a file by anything else is still not passed on.
