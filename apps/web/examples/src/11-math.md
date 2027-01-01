# Math

Formulas, algebra and surfaces in a notebook, with controls to try values.

## Write it

`ganymede.tex` shows TeX as math. A `${value}` goes into the formula as it
is.

```ts
const [a, b, c] = [2, -4, -6];
const roots = [1, -1].map(sign => (-b + sign * Math.sqrt(b * b - 4 * a * c)) / (2 * a));
ganymede.tex`x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a} = \frac{${-b} \pm \sqrt{${b * b - 4 * a * c}}}{${2 * a}} \quad\Rightarrow\quad x \in \{${roots.join(", ")}\}`;
```

In Markdown, math goes between dollar signs, in a line or on its own.

```ts
ganymede.md`The roots of $${a}x^2 ${b}x ${c}$ are where the curve crosses zero:

$$\\int_{${Math.min(...roots)}}^{${Math.max(...roots)}} (${a}x^2 ${b}x ${c})\\,dx < 0$$

The area between them lies below the axis.`;
```

## Let the computer do the algebra

[nerdamer](https://nerdamer.com) works with symbols: it differentiates,
integrates, expands and solves. Its expressions know their own TeX. One
method on what they share makes each of them show as math.

```ts
import nerdamer from "npm:nerdamer@2.1";

const shared = Object.getPrototypeOf(nerdamer("x"));
shared[ganymede.$display] = function () {
  return { "text/latex": `$$${this.toTeX()}$$`, "text/plain": this.toString() };
};
nerdamer("(x^2 + 1)^3 / x");
```

A derivative, with a label:

```ts
const f = "sin(x) * x^2";
ganymede.tex`\frac{d}{dx}\left(${nerdamer(f)}\right) = ${nerdamer.diff(f, "x")}`;
```

An integral, and the roots of a polynomial:

```ts
await ganymede.display(ganymede.tex`\int ${nerdamer("x * e^x")}\,dx = ${nerdamer("integrate(x * e^x, x)")} + C`);
await ganymede.display(ganymede.tex`${nerdamer("x^3 - 6x^2 + 11x - 6")} = 0 \quad\text{at}\quad x = ${nerdamer("solve(x^3 - 6x^2 + 11x - 6, x)")}`);
```

## Taylor polynomials

A smooth function looks like a polynomial near a point. The more terms, the
wider the match. Run the cell, then raise the degree.

```ts
import * as Plot from "npm:@observablehq/plot@0.6.17";

// Each function, and its nth derivative at 0.
const functions = {
  "sin x": { f: Math.sin, at0: (n: number) => [0, 1, 0, -1][n % 4] },
  "cos x": { f: Math.cos, at0: (n: number) => [1, 0, -1, 0][n % 4] },
  "exp x": { f: Math.exp, at0: () => 1 },
};
const xs = Array.from({ length: 241 }, (_, i) => -6 + i / 20);

function taylor(at0: (n: number) => number, degree: number, x: number) {
  let sum = 0, term = 1;
  for (let n = 0; n <= degree; n++) {
    sum += at0(n) * term;
    term *= x / (n + 1);
  }
  return sum;
}

const series = await ganymede.controls.interact(
  ({ name, degree }) => {
    const { f, at0 } = functions[name as keyof typeof functions];
    const inView = (y: number) => (Math.abs(y) <= 4 ? y : NaN);
    return ganymede.chart(Plot, {
      title: `${name} (grey) and its Taylor polynomial of degree ${degree}`,
      width: 600,
      height: 280,
      x: { label: "x" },
      y: { domain: [-4, 4], grid: true, label: null },
      marks: [
        Plot.ruleY([0]),
        Plot.line(xs, { x: x => x, y: x => inView(f(x)), stroke: "#888", strokeWidth: 4, strokeOpacity: 0.5 }),
        Plot.line(xs, { x: x => x, y: x => inView(taylor(at0, degree, x)), stroke: "#e3974a", strokeWidth: 2 }),
      ],
    });
  },
  {
    name: ganymede.controls.dropdown({ label: "Function", options: Object.keys(functions) }),
    degree: ganymede.controls.slider({ label: "Degree", min: 0, max: 15, value: 5 }),
  },
);
```

## A surface

A function of two variables is a surface. This one has two valleys with a
ridge between them. Drag it to turn it.

```ts
const height = (x: number, y: number) => x ** 4 / 4 - x ** 2 + 0.3 * x + y ** 2;
const steps = (from: number, to: number, n: number) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));
const gx = steps(-2, 2, 33), gy = steps(-1.5, 1.5, 25);
ganymede.chart({
  data: [{ type: "surface", x: gx, y: gy, z: gy.map(y => gx.map(x => Number(height(x, y).toFixed(3)))), colorscale: "Viridis", showscale: false }],
  layout: { title: { text: "x⁴/4 − x² + 0.3x + y²" }, height: 460 },
});
```

## Walk downhill

Gradient descent takes steps in the direction that falls fastest. Where it
starts decides which valley it ends in, and a step that is too long never
settles. The slider for the rate is logarithmic, since useful rates span
powers of ten.

```ts
function descend(x: number, y: number, rate: number, count: number) {
  const path = [{ x, y }];
  for (let i = 0; i < count; i++) {
    x -= rate * (x ** 3 - 2 * x + 0.3);
    y -= rate * 2 * y;
    path.push({ x, y });
    if (Math.abs(x) > 2 || Math.abs(y) > 1.5) break; // off the map
  }
  return path;
}

const descent = await ganymede.controls.interact(
  ({ start, rate, count }) => {
    const path = descend(start, 1.3, rate, count);
    const end = path.at(-1)!;
    return ganymede.chart(Plot, {
      title: `After ${path.length - 1} steps: height ${height(end.x, end.y).toFixed(3)}`,
      width: 600,
      height: 380,
      x: { domain: [-2, 2] },
      y: { domain: [-1.5, 1.5] },
      color: { scheme: "viridis" },
      marks: [
        Plot.contour({ x1: -2, x2: 2, y1: -1.5, y2: 1.5, fill: height, fillOpacity: 0.6, stroke: "#8888", thresholds: 14, pixelSize: 8 }),
        Plot.line(path, { x: "x", y: "y", stroke: "#e76f51", strokeWidth: 2, clip: true }),
        Plot.dot(path, { x: "x", y: "y", fill: "#e76f51", r: 3, clip: true }),
      ],
    });
  },
  {
    start: ganymede.controls.slider({ label: "Start x", min: -1.9, max: 1.9, step: 0.1, value: 0.4 }),
    rate: ganymede.controls.slider({ label: "Rate", min: 0.001, max: 1, scale: "log", value: 0.1 }),
    count: ganymede.controls.slider({ label: "Steps", min: 1, max: 100, value: 25 }),
  },
);
```
