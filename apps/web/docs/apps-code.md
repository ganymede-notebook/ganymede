# Writing code

Help the apps give while you write: type errors, signatures, definitions
and renames for TypeScript, the TypeScript the in-app kernel runs,
problems, completion, hover and the rest from language servers for other
languages and in text files, highlighting of HTML, CSS and SQL written
inside code, and the live Markdown preview.

## Type errors

> [!NOTE]
> Needs cdp-kernel 0.13.0 or later: an older kernel doesn't answer, and
> nothing is underlined.

Code cells of a TypeScript or JavaScript kernel underline type errors as
you type, in the Mac, iPad and iPhone apps and in the browser. Pause for
a moment after an edit and the kernel's language service checks the cell
against the cells that ran; hover a mark to see the message and its
TypeScript error number (`TS2322`). Each cell is checked with what the
cells that ran declared, so a name an earlier cell declares is not an
error, nor is importing a package no cell has run yet.

When a cell finishes, whoever ran it, the cells with marks are checked
again, so a name that a cell run later declares, `--out` of a `%%bash` or
`%%sql` cell included, loses its mark.

> [!NOTE]
> **Unreleased.** Cells are checked again after a run only in a build of
> `main` (HEAD). In the latest release a mark stays until you edit its
> cell.

cdp-kernel's kernels answer: Node, Deno and Bun, and the in-app kernel
and the kernel in the browser, with
[the TypeScript the app ships](#typescript-in-the-in-app-kernel). Other
kernels show nothing: other languages, and a cdp-kernel started with
`--no-language-service`. A kernel that can't tell yet (TypeScript is
still loading, or the check took too long) leaves the cell's marks as
they were, and the cell is asked again a few times over the next half
minute, so the marks show once TypeScript has loaded. Marks go when the
kernel restarts or changes, and when the cell becomes Markdown or raw.

**Show or Hide Type Errors** in the Command Palette turns this on or off.
It is on by default, and the app remembers the choice; other windows of
the app follow it. There is no View menu item
for it yet.

## Problems from language servers

