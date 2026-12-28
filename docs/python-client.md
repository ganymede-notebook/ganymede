<!-- notebook: notebooks/python-client.ipynb -->
# The Python client

`ganymede` is a small Python package for Ganymede's
[kernel protocols](kernel-protocols.md). It reads a run's parameters,
publishes named results, shows tables that page through the kernel,
asks the server for other notebooks, and asks the app for the device's
features.
It runs in ipykernel 7, on Python 3.10 or later, and its one dependency is
`comm`. The Ganymede apps' Python kernel
([Pyodide](https://ganymede-notebook.com/docs/ganymede-ui/python)) comes with
it.

## Install

> [!NOTE]
> **Unreleased.** The apps' Python has the client only in a build of `main`
> (HEAD), and the latest release attaches no wheel. Until the next release,
> install it from a checkout.

The Ganymede apps' own Python needs no install: `import ganymede` works
there, offline, at the app's version.

For another Python, it is not on PyPI, on purpose. Don't `pip install
ganymede-client` by name. Each release attaches its wheel, with a
`.sha256` beside it. Install it into the kernel's Python by URL, with the
release's version in place of both `X.Y.Z`:

```sh
~/.local/share/venvs/python3/bin/pip install https://github.com/ganymede-notebook/ganymede/releases/download/vX.Y.Z/ganymede_client-X.Y.Z-py3-none-any.whl
```

Or install it from a checkout:

```sh
git clone https://github.com/ganymede-notebook/ganymede
~/.local/share/venvs/python3/bin/pip install ./ganymede/clients/python
```

With uv, use `uv pip install --python ~/.local/share/venvs/python3
./ganymede/clients/python`. [Other kernels](kernels.md#python-ipykernel)
sets up that environment. pip also takes a URL:

```sh
pip install "ganymede-client @ git+https://github.com/ganymede-notebook/ganymede#subdirectory=clients/python"
```

`pip wheel --no-deps ./clients/python` builds a wheel, and pip installs a
wheel from a path or a URL.

## Parameters

`ganymede.params()` returns the run's parameters as a new dict. A run
with no parameters, or a notebook you opened yourself, gives `{}`. A
`GANYMEDE_PARAMS` that isn't a JSON object raises `ValueError`.

```python cell
import ganymede

params = ganymede.params()
counter = params.get("counter", "Fremont")
days = params.get("days", 30)
print(counter, days)
```

With no parameters it prints `Fremont 30`.
`ganymede execute report.ipynb -p counter="2nd Ave" -p days=7` prints:

```text
2nd Ave 7
```

## Named results

```python cell
ganymede.result("weekday_drop", -0.19)
```

The cell shows `weekday_drop = -0.19`, and `ganymede execute --results`
reports it:

```json
{"path":"report.ipynb","status":"ok","results":{"weekday_drop":-0.19}}
```

The value becomes JSON. numpy and pandas scalars work, and so do
`datetime`, `date` and `time` (as ISO 8601), `Decimal`, and sets and
tuples (as lists). A `timedelta`, from Python, numpy or pandas, is an
ISO 8601 duration as in a table, such as `P1DT2H`, to the microsecond.
numpy's and pandas' `NaT` are null. `NaN` and infinity raise `ValueError`, since JSON has
neither, and so does a string holding a lone surrogate. A type with no
JSON form raises `TypeError`. In a plain script, with no IPython shell,
`result` prints its line instead.

## Tables

```python cell
import pandas as pd

df = pd.DataFrame({
    "day": pd.date_range("2026-01-01", periods=100, freq="D").date,
    "count": range(400, 500),
})
ganymede.table(df, title="Crossings", limit=50)
```

The Ganymede apps draw a sortable table. JupyterLab and VS Code show an
HTML table of the first and last rows. Agents and consoles read this:

```text
Table "Crossings" (100 rows, 2 columns; 50 shown)
Columns (ranges over the first 50 of 100 rows):
  day    date     2026-01-01 to 2026-02-19
  count  integer  400 to 449
Rows:
  0  | 2026-01-01 | 400
  1  | 2026-01-02 | 401
  2  | 2026-01-03 | 402
  …
  98 | 2026-04-09 | 498
  99 | 2026-04-10 | 499
```

A table shows as a cell's last expression, or with `display()`.
`ganymede.table` takes:

| Data | Notes |
| --- | --- |
| A list of dicts | The columns are the keys of the first 1,000 rows. |
| A list of lists or tuples | Name the columns with `columns=`. |
| A dict of columns | Every column has the same length. |
| A pandas `DataFrame` | An index other than 0, 1, 2, ... becomes the first columns. Column labels become text. |
| A polars `DataFrame` | |
| A pyarrow `Table` | |

`columns=` picks and orders columns. A name the data doesn't have raises
`ValueError`, except in a list of dicts, which shows nulls for it. `limit=` sets how many rows the
output holds: 1,000 by default, at most 10,000. The output also stops at
1,000,000 bytes of JSON, and a cell of the HTML table at 1,000
characters. `title=` adds a caption.

Values are encoded as [the protocol says](kernel-protocols.md#table-output).
In detail:

- pandas uses `NaN` for a missing value, so in a pandas column `NaN`,
  `NaT` and `NA` are all null. In a list, polars or pyarrow, `NaN` is
  the string `"NaN"`.
- A datetime is written in UTC. One with no time zone is taken as UTC.
- A duration is ISO 8601, such as `P1DT2H`.
- A categorical column holds its values.
- Bytes show as their length, and a value of another type as its text.
  An integer too long for Python to write (over 4,300 digits by default)
  shows as its size in bits.

## Paging

A table with more rows than its output holds is kept in the kernel. The
apps ask for the rest a page at a time, sorted by a column if you click
one, over the `ganymede.table.v1` comm
([Table paging](kernel-protocols.md#table-paging)).

- The kernel keeps the last 16 cut tables it showed. A restart drops
  them. Run the cell again to page.
- A table is the live value. Change a DataFrame in a later cell and its
  pages show the change.
- Sorting covers up to 1,000,000 rows. A page from the first row sorts
  again, so it has the data as it is now.
- Updating a display keeps the table's id, unless another output was
  given that id too: then the new table gets its own.
- Looking at a table in the debugger's variables doesn't keep it. Stopped
  at a breakpoint, you see its HTML and text.

## The host API

> [!NOTE]
> **Unreleased.** Available only from a build of `main` (HEAD), not in
> the latest release.

`await ganymede.host()` is the Ganymede server that runs the kernel, or
`None` when none answers. Through it a cell lists, reads, searches and
runs notebooks, reads the records of past runs, and edits its own cells,
as far as the notebook's grant reaches. [A host API for
kernels](host-api.md) lists the methods, their parameters and the grants.
The names are those of cdp-kernel's `ganymede.host()`, except that
cdp-kernel 0.21.0 and earlier have no `runs`. Parameters and results are
the protocol's JSON, as dicts and lists.

```python
import ganymede

h = await ganymede.host()
if h is None:
    raise RuntimeError("no Ganymede server answered")
print(h.notebook)
for entry in await h.notebooks.list({"dir": "journal"}):
    print(entry["path"], entry.get("title"))
found = await h.notebooks.search({"query": "weekday drop", "dir": "journal"})
print(found["hits"][0]["path"], found["hits"][0]["excerpt"])
print(await h.notebooks.results({"path": "journal/fremont.ipynb"}))
try:
    await h.notebooks.run({"path": "journal/fremont.ipynb"})
except ganymede.HostError as e:
    print(e.code, e)
```

In `index.ipynb`, beside a `journal` folder, `ganymede execute` prints:

```text
index.ipynb
journal/fremont.ipynb Fremont Bridge
journal/fremont.ipynb The weekday drop was larger after the closure.
{'weekday_drop': -0.19}
denied journal/fremont.ipynb is outside this notebook's run grant (`[host] run`, or `ganymede grant NOTEBOOK run=PATH`)
```

`h.has("notebooks.run")` says whether a call is granted. `h.self.add`,
`h.self.edit` and `h.self.delete` edit this notebook:

```python
added = await h.self.add({"cell_type": "markdown", "source": "## Index"})
```

`h.runs.list` and `h.runs.get` read the records of
[past runs](host-api.md#runs-list-and-runs-get) of the notebooks this
notebook may read. A page is newest first; pass its `next` back as
`cursor` for the older records:

```python
if h.has("runs.list"):
    query = {"path": "journal/fremont.ipynb", "status": "ok"}
    while True:
        page = await h.runs.list(query)
        for record in page["runs"]:
            print(record["started_at"], record["results"])
        if page["next"] is None:
            break
        query["cursor"] = page["next"]
```

After three runs of `journal/fremont.ipynb` with other parameters, it
prints:

```text
2026-12-28T17:14:48.052000Z {'weekday_drop': -0.24}
2026-12-28T17:14:46.621000Z {'weekday_drop': -0.21}
2026-12-28T17:14:45.176000Z {'weekday_drop': -0.19}
```

`h.runs.get({"id": run_id})` answers one record, such as that of the
`run_id` that `h.notebooks.run` answers with. A server without past runs,
or with its run record off, leaves both methods out of `h.methods`, and a
call raises `HostError` with code `unavailable`. So does a call while the
run record can't be used.

- A failed call raises `ganymede.HostError`. Its `code` is `unavailable`,
  `denied`, `cancelled`, `timeout`, `failed` or `disconnected`.
- Interrupting the cell, or cancelling the task that awaits a call,
  cancels the call on the server. It raises `asyncio.CancelledError`, as
  any cancelled task does.
- Every call takes `timeout=`, in seconds, and raises `HostError` with
  code `timeout`. There is none by default.
- `ganymede.host(timeout=1.0)` waits that long for a server. Once a wait
  goes unanswered, later calls return `None` at once.
- After `disconnected`, call `ganymede.host()` again.
- It needs kernel subshells. In ipykernel 6, `ganymede.host()` raises
  `HostError` with code `unavailable` at once.

A kernel has one host comm, so don't open one yourself as well.

## The device API

> [!NOTE]
> **Unreleased.** Available only from a build of `main` (HEAD), not in
> the latest release.

`await ganymede.device()` is the device that shows the notebook: its
clipboard, dialogs, pickers, sounds and so on, through the Ganymede app.
In a browser, the notebook page answers with web APIs.
[The device API](https://ganymede-notebook.com/docs/ganymede-ui/device)
says what the app and a browser do for each method, and what they ask the
person. It works from a server's ipykernel and from the apps' own Python,
the same way: the cell announces itself, and the page that ran it answers.

```python
import ganymede

device = await ganymede.device()
if device.has("clipboard.readText"):
    text = await device.clipboard.read_text()
    if text and await device.ui.confirm(f"Keep {len(text.split())} words?"):
        ganymede.result("note", text)
```

`device()` always returns a `Device`. With no app answering within
`timeout` seconds (5 to begin with), `device.available` is False, `has()`
is False and every call fails. The wait is shared: a later call that has
to reconnect waits as long. It changes only when you give `timeout`.
Given to `device()`, `timeout` also bounds that whole call, ping included.

A reloaded page leaves the kernel's link open with nobody at the other end,
so the link is pinged before it is used, when no call is in flight: by every
`device()`, and by a call when the app has been quiet for a second. With no
answer within a second (or half of what is left of your `timeout`, if that
is less), the kernel announces again and keeps the old link, unused. A new link replaces it. If none opens and the old one has said
something meanwhile, as a page that is only slow does, it is still the link;
otherwise it is dropped, and the call fails.

With no page showing the notebook, as in `ganymede execute`, no app answers:

```python
device = await ganymede.device()
print(device.platform, device.available, device.has("clipboard.readText"))
try:
    await device.clipboard.read_text()
except ganymede.DeviceError as e:
    print(e.code, "-", e)
```

```text
none False False
unavailable - clipboard.readText isn't available on none
```

`device.platform`, `app_version`, `model`, `os_version` and
`capabilities` are what the app said. `await device.info()` adds the
current screen, battery, dark mode and locale, under the protocol's names
(`darkMode`). `has()` takes a method's name on the wire, such as
`"openURL"`.

| Call | Returns |
| --- | --- |
| `device.clipboard.read_text()`, `write_text(text)` | `str` or None |
| `device.clipboard.read_image()`, `write_image(data)` | PNG `bytes` or None |
| `device.haptics.impact(style="medium")`, `notification(type)`, `selection()` | |
| `device.open_url(url, in_app=False)` | |
| `device.ui.alert(message, title=)`, `confirm(message, title=, destructive=, ok_label=)` | `confirm`: `bool` |
| `device.ui.prompt(message, title=, placeholder=, default_value=, secure=)` | `str` or None |
| `device.ui.action_sheet(title, options, message=, cancel=, destructive=)` | the option's index or None |
| `device.ui.pick_date(mode="datetime", title=, value=, min=, max=)` | by `mode`, or None |
| `device.share(text=, url=, files=)` | True when sent |
| `device.preview(files)` | |
| `device.files.pick(types=, multiple=False)`, `export(data, name=)` | files; True when saved |
| `device.photos.pick(limit=1)` | files |
| `device.sound.play(data, volume=)` | |

- Options are keyword-only, and each call also takes `timeout=`, in
  seconds. `device.call(method, params)` calls a method by its wire name.
- Data is `bytes`, `bytearray` or `memoryview` going out and `bytes`
  coming back, at most 16 MiB a call. A file is a dict
  `{"name", "type", "data"}`; `share` and `preview` take `name` and
  `data`.
- `pick_date` takes and returns a `datetime`, `date` or `time`, by
  `mode`. A datetime with no time zone is the kernel's local time, and a
  picked datetime comes back in the kernel's time zone. A picked date or
  time is the one on the device, wherever the kernel is. An older app
  doesn't say where it is, so its answer is read in the kernel's zone.
- `value`, `min` and `max` go to the device as instants, and `min` and
  `max` are compared as instants. A `date` or `time` you give means that
  day or time in the kernel's zone, so a device far from it can show
  another day or hour. A `date` as `max` includes that day.
- Because the bounds are instants made in the kernel's zone, a device in
  another zone can give a result outside them: by a day, or by hours in
  `time` mode.
- A dismissed dialog or picker is its dismissed answer (None, False or
  `[]`), not an error.
- A failed call raises `ganymede.DeviceError`. Its `code` is
  `unavailable`, `denied`, `cancelled`, `timeout`, `failed` or
  `disconnected`. After `disconnected`, the next call reconnects. If a
  call that found no link gets no answer, calls that find none fail at
  once for 10 s; `ganymede.device()` tries again at once.
- Interrupting the cell, or cancelling the task that awaits a call,
  cancels the call in the app.
- It needs kernel subshells. In ipykernel 6, `ganymede.device()` raises
  `DeviceError` with code `unavailable` at once.

The app decides what a cell may do, asks the person, and can mute a
server. The client only sends.

## What isn't there

Only the methods that need no permission are offered, on a server and in
the apps' own Python alike. Streams (such as `location.watch`), handles
(such as `sound.player`), the permission calls and the other on-device
namespaces (location, notifications, contacts, camera, calendar,
Bluetooth and the rest) are not in the client.
[Known gaps](known-gaps.md#kernels) lists this.
