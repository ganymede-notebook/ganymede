# Web APIs

Cells have the web platform's `fetch`, so any API that allows requests
from a web page (CORS) is a few lines away. These use public APIs that need
no key.

## A JSON API: Wikipedia

```ts
async function getJson<T = any>(url: string): Promise<T> {
  // ganymede.signal aborts when you interrupt the kernel, so a slow request stops too.
  const response = await fetch(url, { signal: ganymede.signal });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${url}`);
  return response.json();
}

const page = await getJson("https://en.wikipedia.org/api/rest_v1/page/summary/Ganymede_(moon)");
ganymede.md`### ${page.title}

${page.extract}

[Read more on Wikipedia](${page.content_urls.desktop.page})`;
```

## Live data: this week's earthquakes

The US Geological Survey publishes earthquakes as GeoJSON, updated every
few minutes. Reshape the features into rows, then show them as a table,
strongest first.

```ts
const quakes = await getJson("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson");
type Quake = { place: string; magnitude: number; time: Date; depthKm: number; lon: number; lat: number };
const rows: Quake[] = quakes.features.map((f: any) => ({
  place: f.properties.place ?? "unknown",
  magnitude: f.properties.mag,
  time: new Date(f.properties.time),
  lon: f.geometry.coordinates[0],
  lat: f.geometry.coordinates[1],
  depthKm: f.geometry.coordinates[2],
}));
ganymede.table([...rows].sort((a, b) => b.magnitude - a.magnitude), {
  title: `${rows.length} earthquakes of magnitude 4.5 or more in the past week`,
  columns: ["magnitude", "place", "time", "depthKm"],
});
```

And on a map. [Observable Plot](https://observablehq.com/plot/) draws it; the
coastlines are a file from the `world-atlas` package. Most of the dots trace the
edges of the Earth's plates.

```ts
import * as Plot from "npm:@observablehq/plot@0.6.17";
import * as topojson from "npm:topojson-client@3";
const world = await getJson("https://cdn.jsdelivr.net/npm/world-atlas@2/land-110m.json");
ganymede.chart(Plot, {
  title: "Where they were",
  width: 720,
  projection: "equal-earth",
  r: { type: "identity" },
  marks: [
    Plot.geo(topojson.feature(world, world.objects.land), { fill: "#8883" }),
    Plot.sphere({ stroke: "#8888" }),
    Plot.dot(rows, { x: "lon", y: "lat", r: q => 2 ** (q.magnitude - 4), fill: "#d9534f", fillOpacity: 0.45, stroke: "#d9534f" }),
  ],
});
```

## Several requests at once: npm downloads

`Promise.all` runs requests side by side. The progress line updates in
place as each one finishes.

```ts
const packages = ["react", "vue", "svelte", "preact", "solid-js", "lit"];
let done = 0;
await ganymede.display(ganymede.md`Fetching 0 of ${packages.length}…`, { display_id: "npm" });
const downloads = await Promise.all(
  packages.map(async name => {
    const d = await getJson(`https://api.npmjs.org/downloads/point/last-week/${name}`);
    done++;
    await ganymede.display(ganymede.md`Fetching ${done} of ${packages.length}…`, { display_id: "npm", update: true });
    return { name, downloads: d.downloads as number };
  }),
);
await ganymede.display(ganymede.md`Fetched ${packages.length} packages.`, { display_id: "npm", update: true });
ganymede.chart({
  title: "npm downloads in the past week",
  width: 480,
  height: 180,
  data: { values: downloads },
  mark: { type: "bar", color: "#4f7cac" },
  encoding: {
    x: { field: "downloads", type: "quantitative", axis: { format: "~s" }, title: null },
    y: { field: "name", type: "nominal", sort: "-x", title: null },
  },
});
```

## Errors from the network

A request the server refuses still resolves; check `response.ok`. A
request the network or CORS blocks rejects with a `TypeError`.

```ts
try {
  await getJson("https://api.github.com/repos/tlockney/no-such-repository");
} catch (e) {
  console.log((e as Error).message);
}
```

## Your own API

To try another API, change the URL. **10 Explore an API** has tools for
finding out how one behaves.

If it needs a key, keep the key out of the notebook. In the apps,
`device.secrets` keeps it in the keychain (see **08 Device**), and
`device.ui.prompt("API key", { secure: true })` asks for it when the cell
runs and hides what you type. On Node, Deno and Bun,
`prompt("API key", "", { password: true })` does that.