Code cells of other languages, such as Python, underline problems from
the language servers the notebook's Ganymede server runs, with the same
marks as type errors, before the kernel starts too. Each server is a
`[language_servers.<name>]` table in the server's `ganymede.toml`
([language servers](https://ganymede-notebook.com/docs/frontends#language-servers)); none is found on its
own. On the Mac, Settings > Kernels
[adds common ones](apps-mac.md#kernels). For Python, by hand:

```sh
npm install -g pyright
```

```toml
[language_servers.pyright]
argv = ["pyright-langserver", "--stdio"]
languages = ["python"]
```

Every server whose `languages` or `mime_types` matches the notebook's
language is used, and their marks show together: add `ruff`
(`argv = ["ruff", "server"]`) for its lint rules. Hover a mark for the
message, the server's name and its code. The servers read the code cells
as one document, in order, so a name one cell defines is known in the
next, whether or not it has run. The servers take that document to be at
the notebook's own path, so an import of a module beside the notebook
resolves. The servers' document is never written there (the app saves the
notebook there). A notebook's project is found and its settings apply as [a
text file's do](#language-servers-in-text-files). IPython syntax (`%magic`,
`!command`, `%%cell` magics, `name?`), top-level `await` and a value on a
cell's last line aren't reported. A lint rule about a file's layout, such
as ruff's import sorting (`I001`), can still flag a place where two cells
meet.

**Show or Hide Type Errors** hides these marks too. The connections stay,
so [hover, signature help, go to definition and
rename](#with-a-language-server) keep working, and the marks come back
when you turn it on again. A server that stops takes its marks with it,
and the app connects again.

What isn't available:

- TypeScript and JavaScript cells use the kernel's language service only,
  for these and for what follows. [Text files](#language-servers-in-text-files)
  in those languages use the servers.
- The in-browser backend has no language servers, and neither does the
  server inside the iPad and iPhone app, which can't start processes. A
  notebook on a connected machine uses that machine's servers.
- Ganymede in multi-root mode (`mounts`) runs none.
- An older Ganymede, or a stock Jupyter server: nothing is shown.
- A cell indented as a whole, which IPython dedents before running it,
  gets the server's indentation errors.
- A server that reads a document from disk, not from what the app sends it,
  reads the notebook's JSON.

## Completion from language servers

Tab in a code cell of another language, such as Python, also lists what
the [language servers](#problems-from-language-servers) offer. Where a
server can complete and there is no kernel yet, Tab asks it and starts no
kernel. While a server is still connecting, Tab waits up to a second for
it, and then starts the kernel as it does without one. It also starts the
kernel inside IPython syntax (`%ti`, `!ls`), which no server reads; the
statement in `%time f(x)` does complete from a server.

With a kernel, one list holds the kernel's names, then what only the
servers have, then the words of the cell, each name once. The kernel's
item stays where both have a name, and shows the server's documentation
if it has none of its own. A server's snippet `sqrt()` has the name `sqrt`
here: beside the kernel's `sqrt` there is one row, and it inserts the
kernel's name. Every server is asked, and one that fails or
has not answered within 0.9 seconds is left out; a kernel that has not
answered within a second is left out too.

Neither side holds the other back for long: once the kernel or the servers
have answered with names, the servers have 150 ms more and the kernel, which
alone knows the names made while running, half a second. Then the list opens
without the late side. Its answer, when it comes, is dropped, because adding to
an open list would move the highlight back to the top; close the list and
press Tab to ask again.

A server's item shows its type, and replaces what the server says it
replaces. The documentation of the highlighted item shows beside the list,
as plain text; it does so only in notebooks where a server completes.
Choosing an item that needs an edit elsewhere, such as pyright's automatic
import, makes that edit too, as one change in each cell, so undo takes it
back cell by cell. pyright puts an import after the imports already there,
or else at the top of the notebook: above a `%magic` line, but in the next
cell when the first one is a `%%` magic it doesn't read. An item is not
offered when its edits would cross the end of a cell or change IPython
syntax. If the notebook changed elsewhere while the list was open, or the
edit turns out not to be possible or is in a locked cell, the name is
inserted alone and a notice
says the import was not added. If the cell you are in changed other than by
your typing, nothing is inserted, and the notice says why. A server that
sends the import only when asked about the highlighted item is given up to
0.3 seconds after you choose it. pyright offers automatic imports only for
modules it has already read, such as ones something in the notebook
imports.

The list opens on Tab only, and typing narrows it without asking again, so
a list a server calls incomplete stays as it was; close it and press Tab
to ask anew. A snippet item is inserted up to its first field, with the
brackets and quotes open there closed and the cursor between them: a
method offered as `push(value)` goes in as `push()`, and signature help
opens as when you type `(`. Only
[text files](#language-servers-in-text-files) fill in fields.

## Signatures, definitions and renames

> [!NOTE]
> Needs cdp-kernel 0.14.0 or later: an older kernel doesn't answer, and
> none of this does anything.

Code cells of a TypeScript or JavaScript kernel get three more things from
the kernel's language service, in the Mac, iPad and iPhone apps and in the
browser:

- **Signature help.** Typing `(` or `,` inside a call shows the call's
  signature above the cursor, with the argument you are on marked and its
  documentation. It follows the cursor, and closes on Esc, when the cursor
  leaves the call, or when the cell loses focus.
- **Go to definition.** ⌘-click (Ctrl-click off the Mac) on a name, or F12
  with the cursor in it (by default; you can rebind it in the Shortcuts
  sheet), jumps to where the notebook declares it and
  selects the name there. A name declared outside the notebook, in a
  package or in the runtime, does nothing. In a code cell whose kernel
  answers, ⌘-click (Ctrl-click elsewhere) goes to the definition instead
  of adding a cursor, CodeMirror's usual meaning of it; Alt-drag still
  makes a rectangular selection. Cells nothing answers for (a
  [language server](#with-a-language-server) answers for some), and the
  other mouse buttons, keep the usual clicks.
- **Rename symbol.** F2 (by default; you can rebind it in the Shortcuts
  sheet) with the cursor in a name asks for the new name;
  Enter renames it, Esc cancels. The declaration and its uses change in
  every cell they are in, as one change per cell, so ⌘Z in a cell takes
  back that cell's part. A rename the kernel refuses (a keyword, a package
  export or global such as `process`, a name no cell declares, a name that
  isn't a valid name) shows the reason in a notice and changes nothing. A
  name that a later cell declares again is a separate variable: rename it
  from that cell.

**Go to Definition** and **Rename Symbol…** are also in the Command
Palette (the second asks for the name there), and in the Mac's and iPad's
Cell menu. They act on the cursor of the active cell.

From the kernel, these work only against a cdp-kernel that answers, the
in-app kernel and the kernel in the browser included. For a TypeScript or
JavaScript kernel that doesn't, such as a cdp-kernel started with
`--no-language-service`, nothing shows and the keys do nothing. The
kernel's three need no setting: nothing is asked until you type a call,
press a key or click. Other languages ask
[a language server](#with-a-language-server). A kernel that can't tell yet (TypeScript is
still loading, or the kernel's own time budget for the request ran out)
shows no signature and moves nowhere; a rename then says the service
can't tell.

A signature you asked for while TypeScript was loading shows once it has
loaded, unless you moved the cursor or dismissed it; you can type on
meanwhile. The app waits about 30 seconds: if TypeScript takes longer, type
on once it has loaded. Tab is the same: when the kernel had no names, or answered too
late to be listed, the app asks once more when TypeScript has loaded and
opens the list, unless a list has shown, or you have edited, moved the
cursor or left the cell. After the 30 seconds, press Tab again.

> [!NOTE]
> **Unreleased.** The signature and the list that show once TypeScript has
> loaded are in a build of `main` (HEAD) only. In the latest release, type
> on, or press Tab again.

A kernel that doesn't answer at all within 10 seconds is
treated as not answering: the request is dropped, and a rename does
nothing, with no notice. If a cell changes
while the kernel is answering, the answer is dropped, so a rename never
lands on text it wasn't made for.

A rename is of the name the cursor was on when you asked, wherever the
cursor is by the time the new name is entered. If a cell changes in between,
a cell the rename would change is locked, or the notebook can no longer be
edited, nothing is renamed and a notice says so.

### With a language server

In code cells of other languages, such as Python, the
[language servers](#problems-from-language-servers) that mark problems
also answer these, before the kernel starts too. The keys, the clicks, the
menus and the built-in agent's definition lookup are the same as above.

- **Hover.** Rest the pointer on a name to see what the server says about
  it, such as its type and documentation. Markdown is sanitized as in a
  Markdown cell. Cells the kernel serves have no hover.
- **Signature help.** As above, with the server's signature.
- **Go to definition.** Goes to the cell that declares the name. A name
  declared in another file under the server's folder, such as a module
  beside the notebook, opens that file at the place. A message names a file
  outside the folder, in a hidden folder or in a notebook, with its folder,
  such as `math/__init__.pyi`. A name that IPython
  syntax declares (`%%capture out`) puts the cursor at the start of that
  line.
- **Rename symbol.** Renames in every cell, as one change per cell. If the
  rename would also change a file outside the notebook, create, move or
  delete a file, cross from one cell into the next, or change IPython
  syntax, nothing changes and a message says why. So too for a name defined
  in another file, such as one imported from a module or from the standard
  library: without a project pyright would rename it in the notebook only.
  The name an `as` gives an import is the notebook's own, and is renamed. A
  server's refusal is shown.

IPython syntax is not read, so it has no hover, and a name in it can't be
renamed; the statement in `%time f(x)` is read as Python. A rename also
changes nothing when the old name is a word in such syntax anywhere in the
notebook (`%timeit area(2)`, `!echo {area}`, `area?`, a `%%` line), since
it would be left behind; the notice shows the line. The body of a cell
magic in another language (`%%bash`, `%%html`) doesn't count, except
`{name}` and `$name` in `%%sx`, `%%system` and `%%!` cells, which IPython
fills in; a `%%debug` body, which runs in the notebook, does. With several
servers, the first one by name that has an answer is used. A server is
asked only for what it says it can do, so with `ruff` alone there is no
definition or rename. An answer about text that has changed since is not
used, and a server that doesn't answer within 10 seconds is treated as
not answering.

## Language servers in text files

A [text file](apps-mac.md#text-files) open in the page's editor gets help
from the language servers its Ganymede server runs, the same ones and the
same setup as [for notebooks](#problems-from-language-servers). Every server
whose `languages` or `mime_types` matches the file is used. The file's
language id goes by its name: `typescript` (`.ts`), `typescriptreact`
(`.tsx`), `javascript` (`.js`), `javascriptreact` (`.jsx`), `python`, `html`,
`css`, `scss`, `json`, `jsonc`, `yaml`, `toml`, `rust`, `shellscript`,
`markdown`, `cpp` (`.cpp`, `.cc`, `.hpp` and the like), `csharp` (`.cs`),
`fsharp` (`.fs`) and `objective-cpp` (`.mm`), or else the name of the editor's language, such as `go`. For
TypeScript, HTML and CSS:

```sh
npm install -g typescript-language-server typescript@5 vscode-langservers-extracted
```

```toml
[language_servers.typescript-language-server]
argv = ["typescript-language-server", "--stdio"]
languages = ["typescript", "typescriptreact", "javascript", "javascriptreact"]

[language_servers.vscode-html]
argv = ["vscode-html-language-server", "--stdio"]
languages = ["html"]

[language_servers.vscode-css]
argv = ["vscode-css-language-server", "--stdio"]
languages = ["css", "scss"]
```

- **The file's project** is named to the servers that take workspace folders,
  so pyright, for one, reads its settings and finds references in files that
  aren't open. It is the nearest folder, the file's own or one above it up to
  the server's folder, with a `pyproject.toml`, `pyrightconfig.json`,
  `setup.py` or `setup.cfg` (Python), a `tsconfig.json`, `jsconfig.json` or
  `package.json` (TypeScript and JavaScript), a `Cargo.toml` (Rust) or a
  `go.mod` (Go). The nearest wins, so in a repository of several packages the
  project is the package. `/` and a drive's root are never named, and a file of
  another language has no project. A notebook's is found the same way, by
  its kernel's language. A project file made while the file is open counts
  once it is opened again or renamed. A connected machine running an older
  Ganymede is told no project.
- **Problems** are underlined as you type, from every server. **Show or Hide
  Type Errors** hides them.
- **Completion** lists as you type a name or a character a server asks on,
  and on Tab after text; Enter or Tab takes the highlighted item, and Tab
  still indents when no list is open and nothing is before the cursor on the
  line. Typing a number asks nothing. While you type a name, the list opens
  only when something in it starts with what you've typed (Tab also finds
  names by letters further on), and Enter starts a new line where the
  highlighted item is already typed out and brings no import, or none that
  the server has sent yet (Tab brings that one too). A character
  asks only the servers that list it, and is named to them. Every server is
  asked otherwise, and one that hasn't answered within 3 seconds is left
  out. The documentation of the highlighted item shows beside the
  list. A snippet's fields are filled in one by one with Tab. An item's
  automatic import is made with it, in one step of undo. Where the server
  sends the import only when asked about the item, the name goes in at once
  and the import when the answer comes, as its own step of undo if you have
  typed or moved since. A notice says when it can't be made, or when
  asking the server for it fails. Two items of one
  name from different places are both listed.
- **Hover, signature help, go to definition and rename** work as
  [in cells](#with-a-language-server), with the same keys and clicks: where a
  server finds definitions, ⌘-click (Ctrl-click off the Mac) goes to one
  instead of adding a cursor, and Alt-drag still makes a rectangular
  selection. The first server by name that has an answer is used.
- **A definition in another file** under the server's folder opens that file
  at the place, asking about unsaved edits first. A message names a file
  outside the folder, and neither a notebook nor anything hidden (a `.venv`,
  say) is opened this way.
- **A rename that reaches other files** asks first: it lists the files, this
  one first, with the number of changes in each. **Rename** saves all of them
  at once, this file's other unsaved edits included; **Cancel** (or `Esc`)
  changes nothing. Undo in the editor covers only this file. Before asking,
  the language server is told to read the other files again, so one changed
  on disk since is renamed from its new text, and every one is read and
  checked. The whole rename is refused, naming the file, when a place to
  rename doesn't read the old name (the file changed again, or unsaved edits
  in another tab moved or altered it), when a file is read-only, outside the
  server's folder, hidden or a notebook, when the server would create, move
  or delete a file, when more than 200 other files would change, or when the
  server keeps naming further files. A Python rename is also refused when the
  name is defined in a file the rename would leave as it is (as with an
  imported name in a file with no project; the name an `as` gives an import is
  renamed), and when a notebook open in another tab or window uses the name. A
  notebook that isn't open isn't looked at, so its uses keep the old name.
  Unsaved edits elsewhere that leave the renamed places as they are don't stop
  it: that editor then says the file changed on disk, and keeps its edits
  until you choose. This file is saved first; if it can't be, no other file is
  written (if the server doesn't answer that save, the change stays in the
  editor, as the file may have been written). The others are written one at a
  time, stopping at the first that fails, and a message names the files
  changed and those not. Reloading or closing the page while they are written
  asks first. Line endings, a byte order mark and a missing final newline stay
  as they were. An open References list is closed. A rename within the file is
  made as before, unsaved and without asking. A rename waits for the search
  for the file's project first, as Find References does.
- **Find References**, `⇧F12` (Shift+F12) or in the Command Palette, lists
  where the name at the cursor is used, its declaration included, under the
  editor: by file, this one first, each place with its line. The first server
  by name that has an answer is used, and finding them in files that aren't
  open takes the file's project (above). Choosing a place goes there, in this
  file or another, which opens as a definition does. The list stays as files
  change, with the lines and places as they were when it was made, until
  `Esc`, its Close button or another search; a notebook hides it, and it
  follows a file or folder renamed or moved here. The arrow keys, `Home` and
  `End` move in it and `Enter` chooses; from the editor, `Esc` then `Tab`
  reaches its Close button, and `Tab` again the list. A new list takes the
  focus unless you have gone elsewhere meanwhile. A server still starting is
  waited for, as is the search for the file's project (two seconds at most).
  When a server didn't answer and no other found anything, the message says
  so rather than that there are no references. Places outside the server's folder, in
  hidden folders or in notebooks are counted, not listed. Lines are shown for
  this file and the first 50 others.
- **Format File**, in the Command Palette and on its
  [key](shortcuts.md), formats the selection, or else the whole file, with
  the file's indentation, as one step of undo, leaving the cursor with its
  text. Where nearly every line of a long file is rewritten, the cursor keeps
  its line and column instead. The first server by name that can does it.

The servers read what is in the editor, saved or not, and are told of saves,
renames and closing. A file that is read-only gets problems, hover, go to
definition and find references only. A connected machine's file uses that machine's servers.
Nothing connects, and nothing changes, for a file no server matches, on the
in-browser backend, in multi-root mode, or on an older Ganymede or a stock
Jupyter server.

The text editors of the Mac, iPad and iPhone apps use the language servers of
the file's own Ganymede server in the same way: on a Mac its own, and for a
connected machine's file that machine's. An iPad or iPhone can't run language
servers, so its own files get none. What differs
there:

- The keys are the default ones. A key you changed for notebooks or for the
  browser's editor isn't changed here.
- A definition in another file opens it in a tab, on iPhone in place of the
  file you are in, which is saved first.
- The list of references stays with the file it was asked in as another opens
  in its own tab, and goes when its file is moved or renamed. On iPhone the
  other file takes the screen, so the list goes too.
- A rename that reaches other files is asked about in the app's own sheet. The
  editor's page can write only the files you agreed to there, once each, until
  that rename ends. Closing the file while the others are written stops it
  there, without a message.
- What a server has to say shows in a bar above the text.

## TypeScript in the in-app kernel

The in-app kernel (iPad, iPhone, and the Mac's in-app kernel) and the
kernel in the browser get typed completion and tooltips (declared types,
not only runtime values), [type errors](#type-errors), and
[signature help, go to definition and rename](#signatures-definitions-and-renames)
from TypeScript 6, which the app ships for them: TypeScript's own
`typescript.js` and its ES library declarations, 9.7 MB (1.8 MB
compressed). It loads in a Worker of its own the first time a notebook
asks for typed help, which takes a second or so on a Mac (not yet
measured on an iPhone); until then completion offers runtime values.
It works offline, and a browser keeps it after the first load.

What it checks against: the ES libraries and what a cell in a Worker
reaches for (`console`, timers, `fetch`, `URL` and so on), and the kernel
object's own types. The DOM's types aren't loaded, since cells run in a Worker. For
imported packages (`npm:`, `jsr:`, bare CDN names and HTTP(S) URLs),
cdp-kernel's language Worker (since 0.17.0) fetches declaration files over HTTP
(from `esm.sh`'s `X-TypeScript-Types` header, direct TypeScript URLs, or
the package's `package.json` on the CDN) and caches them in IndexedDB
(`cdp-kernel-types-v1`) so previously fetched packages stay typed offline;
if a package has no types or fetching fails, it falls back silently to
`any`. TypeScript 6 is the last version that runs in a web page, so syntax
or library types newer than it are unknown here, while the Mac's Node
kernels may use a newer TypeScript.

## HTML, CSS and SQL inside code

Some of what a cell holds is another language, and is highlighted as
that language, in the cell editor, the expanded source view, code fences
in Markdown cells, the reference pages, the file editor and code in the
agent's replies. It needs no kernel and no language server.

> [!NOTE]
> **Unreleased.** In the Mac, iPad and iPhone apps, code in the agent's
> replies shows this only in a build of `main` (HEAD). The latest release
> leaves the text there a string.

- **TypeScript and JavaScript:** a template tagged `html` or `css`
  (`` html`…` ``, `` ganymede.html`…` ``), with `${…}` left as
  TypeScript. [SQL templates](apps-duckdb.md) are
  highlighted too, and one cell can hold all three.
- **Python:** a string passed first to a function named `HTML` or `html`
  (`display.HTML("…")`), or to a function named `css`. A method named
  `css`, such as `response.css("div.a")`, takes a selector and stays a
  string. Taken are raw, byte and triple-quoted strings, adjacent
  strings, and f-strings, whose `{…}` stay Python. A keyword argument
  (`HTML(data="…")`), a string joined with `+` or `.format`, and a
  string kept in a variable first are left as strings, and so are
  t-strings.
- **Python cell magics:** the body of a cell that starts with `%%html`,
  `%%javascript` (or `%%js`), `%%css` or `%%sql`.

Embedded HTML is highlighted as an HTML file is: `<style>` and `style`
attributes as CSS, `<script>` as JavaScript. The HTML and CSS around a
`${…}` or `{…}` read as if a name stood there, except where the hole is
alone on its line and could be a whole CSS declaration (a mixin). A tag
you type inside closes itself, and in a text file Toggle
Comment comments in the embedded language. It comments whole lines, so
it leaves alone a line that starts inside the embedded text and holds the
quote that closes the string: the comment would take the quote in. With
a selection, the other lines are toggled (except Python lines after the
string, where the selection starts inside it), and a selection that takes
in the line the string starts on is commented whole. A string with thousands of holes
or escapes stays a plain string. There is no completion for the embedded
language.

## Emmet abbreviations

Type an [Emmet](https://docs.emmet.io/abbreviations/syntax/) abbreviation
and press Tab: `ul>li.item*3` writes the list, `m10` writes `margin: 10px;`
and `df` writes `display: flex;`. The cursor lands in the first place to
type, Tab goes to the next, Shift+Tab goes back and Esc leaves those places.
One undo gives the abbreviation back. It needs no language server and no
kernel, in code cells and in text files, in the browser and in the apps. In
the expanded source view Tab moves the focus, and Emmet is not there.

Tab expands:

- in HTML: an `.html` file, a `%%html` cell, and HTML inside code
  ([above](#html-css-and-sql-inside-code))
- in CSS, where a declaration can start: a `.css` file, a `<style>` element,
  a `style` attribute, and CSS inside code
- in JSX (`.jsx` and `.tsx` files and cells), in the text between tags, with
  `className`, `htmlFor` and self-closed tags

In HTML and JSX, the text before the cursor must be a tag's name, an Emmet
snippet's, or have Emmet's operators: `.card`, `#main`, `ul>li` and
`item*3` expand, while `hello`, `e.g`, `example.com` and a word ending a
sentence don't. A word that is also a tag, such as `a` or `main`, does.
In HTML and CSS nothing expands where a template language's expression or
tag (two braces, or a brace and `%`) is open before the cursor on its line,
after any `${…}` there.
In CSS it must be one of Emmet's abbreviations for a property. Directly in
`@media`, `@supports`, `@container`, `@layer`, `@scope` or
`@starting-style`, or an at-rule Emmet's Tab doesn't know, rules are
written, so declarations expand only in a rule there. Everywhere else Tab
does what it did before: in code, comments, strings, inside a tag or `<script>`, in an unquoted `style` attribute, in a
CSS selector or value, in XML and SVG files, and after `<`. With a completion
list open, Tab expands nothing, and Tab and Shift+Tab leave the places of an
expansion to the list.

Where JSX could be written in code, as after `return (`, Tab leaves the text
alone, since `div.card` there may be an expression. Use **Expand
Abbreviation** for it. With text selected it does nothing but say so. In
JSX an abbreviation that would write `<!` (a comment or a doctype) is left
as it is.

The [Command Palette](shortcuts.md#command-palette) has **Expand
Abbreviation**, and **Wrap with Abbreviation…**, which puts the selection,
or else the cursor's line, inside what you type (`ul>li*` makes an item of
each line). Wrap takes HTML and JSX whose two ends are in the same element
and the same string, so it doesn't split an element or take code with it,
and otherwise says to select whole elements. Neither has a key until you
give it one. **Expand Emmet Abbreviations with Tab**, on unless you turn it off, is there too.
It covers text files; in the apps' own text editor, which has no palette,
the two commands are not available.

Inside a string the result is written for that string: the other quote for
attributes, braces doubled in an f-string, `${` and backticks escaped in a
template, one line in a string that can't hold two. An abbreviation with a
backslash escape other than a quote's or `$`'s is left as it is, and so is a
`style` attribute that needs quotes in a one-line raw Python string whose
own quote is the only one left.

## Live Markdown preview

A Markdown cell can render as you type, the way Obsidian's live preview
does, in the Mac, iPad and iPhone apps and in the browser. Headings
(including setext underlines), bold and italic, strikethrough, inline
code, links, autolinks and bare URLs, inline images, bullet and ordered
lists, task-list checkboxes, block quotes (with hanging indents for
wrapped list and quote lines), fenced code (with language syntax
highlighting), tables, MathJax math (`$…$` and `$$…$$`), safe inline HTML
and horizontal rules show as they will read, with the Markdown that makes
them hidden. The line, element or block the cursor or selection is in
shows its raw Markdown again, so you can edit it:

- bold, italic, strikethrough, inline code, links, autolinks, inline
  images, inline HTML and inline `$…$` math show raw while the cursor
  touches them;
- a heading, list item, task box, quote line or rule shows raw while the
  cursor is on its line;
- a fenced code block, table or display `$$…$$` math block shows raw
  while the cursor touches any line of it.

The text of the cell doesn't change, so undo, copy, selection and saving
work on the Markdown as written. Running the cell gives the full render,
as before. Inline images resolve `attachment:` images from the cell and
relative paths from the notebook, while blocking unsafe URL schemes such
as `javascript:` or SVG `data:` URIs. The prose follows the Markdown font
in Settings, code the code font, and it follows dark mode.

This is an experiment, off by default. **Show or Hide Live Markdown
Preview** in the Command Palette and **View › Show/Hide Live Markdown
Preview** in the Mac app turn it on or off for every Markdown cell; the
app remembers the choice, and other windows of the app follow it.
