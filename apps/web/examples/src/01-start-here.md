# Start Here

These notebooks show what a notebook in Ganymede can do. They are in
TypeScript, except **15 Python**. The app runs both kernels itself, so they
need no server, only a network connection for the ones that load packages or
data.

They were saved with their outputs, so you can read them before running
anything. Select a code cell and press **Shift-Enter** to run it, or use
**Run All**. Change anything: these are your copies.

New to notebooks? Read this one, then **13 Your Own Data** and **17 Writing Code in a
Cell**.

**Work with data**

- **13 Your Own Data**: reading a file of yours, fixing it, charting it, Excel.
- **04 SQL with DuckDB**: SQL cells over files and the notebook's own data, results as tables and charts.
- **14 From Question to Answer**: one question worked through: data, checks, charts, conclusion.
- **10 Explore an API**: finding out how an API behaves, then its data in SQL and a chart.
- **02 Web APIs**: `fetch` from public APIs, tables, a map, progress that updates in place.

**Draw and explain**

- **03 Charts and Diagrams**: bars, histograms, scatter plots, lines and maps with `ganymede.chart`; 3D, diagrams, d3.
- **11 Math**: TeX, symbolic math, 3D surfaces, and controls to try values.
- **05 Generative Art**: seeded randomness, canvas and SVG, 3D, animation, controls.

**Make it interactive**

- **06 Widgets**: ready-made controls, and views of your own that talk to the kernel.
- **07 UI Frameworks**: React, Preact and Lit components as output.

**Use the device and the app**

- **17 Writing Code in a Cell**: what the editor does: mistakes, completion, rename.
- **08 Device**: the `device` API: clipboard, dialogs, files, camera, maps, reminders, widgets, secrets.
- **15 Python**: Python in the app, with pandas and Matplotlib.
- **18 Run a Model**: a small model on your own device: search notes by meaning.

**Write it down, pass it on**

- **16 A Journal with an Agent**: a question an agent worked through, in the journal view.
- **09 Document an API**: a guide to a public API: calls, checks and a form.
- **12 Parameters and Results**: a notebook that takes values in and gives named results.

## Cells keep their state

A cell's top-level declarations stay defined for the cells after it. The
last expression is the cell's result.

```ts
const moons = [
  { name: "Io", radiusKm: 1821.6, orbitDays: 1.769 },
  { name: "Europa", radiusKm: 1560.8, orbitDays: 3.551 },
  { name: "Ganymede", radiusKm: 2634.1, orbitDays: 7.155 },
  { name: "Callisto", radiusKm: 2410.3, orbitDays: 16.689 },
];
moons.map(m => m.name);
```

TypeScript types are stripped before a cell runs, so annotate as much or as
little as you like. `await` works at the top level.

```ts
type Moon = (typeof moons)[number];
const largest = (list: Moon[]): Moon => list.reduce((a, b) => (b.radiusKm > a.radiusKm ? b : a));
await new Promise(resolve => setTimeout(resolve, 200));
console.log(`The largest moon is ${largest(moons).name}.`);
```

## Controls

A control in the output runs code in the kernel when you move it.
`interact` shows the controls, then what the function returns, and calls it
again on each change. Run the cell, then drag the slider.

