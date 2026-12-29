## 2026-12-29, HTML and CSS highlighted inside code (#1517)

`apps/web/src/lib/embedded-languages.ts` parses text inside TypeScript,
JavaScript and Python as SQL, HTML, CSS or JavaScript. Each host has one
rule function: given a syntax node, it returns the embedded language and
the ranges of its text, holes left out. A Lezer language has one `wrap`,
so SQL's rule (#708) moved into the JavaScript rule, and another host
adds a rule and a line in `sql-languages.ts`.

A rule answers for the outermost node its answer depends on: the tagged
template or the call, not the string. With the mount on the string, a
large template kept its old language after an edit of the tag far enough
before it, because the parser reused the string's subtree. SQL's rule had
that fault; the edit tests cover it now.

The embedded parser reads what the program would get: `\"` in a string
is `"`, and `{{` in an f-string is `{`. Other escapes, such as `\n`, are
left as written.

A cell's CodeMirror language comes from the notebook's metadata only, so
`%%html` (and `%%javascript`, `%%js`, `%%css`, `%%sql`) is a rule on the
Python tree's top node rather than a change of the cell's language. It
follows the first line as it is typed.

The HTML, CSS and JavaScript parsers were already in the startup chunks,
through Markdown. The rules are a chunk of their own (3.5 kB) that loads
with the host language, as SQL's did, so a Python notebook now loads
lang-sql too (37 kB), for `%%sql`.

HTML and CSS list no brackets to close, so in an editor with
`closeBrackets` the quote that ends the host's string would have been
typed twice; the host's brackets are a fallback. The cells have neither
`closeBrackets` nor a Toggle Comment key (JupyterLab drops `Mod-/` from
the keymap and leaves it to a command the app doesn't register), so what
they show is the colors and closing tags. The comment syntax at the cursor
is the embedded language's, for an editor that has the command.

The agent's code and the reference pages use a registry of their own,
which now wraps the same languages, so they also highlight SQL templates.

Not covered: completion or a language server inside embedded text, the
Swift highlighter, and t-strings, which `@lezer/python` doesn't parse.
