## 2027-01-02, a journal among the examples (#1654)

No bundled example opened in the journal view. **16 A Journal with an Agent**
does: Claude works through a question about `runs.csv`, revises its answer, and
answers a request.

- What makes a journal is cell metadata, which the examples' sources couldn't
  give. `<!-- cell {...} -->` now sets the next cell's `metadata.ganymede`. A
  request needs its own cell's id and its answer's, so the build script fills
  those in.
- The analysis is Claude's own, done on the file. The person's two messages were
  written for the example, and the notebook says so.
- The docs page shows the cells without who wrote them: that is in the apps only.
