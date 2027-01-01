## 2027-01-01, HTML, CSS and SQL inside code in the agent's replies (#1536)

The Mac, iPad and iPhone apps now color the embedded text that the web
colors, by the same rules (`AgentEmbeddedCode.swift`).

- The embedded text is put together into its own string, parsed, and the
  colors mapped back. `includedRanges` would have kept the host's offsets,
  but the stand-in for a hole needs a changed character.
- HTML and CSS use tree-sitter-html and tree-sitter-css 0.23.2, with our own
  queries, so the captures name the colors `@lezer/html` and `@lezer/css`
  give.
- SQL has no grammar: `AgentSQLHighlight.swift` repeats
  `@codemirror/lang-sql`'s tokenizer for the DuckDB dialect.
  `agent-sql-words.test.ts` keeps its word lists equal to the dialect's.
- tree-sitter reads `sql<Row>` before a template as two comparisons, so the
  tag is read from the text before the template.
- A string still open at the end of a reply is an error to tree-sitter. The
  open strings, holes and brackets are closed, the code parsed again, and
  the result cut back to the code.

What still differs from the web, found by comparing colors per character on
about 80 samples:

- The first character of a hole (`$`, or `{` in Python) keeps the host's
  color. On the web it takes the color of the embedded text around it.
- A string that is still open colors its opening quote as a string, where
  the web uses its second string color.
- `:` in an embedded JSON or TypeScript script is uncolored.
- The web leaves `jupyter.sql.query?.<Row>(…)` a string; the apps color it.
- Odd HTML (a raw Python string with `\"` in attributes) is recovered
  differently by the two parsers.
