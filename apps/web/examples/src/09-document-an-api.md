# Document an API

This notebook documents a small part of the
[National Weather Service API](https://www.weather.gov/documentation/services-web-api):
how to get a forecast and the alerts for a place in the United States. It
needs no key, and it allows requests from a web page. Every answer below
came from the live API. To check the guide, run it again.

It uses [`probe`](https://ganymede-notebook.com/docs/ganymede-ui/probe.html), which
reads the API's own OpenAPI description. Until the package is on npm, this
notebook needs the kernel of the Ganymede app.

```ts
import * as probe from "npm:@ganymede-notebook/probe";

const nws = await probe.openApi("https://api.weather.gov/openapi.json");
nws;
```

## Find the operations

A forecast takes two calls: one for a place, then one for its grid square.

```ts
ganymede.table(nws.operations("forecast").slice(0, 8));
```

## Step 1: a place to a grid square

A place is a latitude and a longitude, with at most four decimals.

```ts
nws.describe("GET /points/{latitude},{longitude}");
```

This is a point in Denver:

```ts
const point = await nws.call("GET /points/{latitude},{longitude}", {
  path: { latitude: 39.7392, longitude: -104.9903 },
});
point;
```

## Step 2: the forecast

The answer names the forecast office (`gridId`) and the square (`gridX` and
`gridY`).

```ts
const { gridId: wfo, gridX: x, gridY: y } = point.data.properties;
const forecast = await nws.call("GET /gridpoints/{wfo}/{x},{y}/forecast", {
  path: { wfo, x, y },
});
forecast;
```

Each square also lists the weather stations near it. Ask for a few:

```ts
const stations = await nws.call("GET /gridpoints/{wfo}/{x},{y}/stations", {
  path: { wfo, x, y },
  query: { limit: 3 },
});
stations.data.features.map((f: any) => f.properties.name);
```

## What a forecast period holds

The forecast is a list of periods, mostly days and nights. These are the
fields that really arrived:

```ts
const periods = forecast.data.properties.periods;
probe.shape(periods, { depth: 2 });
```

## What goes wrong

The API covers the United States and its waters. Here is what it says to
other places:

```ts
await nws.cases("GET /points/{latitude},{longitude}", {
  "in Denver": { path: { latitude: 39.7392, longitude: -104.9903 } },
  "in London": { path: { latitude: 51.5, longitude: -0.12 } },
  "no such latitude": { path: { latitude: 999, longitude: 0 } },
});
```

## Check the guide

Each check is also a named result. `ganymede execute --expect` can use it to
tell you when the guide is out of date.

```ts
await probe.check("forecast_guide", {
  "the point answers 200": point.status === 200,
  "the forecast answers 200": forecast.status === 200,
  "there are periods": periods.length > 0,
  "every period has a temperature": () =>
    periods.every((p: any) => typeof p.temperature === "number"),
});
```

## Does the description match?

This compares the two answers with what the API's description says.

```ts
nws.differences(point);
```

```ts
nws.differences(forecast);
```

## Try it: alerts

`GET /alerts` lists weather alerts. `area` is a state's two letters, and
`limit` keeps the answer small. Change a value and press **Send**. Fields
that you leave blank are not sent. The form needs a running kernel.

The description lists an `API-Key` header. You can leave it blank.

```ts
const alerts = nws.form("GET /alerts", { query: { area: ["CO"], limit: 2 } });
alerts;
```

## What this guide covers

```ts
nws.coverage("point");
```
