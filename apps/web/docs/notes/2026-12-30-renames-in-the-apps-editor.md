## 2026-12-30, renames across files in the apps' text editor (#1575)

The apps' editor page makes a rename that reaches other files with the browser
app's `project-rename.ts`. That module takes a small `FileBackend` and a part of
`TextDocument` now, which `lib/lsp/app-rename.ts` answers from questions to the
app: `model`, `write` and `save`.

The page has no more reach than before by itself. A Mac's server is rooted at
`/`, so a page that could write any path could write any file of the person's.
The app therefore asks (`rename`), in a native sheet the page can't press, and
lets each file listed there be written once. That ends with the rename
(`renamed`), or as the page closes or starts again, which is also a no to a
sheet still open.

The page's own file is saved by its `EditorDocument`, so the edited mark, the
conflict bar and the poll stay right. A save that got no answer is told apart
from one refused (`Failure.unanswered`), since the page takes its change back
only after the second.
