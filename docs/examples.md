# Examples

Notebooks to read before running anything: each page shows the code and
the outputs it saved.

## Agent journals

Two analyses Claude Code kept as notebooks with the
[ganymede-journal plugin](agent-journals.md), in TypeScript on
cdp-kernel. Each page starts with what the person asked; the notebook
keeps every step, the dead ends and the revised findings.

| Journal | The question |
| :--- | :--- |
| [Fremont Bridge](examples/journal-fremont.md) | Have bike commutes over Seattle's Fremont Bridge come back since 2019? |
| [Oklahoma earthquakes](examples/journal-oklahoma.md) | Did Oklahoma's earthquakes stop once wastewater injection was cut back? |

They were kept on 2026-11-09 and re-run on Ganymede 0.9.0 and
cdp-kernel 0.10.0 with freshly downloaded data. The notebooks, the
scripts that fetch their data, and `run.sh`, which re-runs them, are in
[examples/journals/](https://github.com/ganymede-notebook/ganymede/tree/main/examples/journals).

## The apps' example notebooks

The Mac, iPad and iPhone apps copy these notebooks into a folder of your
choice with **Open Example Notebooks**. They run on the TypeScript and
Python kernels bundled with the apps, with no external server.

> [!NOTE]
> **Unreleased.** Explore an API, Math, Parameters and Results, Your Own
> Data, From Question to Answer, Python, A Journal with an Agent,
> Writing Code in a Cell, and Run a Model, the SQL cells and controls in
> the others, the reworked Start Here and Charts and Diagrams, and the
> additions to Web APIs, Generative Art, UI Frameworks and Device are
> available only from a build of `main` (HEAD), not in the latest release.
> There, SQL with DuckDB is called DuckDB.

| Notebook | What it shows |
| :--- | :--- |
| [Start Here](examples/01-start-here.md) | Cells, state, and the kinds of output a cell can show |
| [Web APIs](examples/02-web-apis.md) | `fetch` from public APIs, tables, a map, progress that updates in place |
| [Charts and Diagrams](examples/03-charts-and-diagrams.md) | Bars, histograms, scatter plots, lines and maps with `ganymede.chart`; 3D, diagrams, d3 |
| [SQL with DuckDB](examples/04-duckdb.md) | SQL cells over CSV and Parquet by URL, results as tables and charts |
| [Generative Art](examples/05-generative-art.md) | Seeded randomness, canvas and SVG, 3D, animation, controls |
| [Widgets](examples/06-widgets.md) | Ready-made controls, and views of your own that talk to the kernel |
| [UI Frameworks](examples/07-ui-frameworks.md) | React, Preact and Lit components as output |
| [Device](examples/08-device.md) | The `device` API: clipboard, dialogs, files, camera, maps, reminders, widgets, secrets |
| [Document an API](examples/09-document-an-api.md) | A guide to a public API, with `probe`: calls, checks and a form |
| [Explore an API](examples/10-explore-an-api.md) | Finding out how an API behaves, then its data in SQL and a chart |
| [Math](examples/11-math.md) | TeX, symbolic math, 3D surfaces, and controls to try values |
| [Parameters and Results](examples/12-parameters-and-results.md) | A notebook that takes values in and gives named results |
| [Your Own Data](examples/13-your-own-data.md) | Reading a CSV beside the notebook, fixing it, charting it, Excel files |
| [From Question to Answer](examples/14-from-question-to-answer.md) | One question worked through: the data, a check, charts, a conclusion to share |
| [Python](examples/15-python.md) | The app's own Python: pandas, Matplotlib, controls, installing packages |
| [A Journal with an Agent](examples/16-a-journal-with-an-agent.md) | A question an agent worked through, with a revised answer and a person's request |
| [Writing Code in a Cell](examples/17-writing-code-in-a-cell.md) | What the editor does: type errors, completion, signatures, rename, HTML in code |
| [Run a Model](examples/18-run-a-model.md) | A small language model on your own device: search notes by meaning |

The pages are built from the notebooks in
[`apps/web/examples/`](https://github.com/ganymede-notebook/ganymede/tree/main/apps/web/examples),
as they were last saved. Widgets show as they were left, with no kernel
behind the page to answer them: the ready-made controls are locked at their
saved values, and other widgets run on the page alone. The Device notebook has no
outputs, since its calls need the app.
