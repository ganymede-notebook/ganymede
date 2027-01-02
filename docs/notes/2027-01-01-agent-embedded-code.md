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
  the result cut back to the code. Not when closing them takes more than 64
  characters: 600 templates left open took seconds, on the main thread, for
  each chunk.
- The CSS grammar loses the rest of a block at an empty declaration (`;;`,
  or the `;` after a mixin), and reads a `{` in a string as a selector's. So
  those are blanked before parsing, and an open comment, string or
  parenthesis is closed.

What still differs from the web, found by comparing colors per character on
about 200 samples:

- The first character of a hole (`$`, or `{` in Python) keeps the host's
  color. On the web it takes the color of the embedded text around it.
- A template's quotes, and an f-string's still open, are the string color,
  not the second string color. That is the host's code, as before.
- In a format spec (`{x!r:>{width}}`), `!r` and the spec's braces are
  uncolored.
- The web reads no hole after a backslash (`f"\{x}"`); the apps do.
- The web leaves `jupyter.sql.query?.<Row>(…)` a string; the apps color it.
- `:` in an embedded JSON or TypeScript script is uncolored, and so are the
  tags in a `text/typescript-jsx` one.
- A CSS string still open is a string to the apps, and a value to the web.
- After a mixin at the start of a template (`${mixin}` or `${mixin};` on its
  own line) the web's parser misreads the next rule or declaration; the apps
  color it.
- A `"` or `'` left open with more code after its line stays as the host
  colors it. The web colors the rest of the line.
- A raw Python string with `\"` in HTML attributes is recovered differently
  by the two parsers.
- Text left open more than about 20 templates deep isn't colored until it
  closes.
