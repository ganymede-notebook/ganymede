# From Question to Answer

The other examples each show a feature. This one is a whole piece of work:
one question, the data, a check of the data, the charts that answer it, and a
conclusion someone else can read. Use it as a pattern for your own.

## The question

Kyoto has written down when its cherry trees flower since the year 812, in
diaries, chronicles and, later, newspapers. **Do they flower earlier now than
they did in all the centuries before 1900?**

Decide what would count as an answer before looking at the data. One early
spring proves nothing, because springs vary. So compare averages of 30 years:
the answer is yes if the latest one is earlier than every one that ended before
1900.

## The data

[Our World in Data](https://ourworldindata.org/grapher/date-of-the-peak-cherry-tree-blossom-in-kyoto)
publishes the dates, collected by Yasuyuki Aono and continued by Genki Katata
(CC BY). Each row is a year, and the day of that year when the trees were in
full flower.

```ts
import { csvParse, autoType } from "npm:d3-dsv@3";
const url = "https://ourworldindata.org/grapher/date-of-the-peak-cherry-tree-blossom-in-kyoto.csv?v=1&csvType=full&useColumnShortNames=true";
const text = await (await fetch(url)).text();
const blossom = csvParse(text, autoType)
  .map((row: any) => ({ year: row.year as number, day: row.full_flowering_date as number | null }))
  .filter((row): row is { year: number; day: number } => row.day !== null);
ganymede.table(blossom, { title: "Peak blossom in Kyoto" });
```

Day 94 means little to a reader. This turns it into a date. It is for averages
over many years, so it uses a year without a leap day.

```ts
const asDate = (day: number) =>
  new Date(Date.UTC(2025, 0, Math.round(day))).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
asDate(94);
```

## Can it be trusted?

Look at the data before using it: how much is missing, and are there values
that can't be right?

```ts
await ganymede.sql.load("blossom", blossom);
```

```sql
%%sql
select cast(floor(year / 100) * 100 as integer) as century,
  count(*) as years_recorded,
  round(avg(day), 1) as average_day,
  min(day) as earliest,
  max(day) as latest
from blossom
group by century
order by century
```

Two things to keep in mind:

- The early centuries have few records: 14 years in the 800s, against 97 in the
  1900s. An average needs enough years behind it.
- No value is impossible. The earliest and latest days are about six weeks
  apart, and every century before this one has both early and late springs.
  The 2000s have no late one: their latest day comes before the average of any
  century up to the 1800s.

## Look at all of it

Each dot is a year. The line is the average of the 30 years up to that one,
left out where fewer than 10 of them have a record.

```ts
import { mean } from "npm:simple-statistics@7";
const dayOf = new Map(blossom.map(b => [b.year, b.day]));
const averages: { year: number; average: number }[] = [];
for (let year = blossom[0].year + 29; year <= blossom.at(-1)!.year; year++) {
  const window = Array.from({ length: 30 }, (_, i) => dayOf.get(year - i)).filter(day => day !== undefined);
  if (window.length >= 10) averages.push({ year, average: mean(window) });
}

const dates = { labelExpr: "timeFormat(datetime(2025, 0, datum.value), '%b %-d')" };
ganymede.chart({
  title: "Peak cherry blossom in Kyoto since 812",
  width: 620,
  height: 300,
  layer: [
    {
      data: { values: blossom },
      mark: { type: "circle", size: 14, opacity: 0.45, color: "#d77a9b" },
      encoding: {
        x: { field: "year", type: "quantitative", scale: { domain: [800, 2040], nice: false }, axis: { format: "d" }, title: null },
        y: { field: "day", type: "quantitative", scale: { zero: false }, axis: dates, title: null },
      },
    },
    {
      data: { values: averages },
      // A gap in the records is a gap in the line.
      transform: [
        { window: [{ op: "lag", field: "year", as: "before" }], sort: [{ field: "year" }] },
        { calculate: "datum.year - datum.before > 1 ? 1 : 0", as: "gap" },
        { window: [{ op: "sum", field: "gap", as: "part" }], sort: [{ field: "year" }] },
      ],
      mark: { type: "line", color: "#c94b78", strokeWidth: 2 },
      encoding: { x: { field: "year", type: "quantitative" }, y: { field: "average", type: "quantitative" }, detail: { field: "part" } },
    },
  ],
});
```

For a thousand years the line moves within a range of eleven days. In the last
fifty it falls out of it.

## Answer the question

The test from the start: is the latest 30-year average earlier than every one
that ended before 1900?

```ts
const latest = averages.at(-1)!;
const past = averages.filter(a => a.year < 1900);
const earliestPast = past.reduce((a, b) => (b.average < a.average ? b : a));
const firstBelow = averages.find(a => a.year >= 1900 && a.average < earliestPast.average)!;
ganymede.chart({
  title: "Every 30-year average that ended before 1900, and the latest",
  width: 520,
  height: 180,
  layer: [
    {
      data: { values: past },
      mark: { type: "bar", color: "#8f9bb3" },
      encoding: {
        x: { field: "average", type: "quantitative", bin: { step: 0.5 }, scale: { domain: [92, 112] }, axis: { ...dates, values: [92, 94, 96, 98, 100, 102, 104, 106, 108, 110, 112] }, title: null },
        y: { aggregate: "count", title: "Averages" },
      },
    },
    { data: { values: [latest] }, mark: { type: "rule", color: "#c94b78", strokeWidth: 3 }, encoding: { x: { field: "average", type: "quantitative" } } },
    {
      data: { values: [latest] },
      mark: { type: "text", align: "left", dx: 6, color: "#c94b78", fontWeight: "bold" },
      encoding: { x: { field: "average", type: "quantitative" }, y: { value: 10 }, text: { value: `${latest.year - 29} to ${latest.year}` } },
    },
  ],
});
```

It isn't close: the latest average lies outside all of them. How fast is it
moving? A straight line through the years since 1900 gives a rate.

```ts
import { linearRegression } from "npm:simple-statistics@7";
const { m: slope } = linearRegression(blossom.filter(b => b.year >= 1900).map(b => [b.year, b.day]));
`${(slope * 10).toFixed(1)} days per decade since 1900`;
```

Averages can hide a few odd years, so look at it once more from the other
side: which years were the earliest of all? Here each row has its own year, so
the date takes leap years into account.

```sql
%%sql
select year, day, strftime(make_date(year, 1, 1) + cast(day - 1 as integer), '%B %-d') as peak
from blossom
order by day, year
limit 10
```

## Conclusion

Write the numbers into the text from the variables. When the data gets a new
year, run the notebook again and the conclusion stays true to it.

```ts
const recent = [...blossom].sort((a, b) => a.day - b.day).slice(0, 10).filter(b => b.year >= 1980).length;
ganymede.md`**${latest.average < earliestPast.average ? "Yes" : "No"}.** Over the last 30 years, Kyoto's cherry trees were in full flower on **${asDate(latest.average)}** on average.
Before 1900, the earliest 30-year average was ${asDate(earliestPast.average)}, in the years up to ${earliestPast.year}. The average first went below that in ${firstBelow.year}.
Of the ten earliest springs since ${blossom[0].year}, ${recent} came since 1980.`;
```

What this doesn't show:

- **Why.** The dates follow spring temperatures, and both the climate and the
  city around the trees have warmed. Telling the two apart needs other data.
- **The years without a record.** Nearly all of them are before 1400, so a
  short warm spell back then could have gone unrecorded.

## Share it

**Publish as Web Page…** makes one HTML file of this notebook that opens in any
browser: it is in the File menu on the Mac, and in the Share or ⋯ menu on iPad
and iPhone. It can fold the code away, so that a reader sees the question, the
charts and the conclusion. Use Run All first, so that every result comes from
one run, top to bottom.
