Ganymede v0.26.0 records notebook runs and lets you read them back from the command line, the host API, Python and TypeScript. It also adds adjustable text sizes, runs kernels on password-protected servers, and keeps widgets through reloads.

## Run history

- Every run through `POST /api/notebooks/run` or `notebooks.run` is recorded with its parameters, results, status and times, and the answer includes a `run_id`; `"record": false` skips it. (#1368)
- `ganymede execute --record` records a run, and `ganymede runs [path]` lists past runs newest first, with filters, `--limit` and `--json`. (#1428)
- The host API reads records with `runs.list` and `runs.get` under the read grant. Python cells use `h.runs`, TypeScript cells `host.runs` from `await ganymede.host()`. (#1424, #1433, cdp-kernel)

## Appearance

- Settings > Appearance has an Agent Text size, 8 to 32 points, on Mac, iPad, iPhone and in the browser; reply text, headings, code, tables, cards and the prompt scale with it. (#1463)
- A Size under Markdown Font sets text cell text from 8 to 32 points; headings, tables, math and code scale with it, and the column widens up to the notebook's width. (#1471)
- Code in agent replies uses the chosen code font with its style and ligatures. (#1474)

## Python and device

- `await ganymede.device()` lets a Python cell use the clipboard, haptics, dialogs, sharing, file and photo picking, previews and sounds. (#1372)
- TypeScript cells can `await ganymede.device()` too: the same object as the `device` global, with a new `available` field, also in headless runs. (#1430)
- `await ganymede.host()` gives Python cells the host API, taking and returning the protocol's JSON. (#1363)
- `import ganymede` works offline in the apps' Python. (#1362)

## Server and command line

- Kernels can run on a Jupyter server that signs in by password: set `gateway_password` in the config, and Where Kernels Run lists such machines. (#1417)
- `ganymede lab` no longer shows the web app on a port `ganymede ui` used before, and `ganymede ui` joins only a server that shows the web app. (#1468)
- The Mac app restarts an out-of-date background server in place, keeping its kernels, and asks first when terminals or kernels would be lost. (#1360)

## Notebooks

- Widgets survive closing and reopening a notebook or reloading its page; without a kernel they show their last value or a Run cell button. (#1395)
- Tab starts the kernel when a code cell has not run yet, then completes; at the start of a line, Tab indents. (#1464)
- Text typed just after a notebook stops being read-only no longer disappears. (#1416)
- The new `probe` package explores and documents an HTTP API from a notebook; `import * as probe from "npm:@ganymede-notebook/probe"` works offline in the browser kernel. (#1365, #1399)

## Mac, iPad and iPhone

- On iPad and iPhone, an `.ipynb` opened from Files or Mail opens in Ganymede, and edits are written back to the original. (#1413)
- On iPhone, a hardware keyboard sends command-mode keys after a tap on a cell, and ⌘. works as Esc. (#1444)

## Before you update

- The cdp-kernel package is now `@ganymede-notebook/cdp-kernel`; uninstall `@tlockney/cdp-kernel` first, since both provide a `cdp-kernel` command. (#1418, cdp-kernel)
- The celld runtime is removed; `cdp-kernel install --runtime celld` now exits with a message naming workerd. (cdp-kernel)