```ts
function moonPhase(lit: number) {
  const bulge = (60 * Math.abs(1 - 2 * lit)).toFixed(1);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="140" height="140" viewBox="-70 -70 140 140">
    <circle r="60" fill="#3a4256"/>
    <path d="M0,-60 A60,60 0 0 1 0,60 A${bulge},60 0 0 ${lit > 0.5 ? 1 : 0} 0,-60" fill="#f0e6c8"/>
  </svg>`;
}
const lit = ganymede.controls.slider({ label: "Lit", min: 0, max: 1, step: 0.01, value: 0.7 });
const phase = await ganymede.controls.interact(({ lit }) => ganymede.svg`${moonPhase(lit)}`, { lit });
```

**06 Widgets** has the other controls.

## Rich output

The kernel's `ganymede` object turns values into rich output. `ganymede.table`
shows rows as a table: click a column's name to sort by it.

```ts
ganymede.table(moons, { title: "Galilean moons" });
```

`ganymede.md` shows Markdown, math included.

```ts
ganymede.md`Kepler's third law: the square of the period grows with the cube of the orbit, $T^2 \\propto a^3$.
Callisto's period is ${(moons[3].orbitDays / moons[0].orbitDays).toFixed(1)} times Io's.`;
```

`ganymede.tex` shows math written in TeX. Write backslashes as TeX does.

```ts
ganymede.tex`T = 2\pi \sqrt{\frac{a^3}{G M}}`;
```

`ganymede.svg` draws with no library at all.

```ts
const scale = 70 / largest(moons).radiusKm;
const circles = moons.map((m, i) => {
  const x = 60 + i * 150;
  const r = m.radiusKm * scale;
  return `<circle cx="${x}" cy="85" r="${r.toFixed(1)}" fill="hsl(${30 + i * 50} 55% 55%)"/>
    <text x="${x}" y="178" text-anchor="middle" font-size="14" fill="currentColor">${m.name}</text>`;
});
ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="580" height="190" font-family="system-ui" style="color: #888">${circles.join("")}</svg>`;
```

`ganymede.html` shows HTML. Scripts in it run in a sandboxed frame once the
notebook is trusted.

```ts
ganymede.html`<details open>
  <summary><b>Galilean moons</b></summary>
  <p>Discovered by Galileo Galilei in January 1610.</p>
  <ul>${moons.map(m => `<li>${m.name}</li>`).join("")}</ul>
</details>`;
```

## Output that updates

`ganymede.display` shows output while the cell is still running. Give it a
`display_id`, and a later display with `update: true` replaces it.

```ts
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const bar = (pct: number) => ganymede.html`<progress value="${pct}" max="100"></progress> ${pct}%`;
await ganymede.display(bar(0), { display_id: "progress" });
for (let pct = 10; pct <= 100; pct += 10) {
  await sleep(150);
  await ganymede.display(bar(pct), { display_id: "progress", update: true });
}
```

## Errors

An exception stops the cell and shows where it was thrown.

```ts error
JSON.parse("{ not json");
```

## Packages

`import` loads packages from npm through the esm.sh CDN on first use; pin
a version with `npm:name@version`. A cell has no page around it, so a library
that needs one (`document`, `window`) doesn't run in a cell. Put it in a script in
`ganymede.html` instead, as **07 UI Frameworks** does.

```ts
import { formatDistanceToNow } from "npm:date-fns@4";
const discovered = new Date("1610-01-07");
`Ganymede was discovered ${formatDistanceToNow(discovered)} ago.`;
```

## Choose how a value shows

A plain object shows as text. To pick the output type yourself, display a
MIME bundle with `raw: true`; JSON shows as a tree you can fold.

```ts
await ganymede.display({ "application/json": { moons }, "text/plain": JSON.stringify(moons) }, { raw: true });
```

Your own classes can choose how they show. Give one a method named
`[ganymede.$display]` that returns a MIME bundle.

```ts
class Phase {
  lit: number;
  constructor(lit: number) {
    this.lit = lit;
  }
  [ganymede.$display]() {
    return {
      "image/svg+xml": moonPhase(this.lit),
      "text/plain": `A moon, ${Math.round(this.lit * 100)}% lit`,
    };
  }
}
new Phase(0.25);
```

## Where to go next

Open **13 Your Own Data** in the sidebar, or any other from the list above. The
[cdp-kernel docs](https://github.com/ganymede-notebook/cdp-kernel/blob/main/docs/ganymede-api.md)
describe everything `ganymede` offers. Older notebooks call it `jupyter`,
and a kernel before cdp-kernel 0.21.0 knows only that name.
