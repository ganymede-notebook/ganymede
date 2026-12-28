# ganymede-client

Ganymede's kernel protocols for Python: `import ganymede` in ipykernel.

```python
import ganymede

day = ganymede.params().get("day", "mon")  # a run's parameters
ganymede.result("weekday_drop", -0.19)  # a named result
ganymede.table(df, title="Crossings")  # a table that pages

h = await ganymede.host()  # the server, or None
if h is not None:
    entries = await h.notebooks.list()  # its other notebooks
    if h.has("runs.list"):
        page = await h.runs.list()  # records of past runs
        for record in page["runs"]:
            same = await h.runs.get({"id": record["id"]})  # one, by its id

device = await ganymede.device()  # the app that shows the notebook
if device.has("ui.confirm"):
    await device.ui.confirm("Go on?")
```

> [!NOTE]
> **Unreleased.** The apps' Python has the client only in a build of `main`
> (HEAD), and the latest release attaches no wheel and has no `host()`
> (so no `h.runs`) or `device()`. Until the next release, install it from
> a checkout.

The Ganymede apps' own Python comes with it. For another Python, install a
release's wheel by URL, or from a checkout with `pip install
./clients/python`. It is not on PyPI. [The Python
client](../../docs/python-client.md) has the rest.

To work on it:

```sh
cd clients/python
pip install -e . pytest ipython ipykernel numpy pandas polars pyarrow
pytest
```
