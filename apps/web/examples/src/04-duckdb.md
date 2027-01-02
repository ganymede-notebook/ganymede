# SQL with DuckDB

[DuckDB](https://duckdb.org) is an analytical SQL database. It runs in the
notebook with no server: it reads CSV, JSON and Parquet files over HTTP
and keeps tables in memory. **13 Your Own Data** reads a file of yours the same way.

## A first query

A cell that starts with `%%sql` holds SQL. Its result shows as a table: click
a column's name to sort by it.

The first query loads DuckDB: its WebAssembly build from a CDN in the apps,
its native build, `@duckdb/node-api`, on Node, Deno and Bun.

```sql
%%sql
select 'Ganymede' as moon,
       2634.1 as radius_km,
       date '1610-01-07' as first_seen,
       version() as duckdb
```

## Query a file over HTTP

`ganymede.sql.load` makes a table from a file, guessing its columns' types.
Here, four years of Seattle weather.

```ts
await ganymede.sql.load("seattle", "https://cdn.jsdelivr.net/npm/vega-datasets@2.11.0/data/seattle-weather.csv");
```

```sql
%%sql
describe seattle
```

Every SQL cell uses the same database, so the table is there for the next
ones.

```sql
%%sql
select year(date) as year,
       round(avg(temp_max), 1) as avg_high,
       round(sum(precipitation)) as rain_mm,
       count(*) filter (where weather = 'sun') as sunny_days
from seattle
group by year
order by year
```

Parquet is read in ranges, so a query fetches only the columns and row
groups it needs. This file holds every New York yellow cab trip of April
2019, 127 MB, but the query below reads one of its columns.

```sql
%%sql
select passenger_count as passengers, count(*) as trips
from 'https://blobs.duckdb.org/data/taxi_2019_04.parquet'
where passenger_count between 1 and 6
group by passengers
order by passengers
```

## Values from the notebook

`${name}` in a SQL cell is a variable from a TypeScript cell. It goes in as
a value, never as SQL: whatever it holds, it can't change the query.

```ts
const rainy = 10;
```

```sql
%%sql
select weather, count(*) as days
from seattle
where precipitation >= ${rainy}
group by weather
order by days desc
```

Data the notebook already has goes in with `ganymede.sql.load` too, as an
array of objects. Here, the strongest earthquakes of the past week, from
the US Geological Survey.

```ts
const feed = await (await fetch("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson")).json();
await ganymede.sql.load("quakes", feed.features.map((f: any) => ({
  magnitude: f.properties.mag,
  place: f.properties.place,
  depth_km: f.geometry.coordinates[2],
})));
```

```sql
%%sql
select case when depth_km < 70 then 'shallow'
            when depth_km < 300 then 'intermediate'
            else 'deep' end as depth,
       count(*) as quakes,
       max(magnitude) as strongest
from quakes
group by depth
order by min(depth_km)
```

## A harder question

How long were the longest dry spells? Number the dry days in order. Within
one spell, the date less its number stays the same, so that difference
names the spell.

```sql
%%sql
with dry as (
  select date, date - cast(row_number() over (order by date) as integer) as spell
  from seattle
  where precipitation = 0
)
select min(date) as first_day,
       max(date) as last_day,
       count(*) as days
from dry
group by spell
order by days desc, first_day
limit 5
```

## Results into charts

`--out` puts a result in a variable instead of showing it. Its `rows` are
plain objects, ready for a chart.

```sql
%%sql --out monthly
select month(date) as month, round(avg(precipitation) * 30, 1) as rain_mm
from seattle
group by month
order by month
```

```ts
ganymede.chart({
  title: "Seattle: average rain per month (mm)",
  width: 520,
  height: 200,
  data: { values: monthly.rows },
  mark: { type: "bar", color: "#4f7cac" },
  encoding: {
    x: { field: "month", type: "ordinal", title: "Month", axis: { labelAngle: 0 } },
    y: { field: "rain_mm", type: "quantitative", title: null },
  },
});
```

## SQL inside TypeScript

`ganymede.sql` runs the same SQL from a TypeScript cell, as a tagged
template. Use it where code decides what to ask. Here a control does: run the
cell, then change the weather or the number of days.

```ts
const wettest = await ganymede.controls.interact(
  ({ weather, limit }) => ganymede.sql`
    select date, precipitation as rain_mm, temp_max as high, wind
    from seattle
    where weather = ${weather}
    order by precipitation desc, date
    limit ${limit}`,
  {
    weather: ganymede.controls.dropdown({ label: "Weather", options: ["rain", "snow", "drizzle", "fog", "sun"] }),
    limit: ganymede.controls.slider({ label: "Days", min: 1, max: 20, value: 5 }),
  },
);
```

## Clean up

Closing the database frees its memory. Restarting the kernel does the
same.

```ts
await ganymede.sql.close();
```
