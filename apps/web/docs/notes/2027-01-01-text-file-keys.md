## 2027-01-01, keys above the keyboard in text files (ganymede#1624)

Only a cell had the row of keys over the on-screen keyboard: `KeyboardBar`
took a notebook. Text files, in the browser and in the apps' own editor page,
had no Tab, Esc or arrows.

- **One row, two editors.** The row now types into a `BarEditor`, made from a
  notebook or from a `FileEditor`. A file's row has no Run, and its esc is a
  real Escape key.
- **Brackets and quotes.** A symbol from the row is offered to CodeMirror's
  input handlers first, as typed text is, so brackets and quotes close.
- **esc then tab.** After Escape, CodeMirror leaves the next Tab to the
  browser for two seconds, so the row turns that off before it sends Tab.
- **Tab after text** asks a language server for completions, as a hardware
  Tab does.
- **Room for the row.** A file's scroller is CodeMirror's own, which
  `keepCaretAbove` skips. So the editor gets shorter instead, and CodeMirror
  keeps the cursor in it.
- **The apps.** `file.html` loads the row on a touch screen. On the iPhone
  the app leaves out the system's form bar while the row shows, as for cells,
  and the keyboard code is shared with `PageModel`.
- **The page's own text pane.** In the iPhone app a file on a server connected
  by address, or in the browser, opens in the page. It says `editingText`, and
  the app leaves out the form bar for it too. The app's own bars stay.
