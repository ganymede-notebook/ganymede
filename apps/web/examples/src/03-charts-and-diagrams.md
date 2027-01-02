# Charts and Diagrams

A chart takes a few lines: give `ganymede.chart` your rows and say which
column goes where. Most of this notebook does that with
[Vega-Lite](https://vega.github.io/vega-lite/). Other libraries follow for
what it doesn't do, and drawing by hand comes last.

| To show | Use | Section |
| :--- | :--- | :--- |
| Which is larger | Bars | Compare |
| How values spread | A histogram or box plot | Spread, Observable Plot |
| Whether two numbers go together | A scatter plot | Relationship |
| The same thing for each group | Small multiples | One chart per group |
| Change over time | Lines, stacked bars, a heatmap | Change over time |
| Where | A map | A map |
| How things connect | A diagram | Diagrams |

## Some data

Measurements of 344 penguins from three islands in Antarctica, from the
[vega-datasets](https://github.com/vega/vega-datasets) collection. The names
of its columns are long, so this gives them short ones.

```ts
const raw = await (await fetch("https://cdn.jsdelivr.net/npm/vega-datasets@2.11.0/data/penguins.json")).json();
const penguins = raw.map((p: any) => ({
  species: p["Species"],
  island: p["Island"],
  flipper: p["Flipper Length (mm)"],
  mass: p["Body Mass (g)"],
}));
ganymede.table(penguins, { title: "Penguins" });
```

## Compare

A Vega-Lite chart has data, a mark, and an encoding: which column sets the
position, the size or the color. Here, one bar per species, as long as the
number of penguins.

```ts
ganymede.chart({
  data: { values: penguins },
  mark: "bar",
  encoding: {
    y: { field: "species" },
    x: { aggregate: "count" },
  },
});
```

That is all a chart needs. The rest is polish: a title, the longest bar first,
and each bar's value beside it, which is a second layer of text. This one shows
the average mass.

```ts
ganymede.chart({
  title: "Average body mass",
  width: 420,
  data: { values: penguins },
  encoding: {
    y: { field: "species", sort: "-x", title: null },
    x: { aggregate: "mean", field: "mass", title: "Grams", scale: { domain: [0, 6000] } },
  },
  layer: [
    { mark: "bar" },
    { mark: { type: "text", align: "left", dx: 4, color: "currentColor" }, encoding: { text: { aggregate: "mean", field: "mass", format: ",.0f" } } },
  ],
});
```

## Spread

An average hides how values vary. A histogram groups a number into ranges and
counts each one.

```ts
ganymede.chart({
  title: "Flipper length",
  width: 420,
  data: { values: penguins },
  mark: "bar",
  encoding: {
    x: { field: "flipper", bin: { maxbins: 24 }, title: "Millimeters" },
    y: { aggregate: "count", title: "Penguins" },
    color: { field: "species", title: "Species" },
  },
});
```

## Relationship

A scatter plot puts one number against another. Penguins with longer flippers
are heavier, and the Gentoos stand apart. The axes don't start at zero, so
the points fill the chart.

```ts
ganymede.chart({
  title: "Flipper length and mass",
  width: 420,
  height: 280,
  data: { values: penguins },
  mark: { type: "circle", opacity: 0.6, size: 40 },
  encoding: {
    x: { field: "flipper", type: "quantitative", scale: { zero: false }, title: "Flipper (mm)" },
    y: { field: "mass", type: "quantitative", scale: { zero: false }, title: "Mass (g)" },
    color: { field: "species", title: "Species" },
  },
});
```

## One chart per group

`column` in the encoding draws the chart once for each value of a field, on
the same axes. Only Adelies live on all three islands.

```ts
ganymede.chart({
  title: "Flipper length and mass, by island",
  width: 160,
  height: 160,
  data: { values: penguins },
  mark: { type: "circle", opacity: 0.6 },
  encoding: {
    column: { field: "island", title: null },
    x: { field: "flipper", type: "quantitative", scale: { zero: false }, title: "Flipper (mm)" },
    y: { field: "mass", type: "quantitative", scale: { zero: false }, title: "Mass (g)" },
    color: { field: "species", title: "Species" },
  },
});
```

## Change over time

Four years of daily weather in Seattle, from the same collection. This file is
CSV, which d3's reader parses.

```ts
import { csvParse, autoType } from "npm:d3-dsv@3";
const csv = await (await fetch("https://cdn.jsdelivr.net/npm/vega-datasets@2.11.0/data/seattle-weather.csv")).text();
type Day = { date: Date; precipitation: number; temp_max: number; temp_min: number; wind: number; weather: string };
const days = csvParse(csv, autoType) as unknown as Day[];
`${days.length} days, ${days[0].date.toISOString().slice(0, 10)} to ${days.at(-1)!.date.toISOString().slice(0, 10)}`;
```

Each month's average high and low for 2015. `fold` turns the two columns into
one column of names and one of values, so that color can tell the lines
apart.

```ts
const year = days.filter(d => d.date.getUTCFullYear() === 2015);
ganymede.chart({
  title: "Seattle, 2015: average high and low (°C)",
  width: 520,
  height: 220,
  data: { values: year.map(d => ({ date: d.date, High: d.temp_max, Low: d.temp_min })) },
  transform: [{ fold: ["High", "Low"], as: ["measure", "degrees"] }],
  mark: { type: "line", point: true },
  encoding: {
    x: { timeUnit: "utcmonth", field: "date", title: null },
    y: { aggregate: "mean", field: "degrees", type: "quantitative", title: null },
    color: { field: "measure", type: "nominal", title: null },
  },
});
```

Stacked bars show a total and what it is made of.

```ts
ganymede.chart({
  title: "Seattle: days by weather, per month",
  width: 520,
  height: 220,
  data: { values: days },
  mark: "bar",
  encoding: {
    x: { timeUnit: "utcmonth", field: "date", type: "ordinal", title: "Month" },
    y: { aggregate: "count", type: "quantitative", title: "Days" },
    color: {
      field: "weather",
      type: "nominal",
      scale: { domain: ["sun", "fog", "drizzle", "rain", "snow"], range: ["#e7ba52", "#c7c7c7", "#aec7e8", "#1f77b4", "#9467bd"] },
    },
  },
});
```

Color can carry the number. A heatmap of the average high, by month and
year:

```ts
ganymede.chart({
  title: "Seattle: average daily high (°C)",
  width: 520,
  height: 140,
  data: { values: days },
  mark: "rect",
  encoding: {
    x: { timeUnit: "utcmonth", field: "date", type: "ordinal", title: null, axis: { labelAngle: 0 } },
    y: { timeUnit: "utcyear", field: "date", type: "ordinal", title: null },
    color: { aggregate: "mean", field: "temp_max", type: "quantitative", scale: { scheme: "goldorange" }, title: "°C" },
  },
});
```

## Observable Plot

[Observable Plot](https://observablehq.com/plot/) builds a chart from
marks in code. Pass `ganymede.chart` the Plot module and the options you
would give `Plot.plot`; it supplies the DOM Plot needs and draws the title
and color legend into the SVG. Four years of daily highs, as a box per
month:

```ts
import * as Plot from "npm:@observablehq/plot@0.6.17";

ganymede.chart(Plot, {
  title: "Seattle: daily high by month (°C)",
  width: 640,
  height: 280,
  x: { tickFormat: (m: number) => "JFMAMJJASOND"[m] },
  y: { grid: true, label: null },
  marks: [Plot.boxY(days, { x: d => d.date.getUTCMonth(), y: "temp_max" })],
});
```

## A chart with controls

`ganymede.controls.interact` draws a chart again when a control changes. Run
the cell, then pick another year or measure.

```ts
const measures = [
  { label: "High (°C)", value: "temp_max" },
  { label: "Low (°C)", value: "temp_min" },
  { label: "Rain (mm)", value: "precipitation" },
  { label: "Wind (m/s)", value: "wind" },
];
const explorer = await ganymede.controls.interact(
  ({ year, measure, smooth }) => ganymede.chart(Plot, {
    title: `Seattle, ${year}: ${measures.find(m => m.value === measure)!.label}`,
    width: 640,
    height: 260,
    y: { grid: true, label: null },
    marks: [
      Plot.dot(days.filter(d => d.date.getUTCFullYear() === year), { x: "date", y: measure, r: 1.5, fill: "#8888" }),
      Plot.lineY(days.filter(d => d.date.getUTCFullYear() === year), Plot.windowY(smooth, { x: "date", y: measure, stroke: "#4f7cac", strokeWidth: 2 })),
    ],
  }),
  {
    year: ganymede.controls.dropdown({ label: "Year", options: [2012, 2013, 2014, 2015].map(y => ({ label: String(y), value: y })), value: 2015 }),
    measure: ganymede.controls.dropdown({ label: "Measure", options: measures }),
    smooth: ganymede.controls.slider({ label: "Days averaged", min: 1, max: 60, value: 14 }),
  },
);
```

## A map

Plot also draws maps. This one puts about 3,400 US airports in hexagons: the
larger the hexagon, the more airports. The states come from a TopoJSON file,
which `topojson-client` turns into shapes.

```ts
import * as topojson from "npm:topojson-client@3";
const us = await (await fetch("https://cdn.jsdelivr.net/npm/vega-datasets@2.11.0/data/us-10m.json")).json();
const airports = csvParse(await (await fetch("https://cdn.jsdelivr.net/npm/vega-datasets@2.11.0/data/airports.csv")).text(), autoType);

ganymede.chart(Plot, {
  title: "Airports in the United States",
  width: 640,
  projection: "albers-usa",
  r: { range: [0, 11] },
  marks: [
    Plot.geo(topojson.mesh(us, us.objects.states), { stroke: "#888" }),
    Plot.dot(airports, Plot.hexbin({ r: "count" }, { x: "longitude", y: "latitude", fill: "#4f7cac", fillOpacity: 0.8, binWidth: 20 })),
  ],
});
```

## 3D with Plotly

Give `ganymede.chart` a [Plotly](https://plotly.com/javascript/) figure, its
`data` and `layout`, for a surface you can turn. Here, the hours of daylight
at each latitude through the year. The output loads Plotly from its CDN.

```ts
const latitudes = Array.from({ length: 37 }, (_, i) => -90 + i * 5);
const dates = Array.from({ length: 53 }, (_, i) => new Date(Date.UTC(2027, 0, 1 + i * 7)));
const radians = Math.PI / 180;
const daylight = (latitude: number, dayOfYear: number) => {
  const tilt = -23.44 * Math.cos((2 * Math.PI * (dayOfYear + 10)) / 365);
  // Past -1 or 1 the Sun doesn't set, or doesn't rise.
  const cosine = -Math.tan(latitude * radians) * Math.tan(tilt * radians);
  return Number(((24 / Math.PI) * Math.acos(Math.min(1, Math.max(-1, cosine)))).toFixed(2));
};
ganymede.chart({
  data: [{
    type: "surface",
    x: dates.map(d => d.toISOString().slice(0, 10)),
    y: latitudes,
    z: latitudes.map(l => dates.map((_, i) => daylight(l, 1 + i * 7))),
    colorscale: "YlOrBr",
    reversescale: true,
    colorbar: { title: { text: "Hours" } },
  }],
  layout: {
    title: { text: "Hours of daylight" },
    height: 480,
    scene: { xaxis: { title: { text: "" } }, yaxis: { title: { text: "Latitude" } }, zaxis: { title: { text: "Hours" } } },
  },
});
```

## Diagrams

[Graphviz](https://graphviz.org) lays out graphs written in its DOT
language. `@hpcc-js/wasm-graphviz` is Graphviz compiled to WebAssembly.

```ts
// 1.32 needs a Canvas 2D context, which Deno lacks, so this stays on 1.30.
import { Graphviz } from "npm:@hpcc-js/wasm-graphviz@1.30.0";
const graphviz = await Graphviz.load();
const dot = (source: string) => ganymede.svg`${graphviz.dot(source)}`;

dot(`digraph {
  rankdir=LR; bgcolor="transparent";
  node [shape=box, style="rounded,filled", fillcolor="#eef3f8", color="#4f7cac", fontname="Helvetica"];
  edge [color="#888888", fontcolor="#888888", fontname="Helvetica", fontsize=10];
  cell [label="Code cell"]; kernel [label="TypeScript kernel"]; worker [label="Web Worker"];
  cdn [label="esm.sh", shape=cylinder]; output [label="Output"];
  cell -> kernel [label="execute"]; kernel -> worker [label="run"];
  worker -> cdn [label="import"]; worker -> output [label="display"];
}`);
```

DOT is text, so a diagram can come from data. Here, which species lives on
which island, with a thicker line for more penguins:

```ts
const homes = Object.entries(Object.groupBy(penguins, (p: any) => `"${p.species}" -> "${p.island}"`));
dot(`digraph {
  rankdir=LR; bgcolor="transparent";
  node [shape=box, style="rounded,filled", fillcolor="#eef3f8", color="#4f7cac", fontname="Helvetica"];
  edge [color="#e3974a", fontcolor="#888888", fontname="Helvetica", fontsize=10];
  ${homes.map(([pair, list]) => `${pair} [label="${list!.length}", penwidth=${(list!.length / 40 + 0.5).toFixed(1)}];`).join("\n  ")}
}`);
```

## Draw it yourself with d3

When no library has the chart you want, d3 helps you draw it: its scales map
values to pixels, its shapes build SVG paths, and `ganymede.svg` shows the
result. Cells have no page to draw on, so build the SVG as text. Here, each
day's low to high for 2015.

```ts
import { scaleLinear, scaleUtc } from "npm:d3-scale@4";
import { line, area, curveMonotoneX } from "npm:d3-shape@3";
import { utcMonth } from "npm:d3-time@3";
import { utcFormat } from "npm:d3-time-format@4";

const W = 640, H = 300, M = { top: 20, right: 20, bottom: 30, left: 40 };
const x = scaleUtc().domain([year[0].date, year.at(-1)!.date]).range([M.left, W - M.right]);
const y = scaleLinear().domain([-5, 40]).range([H - M.bottom, M.top]);

const band = area<Day>().x(d => x(d.date)).y0(d => y(d.temp_min)).y1(d => y(d.temp_max)).curve(curveMonotoneX)(year)!;
const highs = line<Day>().x(d => x(d.date)).y(d => y(d.temp_max)).curve(curveMonotoneX)(year)!;
const xTicks = x.ticks(utcMonth.every(2)!).map(t =>
  `<g transform="translate(${x(t)},${H - M.bottom})"><line y2="5" stroke="currentColor"/><text y="18" text-anchor="middle">${utcFormat("%b")(t)}</text></g>`);
const yTicks = y.ticks(5).map(t =>
  `<g transform="translate(${M.left},${y(t)})"><line x2="${W - M.left - M.right}" stroke="#8884"/><text x="-6" dy="4" text-anchor="end">${t}°</text></g>`);

ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="system-ui" font-size="11" fill="currentColor" style="color:#888">
  ${yTicks.join("")}${xTicks.join("")}
  <path d="${band}" fill="#e3974a" fill-opacity="0.3"/>
  <path d="${highs}" fill="none" stroke="#e3974a" stroke-width="1.5"/>
  <text x="${M.left}" y="12" fill="currentColor">Seattle, 2015: daily low to high (°C)</text>
</svg>`;
```

## More charts

The [chart gallery](https://cdp-kernel.org/docs/charts) has about thirty
more, each with its code.
