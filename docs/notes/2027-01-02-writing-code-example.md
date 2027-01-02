## 2027-01-02, an example of the editor (#1656)

**17 Writing Code in a Cell** has something to try for each thing the cell editor
does: type errors, completion, signatures, rename, and HTML inside code.

- A type error is marked only after the cell is edited, so a saved cell with a
  mistake opens with no mark. The first draft said the red line was there;
  trying it in the page showed it isn't. The example asks for a small edit.
- A cell left unfinished on purpose, such as `trips[0].`, stops Run All. The
  example starts from code that runs and asks the reader to type the dot.
