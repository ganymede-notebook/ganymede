# Charts and Diagrams

Cells run in a Web Worker, which has no DOM, so the charts here are drawn
as SVG in the kernel. `ganymede.chart` does that for Vega-Lite and
Observable Plot, and shows Plotly figures, which draw in the output; d3's scales and shapes and Graphviz compiled to
WebAssembly build SVG text that `ganymede.svg` shows.

## Data

Four years of Seattle weather from the
[vega-datasets](https://github.com/vega/vega-datasets) collection, parsed
with d3's CSV reader.

```ts
import { csvParse, autoType } from "npm:d3-dsv@3";
const csv = await (await fetch("https://cdn.jsdelivr.net/npm/vega-datasets@2.11.0/data/seattle-weather.csv")).text();
type Day = { date: Date; precipitation: number; temp_max: number; temp_min: number; wind: number; weather: string };
const days = csvParse(csv, autoType) as unknown as Day[];
`${days.length} days, ${days[0].date.toISOString().slice(0, 10)} to ${days.at(-1)!.date.toISOString().slice(0, 10)}`;
```

## A line chart with d3

d3's scales map values to pixels and its shapes build SVG paths. Here,
each month's average high and low for 2015.

```ts
import { scaleLinear, scaleUtc } from "npm:d3-scale@4";
import { line, area, curveMonotoneX } from "npm:d3-shape@3";
import { utcMonth } from "npm:d3-time@3";
import { utcFormat } from "npm:d3-time-format@4";

const year = days.filter(d => d.date.getUTCFullYear() === 2015);
const W = 640, H = 300, M = { top: 20, right: 20, bottom: 30, left: 40 };
const x = scaleUtc().domain([year[0].date, year.at(-1)!.date]).range([M.left, W - M.right]);
const y = scaleLinear().domain([-5, 40]).range([H - M.bottom, M.top]);

const band = area<Day>().x(d => x(d.date)).y0(d => y(d.temp_min)).y1(d => y(d.temp_max)).curve(curveMonotoneX)(year)!;
const highs = line<Day>().x(d => x(d.date)).y(d => y(d.temp_max)).curve(curveMonotoneX)(year)!;
const xTicks = x.ticks(utcMonth.every(2)!).map(t =>
  `<g transform="translate(${x(t)},${H - M.bottom})"><line y2="5" stroke="currentColor"/><text y="18" text-anchor="middle">${utcFormat("%b")(t)}</text></g>`);
const yTicks = y.ticks(5).map(t =>
  `<g transform="translate(${M.left},${y(t)})"><line x2="${W - M.left - M.right}" stroke="#8884"/><text x="-6" dy="4" text-anchor="end">${t}°</text></g>`);

ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="system-ui" font-size="11" style="color:#888">
  ${yTicks.join("")}${xTicks.join("")}
  <path d="${band}" fill="#e3974a" fill-opacity="0.3"/>
  <path d="${highs}" fill="none" stroke="#e3974a" stroke-width="1.5"/>
  <text x="${M.left}" y="12" fill="currentColor">Seattle, 2015: daily low to high (°C)</text>
</svg>`;
```

## Vega-Lite

[Vega-Lite](https://vega.github.io/vega-lite/) describes a chart as JSON:
data, a mark, and encodings. `ganymede.chart` renders it to one SVG, title
and legend included, and loads Vega the first time a cell draws a chart.

```ts
ganymede.chart({
  title: "Seattle: days by weather, per month",
  width: 520,
  height: 220,
  data: { values: days },
  mark: "bar",
  encoding: {
    x: { timeUnit: "month", field: "date", type: "ordinal", title: "Month" },
    y: { aggregate: "count", type: "quantitative", title: "Days" },
    color: {
      field: "weather",
      type: "nominal",
      scale: { domain: ["sun", "fog", "drizzle", "rain", "snow"], range: ["#e7ba52", "#c7c7c7", "#aec7e8", "#1f77b4", "#9467bd"] },
    },
  },
});
```

Any Vega-Lite spec works. A scatter plot of wind against rain, one point
per rainy day of 2015:

```ts
ganymede.chart({
  width: 420,
  height: 260,
  data: { values: year.filter(d => d.precipitation > 0) },
  mark: { type: "point", filled: true, opacity: 0.4 },
  encoding: {
    x: { field: "wind", type: "quantitative", title: "Wind (m/s)" },
    y: { field: "precipitation", type: "quantitative", scale: { type: "sqrt" }, title: "Rain (mm)" },
    color: { field: "weather", type: "nominal" },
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
    x: { timeUnit: "month", field: "date", type: "ordinal", title: null, axis: { labelAngle: 0 } },
    y: { timeUnit: "year", field: "date", type: "ordinal", title: null },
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

## Diagrams with Graphviz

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
  edge [color="#888888", fontname="Helvetica", fontsize=10];
  cell [label="Code cell"]; kernel [label="TypeScript kernel"]; worker [label="Web Worker"];
  cdn [label="esm.sh", shape=cylinder]; output [label="Output"];
  cell -> kernel [label="execute"]; kernel -> worker [label="run"];
  worker -> cdn [label="import"]; worker -> output [label="display"];
}`);
```

DOT is text, so a diagram can come from data. Each moon's orbit, from the
closest:

```ts
const moons = ["Metis", "Adrastea", "Amalthea", "Thebe", "Io", "Europa", "Ganymede", "Callisto"];
dot(`digraph {
  bgcolor="transparent"; node [shape=circle, fontname="Helvetica", fontsize=10, color="#4f7cac"];
  Jupiter [shape=doublecircle, style=filled, fillcolor="#e3974a"];
  ${moons.map((m, i) => `${i === 0 ? "Jupiter" : moons[i - 1]} -> ${m};`).join(" ")}
}`);
```

## More charts

The [chart gallery](https://cdp-kernel.org/docs/charts) has about thirty
more, each with its code.
