# JupyterLab and VS Code

Ganymede serves the same REST and websocket API as `jupyter_server`, so
existing frontends connect to it without changes. Start the server
first:

```sh
ganymede serve --root-dir ~/notebooks --port 8888
```

## VS Code

In the Jupyter extension, choose **Select Kernel**, then **Select Another
Kernel…** › **Existing Jupyter Server**, and paste the URL `ganymede serve`
printed, token included. VS Code lists the kernelspecs Ganymede found; pick
one. The Python extension isn't needed for this;
[Install](install.md#vs-code) gives the sources.

The extension's remote-server flow passes against Ganymede: listing
kernels and sessions, starting, interrupting, and restarting a kernel,
stdin, and running cells.

## JupyterLab

Ganymede serves JupyterLab's own static bundle, so no `jupyter lab`
process is needed, only its files. `ganymede lab install` downloads them
from PyPI's `jupyterlab` wheel (no Python involved) and checks its SHA-256;
`ganymede lab` then serves the newest installed version, with your home
directory as the root unless you pass `--root-dir`:

```sh
ganymede lab install                    # JupyterLab 4.7.0; --version picks another
ganymede lab                            # JupyterLab at /lab, opened in the browser
ganymede lab --no-browser --port 9000   # takes `serve`'s flags
ganymede serve --lab-version 4.7.0      # the same at /lab, without the browser
ganymede lab list                       # installed versions; --json too
ganymede lab remove 4.7.0               # fails while an install runs, as uninstall does
ganymede lab clean                      # leftovers of interrupted installs; skips a running one
ganymede lab uninstall                  # every version and extension
```

`ganymede lab` prints the URL of `/lab` and opens it (`open` on macOS,
`xdg-open` on Linux). If port 8888 is taken it tries the next, up to 50
more, as `jupyter lab` does. It fails, naming `ganymede lab install`, when
no JupyterLab is installed; `ganymede serve` then serves only the API.

The token in the URL becomes a login cookie, and the browser is
redirected to the same page without it; the cookie is what JupyterLab's
websockets authenticate with. Without the token, the page sends you to
`/login`, which asks for it. `/logout` ends the login.

Bundles live in `ganymede/lab/<version>/` under the local data directory:
`~/.local/share` (or `$XDG_DATA_HOME`) on Linux, `~/Library/Application
Support` on macOS, `%LOCALAPPDATA%` on Windows, or `$GANYMEDE_DATA_DIR/lab`
when that is set; `ganymede info` prints where. Each holds JupyterLab's
`static/`, `schemas/`, `themes/`, and its BSD-3-Clause `LICENSE`. The
download honours `HTTPS_PROXY` and the system's trusted certificates.

The bundle of a JupyterLab installed some other way works too, served at
`/lab` with the `/lab/api/*` endpoints it calls:

```sh
ganymede serve --static-dir <prefix>/share/jupyter/lab/static
```

Any other `--static-dir` is served at `/`, behind the API: a built
[ganymede-ui](app.md) works this way. Its HTML pages get an `_xsrf`
cookie, as JupyterLab's page does, so an app on the login cookie can send
it back as `X-XSRFToken` on requests that change state. Those pages are
sent with `Cache-Control: no-cache` unless `static_headers` sets one, so a
browser revalidates them on each load.

### Extensions

JupyterLab loads prebuilt extensions at runtime, and packages on PyPI ship
them inside their wheels. `ganymede lab extension` installs them the same
way, without Python:

```sh
ganymede lab extension install jupyterlab-execute-time   # latest; or NAME==VERSION, 'NAME>=1,<2', NAME~=1.2
ganymede lab extension list
ganymede lab extension disable jupyterlab-execute-time   # and `enable`
ganymede lab extension remove jupyterlab-execute-time
```

`disable` writes `labconfig/page_config.json` in the Jupyter config dir,
as `jupyter labextension disable` does, and the next page load picks it
up.

`ganymede lab install` also installs `jupyterlab_widgets` and [`anywidget`](https://github.com/manzt/anywidget),
so widgets (cdp-kernel's `ganymede.widget`, for one) work out of the box;
`--no-default-extensions` skips them.

Those two are pinned to versions and wheel hashes in Ganymede's source,
like JupyterLab, so a compromised release on PyPI doesn't reach a new
install. `--latest-extensions` installs the newest releases and the
extensions they depend on instead. CI's weekly run fails when PyPI has
newer releases than the pins.

Only the wheel's `share/jupyter/labextensions/` is unpacked, into
`ganymede/labextensions/` beside the bundles, which `serve` always
searches. Dependencies are followed only as far as the frontend needs:
through requirements of packages classified `Framework :: Jupyter`,
installing those classified `Framework :: Jupyter :: JupyterLab ::
Extensions`. So `anywidget` brings `jupyterlab_widgets` by way of
`ipywidgets`. Each package gets the newest release its PEP 440
specifiers allow (`==`, `!=`, `<`, `<=`, `>`, `>=`, `~=`, `==1.2.*`),
from the command line or from the `Requires-Dist` of the package that
needs it; an installed dependency is replaced only when it no longer
satisfies them. Pre-releases are picked only when a specifier names one
or nothing else matches, and yanked releases never are, even when pinned.
A wheel must be `py3-none-any`: a package that is installed gets the
newest allowed release that has one, which can be older than the newest
release, or a pre-release when only a pre-release has one (a `note:`
line says so). `--no-deps` installs only the named
packages. Server extensions, the Python half of some packages, don't run.

A package can't replace an extension another package installed unless
the command has `--force`, and the install fails on an extension whose
directory name is not an npm package name (`name` or `@scope/name`, not
starting with `.` or `_`).

### What a download trusts

An extension is JavaScript that JupyterLab runs on the server's origin,
so it can do anything you can from the browser: read and write files,
start kernels, and run code in them. Install only packages whose
publishers you trust. The same holds for JupyterLab itself.

Downloads are HTTPS only, from `pypi.org`'s JSON API and wheels on
`files.pythonhosted.org`. A redirect must land on one of those hosts too.
Each wheel's SHA-256 is checked against the value PyPI lists next to its
URL. That catches a corrupted or truncated download. It doesn't catch a
malicious release, which would come with a matching hash; only the
hashes of the default JupyterLab version and default extensions are
also pinned in the binary.
`ganymede` prints each wheel's URL and SHA-256 before installing it.

Downloads have timeouts and are capped at 256 MB. A wheel can unpack to
at most 100,000 entries, 256 MB per file and 1 GB in all.

To use a mirror of PyPI's JSON API, set `GANYMEDE_PYPI_URL` (for example
`https://mirror.example/pypi`). Wheels may then come from the mirror's
host as well. `GANYMEDE_PYPI_HOSTS` adds more allowed hosts, separated by
commas.

### Extension Manager

JupyterLab's Extension Manager panel lists the installed prebuilt
extensions and whether each is enabled, from `GET /lab/api/extensions`.
It is read-only, as JupyterLab's own `read-only` manager is: searching
finds nothing, and its install, uninstall, enable, and disable buttons
get an error that points at `ganymede lab extension`.

### Other extension directories

Extensions installed some other way are found in `labextensions` under the
Jupyter data directories or with `--labextensions-path`, which is searched
first.

### Export

**File > Save and Export Notebook As** offers nbconvert's `script`,
`markdown` and `html` formats, built in Rust from the notebook alone:

- **Executable Script**: the code cells, and raw cells with no MIME
  type, separated by blank lines. The file extension and MIME type come
  from the notebook's `metadata.language_info` (`file_extension`,
  `mimetype`), or `.txt` without them. Markdown cells are left out,
  since turning them into comments needs the language's syntax.
- **Markdown**: markdown cells as they are; code cells as fenced blocks
  tagged with `language_info.name`; text outputs and tracebacks as plain
  fenced blocks; HTML, LaTeX and Markdown outputs inline. Images and
  cell attachments go in `<name>_files/`, and the download is then a zip
  of the `.md` file and that folder, as nbconvert's.
- **HTML**: one self-contained page to read and share, in Ganymede's own
  design rather than nbconvert's templates; see
  [Publishing a notebook](mcp.md#publishing-a-notebook). The server root's
  path, the home directory and a token of 8 characters or more are
  replaced wherever they appear.

The exports are `GET /nbconvert/{format}/{path}`, with `?download=true`
for a download, and `/api/nbconvert` lists the formats. PDF, LaTeX, and
slides need nbconvert's Python templates and aren't offered.

The HTML page takes `ganymede nb publish`'s options as query
parameters, so a client such as the apps can publish without the CLI:
`code=folded|shown|hidden`, `byline=<text>` for the line under the
title, and `copy=true` for the redacted notebook copy and its Download
notebook button. Without them the page is the default one (code folded,
no byline, no copy). Values are case-insensitive and an empty one counts
as absent; any other `code` or `copy` value is a 400. Script and
Markdown exports ignore the options. The redactions (server root, home
directory, token) are the same with any options; the byline is the
client's own text, so it is escaped but not redacted. The page is served
with `sandbox allow-scripts allow-downloads`, so its Download notebook
button works opened from the server. The page names its code mode in
`<meta name="ganymede-code" content="...">`, so a client can tell a
server that ignored the options (0.10.0 and older) from one that took
them. For example,
`/nbconvert/html/report.ipynb?code=hidden&byline=13%20November%202026`.

## Terminals

JupyterLab's Terminal launcher works: Ganymede serves `/api/terminals` and
reports `terminalsAvailable` in the page config. The terminal runs your
login shell. Set `terminals_enabled = false` to turn terminals off; see
[Open a terminal](api.md#open-a-terminal).

## Language servers

With the [`jupyterlab-lsp`](https://github.com/jupyter-lsp/jupyterlab-lsp)
extension, JupyterLab gets diagnostics, go to definition, hover, rename,
and completion from language servers, in notebooks and in the file
editor. Ganymede serves the endpoints its Python server extension,
`jupyter-lsp`, provides (`/lsp/status` and `/lsp/ws/<name>`), and runs
the language servers you configure. It finds none on its own: each one is
a `[language_servers.<name>]` table in the
[config file](reference.md#config-file), in `jupyter-lsp`'s spec format.

```sh
ganymede lab extension install jupyterlab-lsp
npm install -g typescript-language-server typescript@5 pyright
```

```toml
[language_servers.typescript-language-server]
argv = ["typescript-language-server", "--stdio"]
languages = ["typescript", "javascript"]
mime_types = ["text/x.typescript", "application/typescript", "text/javascript"]
display_name = "TypeScript"

[language_servers.pyright]
argv = ["pyright-langserver", "--stdio"]
languages = ["python"]
mime_types = ["text/x-python", "text/x-ipython"]
```

| Key | Meaning |
| --- | --- |
| `argv` | The command. It must speak LSP on stdin and stdout. Required; empty turns the server off. |
| `languages`, `mime_types` | What the frontend matches a document against to pick a server. cdp-kernel's notebooks are `application/typescript` (since cdp-kernel 0.8.0). |
| `display_name` | Shown in JupyterLab. |
| `env` | Added to the server's environment. `$VAR` and `${VAR}` are replaced from Ganymede's environment. |
| `requires_documents_on_disk` | Default `true`: notebooks are written to `.virtual_documents/` under the root dir before the server sees them, for servers that read files themselves. Set `false` for servers that work from memory. The apps name their document at the notebook's own path instead: the servers' document is never written there (the app saves the notebook there). |

Other `jupyter-lsp` keys (`workspace_configuration`, `config_schema`,
`urls`, ...) are passed to the frontend as they are. A server starts when
the first editor connects to it and stops when the last one disconnects;
every editor shares the one process. Its stderr goes to Ganymede's.
When several editors have one document open (two tabs on a notebook),
the server gets the document once. Tabs that share edits, through
collaboration, send each edit once; tabs that don't send different
texts, and the server has the one changed last. Each editor gets the
answers to its own requests (hover, completion) and not another tab's,
and a question from the server (its configuration) is put to one editor.

The server is initialized once. The first editor's `initialize` reaches it,
one that connects before the answer waits, and each later editor is
answered with the server's first result, so two tabs opened together on a
server that isn't running yet both work. The relay sends `initialized`
itself and drops the editors' own, so no editor can hold up the others. An
error answer isn't kept, and the next waiting editor's `initialize` is
tried. What the
server answered was for the first editor's capabilities.

Diagnostics about an open document are about the text the server has, so
they go to the editors with that text, each with its own version number,
and to editors that haven't opened the document. An editor that joins with
that text, or catches up to it, gets the last ones at once, without the
server sending them again. A tab whose text differs from the one the server
has now gets no new marks until its next edit or request about the document.

A request about a document from a tab whose text the server doesn't
have (hover or completion in one of two tabs that don't share edits)
first gives the server that tab's text, so the answer's positions fit
the tab that asked. A request that follows up on an answer without
naming the document (resolving a completion item or code action) counts
as one about the document of the request that returned the item: the
relay marks each item's `data` with it on the way to the editor and
removes the mark on the way back. A call or type hierarchy request
counts as one about the document its item names. The server
then keeps that text: diagnostics follow it, to the editors that have it,
until another tab edits, and a request from the other tab still being
answered may come back against it.

> [!NOTE]
> **Unreleased.** Available only from a build of `main` (HEAD), not in
> the latest release, which passes each editor's change of workspace
> folders on as it is and has no `workspaceFolders` in `/lsp/status`.

Editors share the server's workspace folders too. It hears of a folder
(`workspace/didChangeWorkspaceFolders`) when the first editor adds it, and of
its removal when the last editor that added it removes it or disconnects, so
two tabs on one project don't add it twice or take it from each other. When
the server asks for `workspace/workspaceFolders`, Ganymede answers with every
folder held. Folders an editor names in `initialize` count as added by it,
and Ganymede tells the server that its client takes folders
(`capabilities.workspace.workspaceFolders`) whether or not the first editor
said so, as JupyterLab doesn't.

Around each change of the server's folders, Ganymede closes every document
the server has open and opens it again, with the same text and version:
pyright otherwise answers nothing about a document that was open across the
change. Editors see nothing of this but the server's diagnostics, cleared and
sent again.

> [!NOTE]
> **Unreleased.** Available only from a build of `main` (HEAD), not in
> the latest release, which watches no files for a server: pyright hears of a
> change another program makes only when it is restarted.

Ganymede watches files for a server that asks, so a `git checkout` or a save
by another program changes its answers without a restart. It tells the server
in `initialize` that its client watches
(`workspace.didChangeWatchedFiles.dynamicRegistration`, without relative
patterns), answers its `client/registerCapability` for
`workspace/didChangeWatchedFiles` itself, and sends it the changes that match
its patterns, collected until 100 ms pass without one, a second at most. A
file renamed onto, as many editors save, is told as created (as changed to a
pattern that takes only changes). A server that registers nothing
(`typescript-language-server`, which watches by itself) costs nothing.

What is watched is the editors' workspace folders, those below the root dir,
and the root dir itself unless it is a whole filesystem or drive. A `rootUri`
alone isn't watched, so a server no editor gave a folder, as JupyterLab's,
hears of nothing. A folder that isn't there yet, or is deleted and made
again, is looked for every two seconds, and the files then in it are told.

Symlinks aren't followed, and nothing is told from below a folder named
`.git`, `.hg`, `.svn`, `node_modules`, `.venv`, `venv`, `__pycache__`,
`.mypy_cache`, `.ruff_cache`, `.pytest_cache`, `.ipynb_checkpoints`,
`.virtual_documents`, `target`, `dist` or `build`, unless that is itself a
workspace folder. On Linux each directory takes an inotify watch, at most
5,000 a server
([Known gaps](known-gaps.md#frontends)). If events are lost,
when more happen at once than can be queued, the folders are walked and the
files changed meanwhile are told. macOS, Windows and Linux only.

`typescript-language-server` needs TypeScript 5: TypeScript 7 has no
`tsserver.js`. For TypeScript notebooks on cdp-kernel (0.8.0 and later,
which reports `application/typescript`), `jupyterlab-lsp` 5.3 attaches
when `typescript-language-server` is configured, alongside the kernel's
own completion and hover; `.ts` files in the file editor and Python
notebooks work too. There are no
language servers on iOS, where an app cannot start processes, or in
multi-root mode (`mounts`), where the virtual root `/` has no single
filesystem path for `.virtual_documents` or `rootUri`
([Known gaps](known-gaps.md#frontends)).

A client other than JupyterLab can use the same two endpoints.
`/lsp/status` also has `rootUri`, the root dir's `file://` URI, and
`virtualDocumentsUri`, that of `.virtual_documents/` under it, to build
document URIs from; a stock Jupyter server or an older Ganymede reports
neither, so handle their absence. `workspaceFolders: true` there says that
editors share the server's folders as above; without it, don't name any,
since one editor's removal would take the folder from all. A server's process
is shared, so Ganymede answers a client's `shutdown` itself and forwards neither it nor
`exit`; the process stops when the last client's socket closes. Both
endpoints are forwarded to a
[connected machine](embedding.md#connected-machines) below
`/machines/{id}/`, where the URIs are the machine's. Ganymede's own app
uses these servers to mark
[problems in notebook cells](https://ganymede-notebook.com/docs/ganymede-ui/apps-code#problems-from-language-servers)
for
[completion](https://ganymede-notebook.com/docs/ganymede-ui/apps-code#completion-from-language-servers)
and
[hover, signature help, go to definition and rename](https://ganymede-notebook.com/docs/ganymede-ui/apps-code#with-a-language-server)
there, and uses them in its editor of
[text files](https://ganymede-notebook.com/docs/ganymede-ui/apps-code#language-servers-in-text-files),
which also asks them to format.

> [!NOTE]
> **Unreleased.** Initializing a shared server once, sending diagnostics
> only to the editors whose text they are about, and the app's use of these
> servers are available only from a build of `main` (HEAD), not in the
> latest release. The latest release passes every editor's `initialize` on
> and sends diagnostics to every editor.

## What isn't there

JupyterLab server extensions are Python and are not implemented.
nbconvert's Python template exports (custom HTML templates, PDF, LaTeX,
slides) aren't offered; script, Markdown, and Ganymede's self-contained
HTML page are ([Export](#export)).

## Other clients

[Other Jupyter clients](clients.md) covers mobile, desktop, editor,
embeddable, and headless clients, and which of them should work.
