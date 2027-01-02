## 2027-01-02, the charts example for newcomers (#1643)

A review of the examples for newcomers found that Charts and Diagrams began
with its hardest chart: 23 lines of d3 that placed the axes by hand. Its text
also promised monthly averages over a chart of daily values.

- The first chart is now eight lines of Vega-Lite. A table at the top matches
  what someone wants to show to a kind of chart.
- New: bars with labels, a histogram, small multiples, a line with two series
  and a map. Penguin measurements join the Seattle weather, since bars and
  histograms need categories.
- The map counts airports in hexagons. One dot per airport would save about
  3,300 marks in the notebook; the hexagons keep the output to 156 KB. In all
  the notebook grew from 290 KB to about 750 KB, most of it the map and the two
  scatter plots.
- d3 moved to the end, for the chart no library has.
