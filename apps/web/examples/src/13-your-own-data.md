# Your Own Data

Most questions start with a file. This notebook takes one from the first look
to a chart and a spreadsheet: read it, find what is wrong with it, fix that, and
then ask your questions.

The file is `runs.csv`, beside this notebook: half a year of running, as
someone might log it by hand. The runs are made up. The mistakes in it are the
usual ones.

To use a file of yours, put it in the same folder as the notebook and change
the name below. On iPhone and iPad that folder is in the Files app, under
Ganymede. CSV, TSV, JSON and Parquet files all work.

## Look at it

A SQL cell reads a file by its name. The first query loads DuckDB, the
database behind SQL cells, which takes a moment.

```sql
%%sql
select * from 'runs.csv' limit 8
```

Loading it into a table lets the next cells use it by a short name. Run this
cell again when the file changes: until then, queries use the copy DuckDB has.
`summarize` then describes each column: its type, its range, about how many
different values it has, and the percentage missing.

```ts
await ganymede.sql.load("log", "runs.csv");
```

```sql
%%sql
select column_name, column_type, min, max, approx_unique as about_different, null_percentage as missing
from (summarize log)
```

`distance` and `time` are text (`VARCHAR`), not numbers. Nothing can add
them up yet, and as text, 10.8 km comes before 9.8 km.

## Find what is wrong

Count each suspicion before fixing it. These are worth checking in any file:
repeated rows, missing values, mixed units, and one name spelled two ways.

```sql
%%sql
select
  count(*) as rows,
  count(*) - (select count(*) from (select distinct * from log)) as repeated,
  count(*) filter (where time is null) as no_time,
  count(*) filter (where distance like '% mi') as in_miles,
  count(distinct shoes) as shoe_names,
  count(distinct lower(shoes)) as shoe_kinds
from log
```

## Fix it

Write a clean table and leave the file as it is. Each line answers one problem:

- `distinct` drops the repeated rows.
- The number before the space is the distance, and miles become kilometers.
- A time is `minutes:seconds` or `hours:minutes:seconds`, so it is split and
  added up. A missing time stays missing.
- Shoe names get one spelling.

```sql
%%sql
create or replace table runs as
with parts as (
  select distinct *,
    cast(split_part(distance, ' ', 1) as double) as amount,
    split_part(distance, ' ', 2) as unit,
    list_reverse(string_split(time, ':')) as clock
  from log
)
select
  date,
  round(if(unit = 'mi', amount * 1.609344, amount), 1) as km,
  round(cast(clock[1] as double) / 60 + cast(clock[2] as double) + coalesce(cast(clock[3] as double), 0) * 60, 1) as minutes,
  upper(shoes[1]) || lower(shoes[2:]) as shoes,
  notes
from parts
order by date
```

Check the result before trusting it. The longest and shortest runs are where a
mistake would show.

```sql
%%sql
select count(*) as runs, count(minutes) as timed, min(km) as shortest, max(km) as longest,
  round(min(minutes / km), 2) as fastest_min_per_km, round(max(minutes / km), 2) as slowest_min_per_km
from runs
```

## Ask it something

How far each month? `--out` keeps the answer in a variable, and its `rows` go
into a chart.

```sql
%%sql --out monthly
select strftime(date, '%b') as month, shoes, sum(km) as km
from runs
group by month, shoes, month(date)
order by month(date)
```

```ts
ganymede.chart({
  title: "Distance per month (km)",
  width: 420,
  height: 220,
  data: { values: monthly.rows },
  mark: "bar",
  encoding: {
    x: { field: "month", sort: null, title: null, axis: { labelAngle: 0 } },
    y: { field: "km", type: "quantitative", title: null },
    color: { field: "shoes", title: "Shoes" },
  },
});
```

Is it getting faster? Each dot is a run, and the line is the trend for each
pair of shoes.

```sql
%%sql --out pace
select strftime(date, '%Y-%m-%d') as date, shoes, round(minutes / km, 2) as pace
from runs
where minutes is not null
```

