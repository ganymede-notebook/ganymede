## 2026-12-28, shared file editor (#1488)

The browser app now edits text files. `lib/file-editor.ts` (CodeMirror, no
React, no backend) is meant for the apps' windows too;
`lib/text-document.ts` carries over what `EditorDocument.swift` learned.

Things that are easy to get wrong:

- CodeMirror turns every line ending into `\n`. The editor remembers the
  file's ending and puts it back; a file that mixes them is split on `\n`
  only, so each `\r` stays in its line and saving changes nothing else.
- A new version from disk replaces one range, so the cursor stays. The scroll
  stays only with `scrollSnapshot()` mapped through that change: without it
  the view moves by as many lines as came in above. jsdom can't see this, so
  `e2e/text-files.spec.ts` checks it.
- The history is dropped before the new text goes in, or undo maps old steps
  onto it.
- Reads, saves and moves go through one queue, so a poll answered late can't
  undo a save, and a save during a save waits instead of being lost.
- The pane keeps its React key across a rename, so unsaved edits survive it.
- The address keeps `view=text` for a data file opened as text, so reload
  comes back to the text.
- The highlight limit for files is a million characters. The 20,000 one is for
  static code blocks and would have left ordinary source files plain.
