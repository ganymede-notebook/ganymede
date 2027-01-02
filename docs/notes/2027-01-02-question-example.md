## 2027-01-02, an example that answers a question (#1650)

The other examples each show a feature. **14 From Question to Answer** is a
whole piece of work: do Kyoto's cherry trees flower earlier now than in the
centuries before 1900? It sets the test first, checks the data, draws two charts, and
writes the conclusion from the variables.

- The data is Our World in Data's CSV, which answers with
  `Access-Control-Allow-Origin: *`, so the apps' kernel can read it.
- The test compares the latest average with those that ended before 1900, not
  with all earlier ones. Thirty-year averages that end a year apart share 29
  years, so one late spring would turn the answer around.
- A day of the year is a different date in a leap year. The table of single
  years counts from each row's own January 1.
- The line is broken where the 30 years have fewer than 10 records.
  Vega-Lite joins over missing years unless the parts have their own `detail`.