```ts
const axes = {
  x: { field: "date", type: "temporal", title: null },
  y: { field: "pace", type: "quantitative", scale: { zero: false }, title: "Minutes per km" },
  color: { field: "shoes", title: "Shoes" },
};
ganymede.chart({
  title: "Pace",
  width: 460,
  height: 240,
  data: { values: pace.rows },
  transform: [{ calculate: "toDate(datum.date)", as: "date" }],
  layer: [
    { mark: { type: "circle", opacity: 0.6 }, encoding: axes },
    { transform: [{ regression: "pace", on: "date", groupby: ["shoes"] }], mark: "line", encoding: axes },
  ],
});
```

## The same in TypeScript

SQL is one way to work with a table. If you know pandas or dplyr,
[Arquero](https://idl.uw.edu/arquero/) will look familiar: each step takes a
table and returns another. A result's `rows` are plain objects, so they go
straight in.

```sql
%%sql --out clean
select strftime(date, '%Y-%m-%d') as date, km, minutes, shoes from runs
```

```ts
import * as aq from "npm:arquero@8";
const { op } = aq;
const byShoes = aq.from(clean.rows)
  .filter((d: any) => d.minutes > 0)
  .groupby("shoes")
  .rollup({
    runs: op.count(),
    km: (d: any) => op.round(op.sum(d.km)),
    pace: (d: any) => op.round((op.sum(d.minutes) / op.sum(d.km)) * 100) / 100,
  })
  .orderby("pace");
ganymede.table(byShoes.objects(), { title: "By shoes" });
```

## Excel files

[ExcelJS](https://github.com/exceljs/exceljs) reads and writes `.xlsx` files. This
makes a workbook with two sheets, in memory.

```ts
import ExcelJS from "npm:exceljs@4";
const book = new ExcelJS.Workbook();
for (const [name, rows] of Object.entries({ Runs: clean.rows, Shoes: byShoes.objects() })) {
  const sheet = book.addWorksheet(name);
  sheet.columns = Object.keys(rows[0]).map(key => ({ header: key, key, width: 12 }));
  sheet.addRows(rows);
  sheet.getRow(1).font = { bold: true };
}
const xlsx = await book.xlsx.writeBuffer();
`${book.worksheets.map(s => `${s.name}: ${s.rowCount} rows`).join(", ")}, ${Math.round(xlsx.byteLength / 1024)} KB`;
```

In the Ganymede apps, `device.files.export` asks where to save it.

```ts no-run
await device.files.export(new Uint8Array(xlsx), { name: "runs.xlsx" });
```

To read a workbook, pick it from anywhere on your device. Its first sheet
becomes a table, with the first row as the column names, and SQL cells can use
it as `picked`.

```ts no-run
const [file] = await device.files.pick();
if (file) {
  const opened = new ExcelJS.Workbook();
  await opened.xlsx.load(await file.arrayBuffer());
  // A plain cell is its value. Formatted text, links, formulas and errors are objects.
  const value = (cell: any): any => {
    if (cell === undefined || cell === null) return null;
    if (typeof cell !== "object" || cell instanceof Date) return cell;
    if (cell.richText) return cell.richText.map((part: any) => part.text).join("");
    return value(cell.text ?? cell.result);
  };
  const [header, ...body] = opened.worksheets[0].getSheetValues().filter(Boolean).map((row: any) => Array.from(row.slice(1), value));
  // Every column needs a name of its own.
  const names = header.map((name, i) => (name === null || header.indexOf(name) < i ? `${name ?? "column"} ${i + 1}` : String(name)));
  const rows = body.map(row => Object.fromEntries(names.map((name, i) => [name, row[i] ?? null])));
  await ganymede.sql.load("picked", rows);
  ganymede.table(rows, { title: file.name });
}
```

## Large files

The apps read a file into memory: up to 8 MB for CSV and TSV, 16 MB for JSON and
64 MB for Parquet. For a larger one, run the notebook on a server's kernel, or
query a Parquet file by its URL, which reads only the parts a query needs.
**04 SQL with DuckDB** shows how.

Opening a data file from the sidebar shows it as a table. **New Notebook from
File** there starts a notebook with a cell that loads it.
