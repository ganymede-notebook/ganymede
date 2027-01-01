# Explore an API

You found an API and want to know what it really does. This notebook goes
from a first call to a query and a chart, and keeps what it learned on the
way. **09 Document an API** is the other half: a guide to an API that you
already know.

The API is [Frankfurter](https://frankfurter.dev), which has exchange rates
from central banks. It needs no key. The tools are from
[`probe`](https://ganymede-notebook.com/docs/ganymede-ui/probe.html). Until
that package is on npm, this notebook needs the kernel of the Ganymede app.

## Call it

`probe.fetch` takes what `fetch` takes and shows the whole exchange: the
status, the time, the size and the body. Open the headers, or the `curl`
command to send the same request from a terminal.

```ts
import * as probe from "npm:@ganymede-notebook/probe";

const latest = await probe.fetch("https://api.frankfurter.dev/v2/rates?base=EUR");
latest;
```

The card cuts a long answer. `data` has all of it, parsed:

```ts
latest.data.length;
```

The same request as Python, for someone who wants it there:

```ts
console.log(latest.as("python"));
```

## See what arrived

`shape` lists the fields of the answer, with their types and an example, so
you don't have to scroll for them.

```ts
probe.shape(latest.data);
```

`inspect` finds a value and where it is. Here, everything about the franc:

```ts
const currencies = await probe.fetch("https://api.frankfurter.dev/v2/currencies");
probe.inspect(currencies.data, /franc/i);
```

## Read its description

Many APIs describe themselves in an OpenAPI document. With that, `probe`
can list what there is to call.

```ts
const rates = await probe.openApi("https://api.frankfurter.dev/v2/openapi.json");
ganymede.table(rates.operations());
```

`describe` shows one operation: its parameters, and what it answers.

```ts
rates.describe("GET /rates");
```

## Try the edges

A description seldom says what happens when you get it wrong. `cases` sends
several inputs to one operation and puts the answers side by side.

```ts
const edges = await rates.cases("GET /rates", {
  "one day": { query: { base: "EUR", quotes: "USD", date: "2026-07-01" } },
  "a weekend": { query: { base: "EUR", quotes: "USD", date: "2026-07-04" } },
  "a range, by month": { query: { base: "EUR", quotes: "USD", from: "2026-01-01", to: "2026-06-30", group: "month" } },
  "no such currency": { query: { base: "EUR", quotes: "ZZZ" } },
  "not a date": { query: { date: "yesterday" } },
  "the future": { query: { date: "2099-01-01" } },
});
edges;
```

A mistake gets a 422 with a clear message. A date in the future is not one:
it gets a 200 and an empty list, which is worth knowing before you build on
it.

Each answer is kept under its name:

```ts
edges.replies["a range, by month"].data;
```

## Use it

Now the call you came for: three years of rates, a value for each week.

```ts
const weekly = await rates.call("GET /rates", {
  query: { base: "EUR", quotes: "USD,GBP,CHF,JPY", from: "2024-01-01", to: "2026-12-31", group: "week" },
});
`${weekly.data.length} rows, ${weekly.data[0].date} to ${weekly.data.at(-1).date}`;
```

Load the rows into DuckDB and ask with SQL. Which currency moved most
against the euro?

```ts
await ganymede.sql.load("weekly", weekly.data);
```

```sql
%%sql
select quote,
       round(arg_min(rate, date), 4) as first,
       round(arg_max(rate, date), 4) as last,
       round(100 * (arg_max(rate, date) / arg_min(rate, date) - 1), 1) as change_pct,
       round(100 * (max(rate) / min(rate) - 1), 1) as widest_pct
from weekly
group by quote
order by abs(change_pct) desc
```

To draw them together, start each one at 100:

```sql
%%sql --out indexed
select date, quote, round(100 * rate / first_value(rate) over (partition by quote order by date), 2) as value
from weekly
order by date, quote
```

```ts
ganymede.chart({
  title: "What one euro buys (first week of 2024 = 100)",
  width: 560,
  height: 260,
  data: { values: indexed.rows },
  mark: "line",
  encoding: {
    x: { field: "date", type: "temporal", title: null },
    y: { field: "value", type: "quantitative", scale: { zero: false }, title: null },
    color: { field: "quote", type: "nominal", title: "Currency" },
  },
});
```

## Send a body

`probe.fetch` sends a plain object as JSON. This is another API, the
[Protein Data Bank](https://data.rcsb.org/#data-api)'s, which speaks GraphQL:

```ts
const query = `query ($ids: [String!]!) {
  entries(entry_ids: $ids) {
    rcsb_id
    struct { title }
    rcsb_entry_info { molecular_weight }
  }
}`;
const proteins = await probe.fetch("https://data.rcsb.org/graphql", {
  method: "POST",
  body: { query, variables: { ids: ["1BNA", "4HHB", "6VXX"] } },
});
proteins;
```

## Keys stay out of the notebook

Outputs are saved, and people share notebooks. `probe` hides what looks like
a credential, in what you send and in what comes back. The key here is made
up, and this API takes none, so it refuses the call:

```ts
await probe.fetch("https://api.frankfurter.dev/v2/rates?base=EUR&api_key=made-up-key-12345");
```

Your code is saved too, so don't type a key into a cell. In the apps,
`device.secrets` keeps one in the keychain (see **08 Device**).

## Try it from a form

`form` makes a form from the description. Change a value and press **Send**:
the answer shows below it. The form needs a running kernel.

```ts
const pair = rates.form("GET /rate/{base}/{quote}", { path: { base: "EUR", quote: "USD" } });
pair;
```

The next cell gets the last answer as `pair.reply`.

## What you have tried

```ts
rates.coverage();
```

To turn what you found into a guide that checks itself, see **09 Document an
API**.
