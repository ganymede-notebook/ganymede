# Python

The apps run Python too, with nothing to install: on a Mac, an iPad or an
iPhone, also with no connection. It is the real Python, built for the web by
[Pyodide](https://pyodide.org), and it comes with NumPy, pandas, Matplotlib and
ipywidgets.

A notebook has one kernel, which sets its language. This one asks for
the app's own Python, **Python (Pyodide)**; the kernel's name in the toolbar is also the menu to
change it.

```py
import sys
sys.version.split()[0]
```

That took a moment, because Python had to load. The cells after it are faster.

## A file, with pandas

Python starts in the notebook's folder, so a file beside the notebook opens by
its name. `runs.csv` is a made-up running log, the one **13 Your Own Data**
cleans up with SQL. Here is the same job in pandas.

```py
import pandas as pd

log = pd.read_csv("runs.csv", parse_dates=["date"])
log.head()
```

The distances are text, some of them in miles. The times are text too, as
`minutes:seconds` or `hours:minutes:seconds`. Some rows are there twice.

```py
runs = log.drop_duplicates().copy()

distance = runs["distance"].str.extract(r"([\d.]+) (km|mi)")
runs["km"] = (distance[0].astype(float) * distance[1].map({"km": 1, "mi": 1.609344})).round(1)

def minutes(clock):
    """Minutes in "32:14" or "1:10:06"; a missing time stays missing."""
    if pd.isna(clock):
        return None
    total = 0
    for part in clock.split(":"):
        total = total * 60 + int(part)
    return total / 60

runs["pace"] = (runs["time"].map(minutes) / runs["km"]).round(2)
runs["shoes"] = runs["shoes"].str.capitalize()
runs[["km", "pace"]].describe().round(2)
```

`groupby` answers the usual questions, such as the distance per month.

```py
runs.groupby([runs["date"].dt.strftime("%Y-%m").rename("month"), "shoes"])["km"].sum().unstack()
```

## Plots

Matplotlib draws under the cell. NumPy fits the line.

```py
import matplotlib.pyplot as plt
import numpy as np

timed = runs.dropna(subset=["pace"])
fig, ax = plt.subplots(figsize=(7, 3.5))
for shoes, group in timed.groupby("shoes"):
    days = (group["date"] - timed["date"].min()).dt.days
    slope, start = np.polyfit(days, group["pace"], 1)
    dots = ax.scatter(group["date"], group["pace"], s=18, label=shoes)
    ax.plot(group["date"], start + slope * days, color=dots.get_facecolor()[0])
ax.set_title("Pace, minutes per km")
ax.legend(title="Shoes")
ax.spines[["top", "right"]].set_visible(False)
plt.show()
```

## Tables that sort and page

A data frame shows its first and last rows. `ganymede.table` shows all of them
in a table you can sort and page through. The `ganymede` module comes with the
app.

```py
import ganymede
days = runs.assign(date=runs["date"].dt.date).set_index("date")
ganymede.table(days[["km", "pace", "shoes"]], title="Runs")
```

## Controls

Run this one and move the slider: `interact` calls the function again for each
value.

```py no-run
from ipywidgets import interact

@interact(longer_than=(0, 15, 1))
def show(longer_than=10):
    return runs.loc[runs["km"] > longer_than, ["date", "km", "pace"]]
```

## More packages

`%pip install` adds a package until the kernel restarts. Most packages written
only in Python work, and so do about 260 that Pyodide builds, many with compiled
code, such as SciPy and scikit-learn. This needs a connection.

```py no-run
%pip install scikit-learn
from sklearn.linear_model import LinearRegression

LinearRegression().fit(timed[["km"]], timed["pace"]).coef_
```

## The web, and the device

Python in the apps runs inside a web page, so it reads the web as a page does:
only from addresses that allow it. `urllib` doesn't work there. `pyfetch` does,
and needs no install.

```py no-run
from pyodide.http import pyfetch

response = await pyfetch("https://api.github.com/repos/pyodide/pyodide")
(await response.json())["description"]
```

`ganymede.device()` gives Python the app features that need no permission, such
as dialogs, the clipboard and sharing. **08 Device** shows those and more; the
rest, such as location, is for TypeScript.

```py no-run
device = await ganymede.device()
if device.available:
    await device.ui.alert("Hello from Python")
```

## When to use another Python

This Python has no threads, no other programs and no more memory than a web
page gets, which is less on a phone. For a large job, or a package with
compiled code that Pyodide doesn't build, use the Python on a computer: on a Mac
with `ipykernel` installed it is in the same kernel menu, and an iPad or iPhone
can connect to a computer that has it.
