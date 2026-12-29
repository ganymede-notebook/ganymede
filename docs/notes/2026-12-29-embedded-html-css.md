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

For quotes, backslashes and braces the embedded parser reads what the
program would get: `\"` in a string is `"`, and a doubled brace in an
f-string is one brace. Other escapes, such as `\n`, are left as written.

A parse over an overlay takes time with the square of its ranges, one
more for each hole or escape, so a text with more than 2,500 of them
stays a string. Full parses, median of five in Node, for an `html`
template of `<p>${x}</p>` lines: 85 ms at 2,500 holes, 135 ms at 3,000
and 279 ms at 5,000. Escaped quotes cost less: 108 ms at 5,000.

A cell's CodeMirror language comes from the notebook's metadata only, so
`%%html` (and `%%javascript`, `%%js`, `%%css`, `%%sql`) is a rule on the
Python tree's top node rather than a change of the cell's language. It
follows the first line as it is typed. Its range starts at that line's
newline: in an indented or quoted Markdown fence, a range that starts
after it is parsed out of place.

`css` is often a method that takes a selector (`response.css("div.a")`),
so in Python only a function named `css` counts, not a method.

A hole left out of the text made what follows it read as the missing
token: in `<a href=${u} class="b">`, `class` became the value of `href`.
In HTML and CSS a hole now keeps its first character (`$` or `{`), and
`StandInParser` gives the embedded parser an input that reads it as `x`.
A hole alone on its line gets none where it may be a CSS mixin, or `x`
would join the next declaration. The parser ends a name where the text
goes on, so a tag name that is a hole spans all of it, and closes with
it. `autoCloseTags` asks what language is before the `>`, which after a
hole is the host's, so a second input handler closes that case.

Nothing inside a `%%html` body is looked at, so when the magic line was
taken away the parser reused a large call below it with nothing
embedded. The Python parse now drops the fragments of a tree whose magic
was another. A node it reuses inside a new `%%html` body can keep what it
embedded before, under the body's own tree, where nothing draws it.

JupyterLab's Python support is one plugin that marks builtins. It walks
the whole of every embedded tree it meets, on each change and scroll,
which was most of a keystroke's time with a large HTML string.
`python-builtin.ts` replaces it and walks only the host's nodes in view.
Median time of an inserted character, `build:e2e` in Chromium, before and
after that change: in an `HTML("""…""")` cell 6.8 to 4.0 ms at 10 kB,
25 to 4.5 ms at 61 kB and 45 to 6.4 ms at 305 kB (the same text outside
`HTML`: 2.8 to 3.4 ms); in a 61 kB `%%html` cell 28 to 7 ms, and at
305 kB 27 to 30 ms, where `%%time` with the same text takes 24.

With the stand-ins, measured the same way, before and after them: an
f-string with 1,000 holes 6.7 and 9.5 ms, with 2,400 holes 10.7 and
13.0 ms; without holes the times are within a few milliseconds of those
above.

The HTML, CSS and JavaScript parsers were already in the startup chunks,
through Markdown. The rules are a chunk of their own (5 kB) that loads
with the host language, as SQL's did, so a Python notebook now loads
lang-sql too (37 kB), for `%%sql`.

HTML and CSS list no brackets to close, so in an editor with
`closeBrackets` the quote that ends the host's string would have been
typed twice; the host's brackets are a fallback. The cells have neither
`closeBrackets` nor a Toggle Comment key (JupyterLab drops `Mod-/` from
the keymap and leaves it to a command the app doesn't register), so what
they show is the colors and closing tags. The file editor (#1488) has
both.

Toggle Comment comments whole lines, so on the line that ends a template
or a string the closing quote would go inside the markers, and `-->` or
`*/` would land in the host's code, where a second Toggle Comment doesn't
find it. CodeMirror's commands take the comment tokens from the language
and have no way to bound the range, so `toggle-comment.ts` puts a command
before theirs on `Mod-/` in the file editor: it doesn't comment a line
that starts inside embedded text and holds the closing quote, and toggles
the other selected lines. A selection that takes in the line the string
starts on is commented whole, since the comment then holds all of the
string. SQL templates are included.

The agent's code and the reference pages use a registry of their own,
which now wraps the same languages, so they also highlight SQL templates.

Not covered: completion or a language server inside embedded text, and
t-strings, which `@lezer/python` doesn't parse. The Mac, iPad and iPhone
apps draw text files and the agent's code with tree-sitter
(`Highlighting.swift`), which knows no embedded text: text files get these
colors when the apps take the shared editor (#1502), the agent's code with
#1536.
