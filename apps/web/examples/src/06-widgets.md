# Widgets

A widget is a control in a cell's output that stays connected to the
kernel: move a slider and code in the kernel runs; change a value in the
kernel and the control follows.

`ganymede.controls` has the usual controls ready. For anything else,
`ganymede.widget` takes a view that you write.

Ganymede draws each view in a sandboxed frame, so a widget can't reach the
app. The saved widgets below show their last state; run the cells to bring
them to life.

## A control

```ts
const radius = ganymede.controls.slider({ label: "Radius (km)", min: 500, max: 3000, step: 10, value: 1820 });
radius;
```

A later cell reads its value, and can set it:

```ts
radius.set("value", 2630);
radius.get("value");
```

`on` runs code in the kernel when the value changes. Here it updates another
output. Run the cell, then drag the slider above.

```ts
const volume = (km: number) => ganymede.md`A moon of ${km} km radius holds **${((4 / 3) * Math.PI * km ** 3 / 1e9).toFixed(1)} billion km³**.`;
await ganymede.display(volume(radius.get("value") as number), { display_id: "volume" });
radius.on("change:value", km => ganymede.display(volume(km as number), { display_id: "volume", update: true }));
```

## Controls for a function

`interact` takes a function and its controls. It shows the controls, then
what the function returns, and calls it again when one changes. This one
draws the curve of a toy spirograph, with each kind of control.

```ts
function spirograph(teeth: number, pen: number) {
  // A wheel rolling inside a ring of 96 teeth; the pen sits part of the way out.
  const ring = 96, r = ring - teeth;
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const turns = teeth / gcd(ring, teeth);
  const points: string[] = [];
  for (let i = 0; i <= turns * 180; i++) {
    const t = (i / 180) * 2 * Math.PI;
    const x = r * Math.cos(t) + teeth * pen * Math.cos((r / teeth) * t);
    const y = r * Math.sin(t) - teeth * pen * Math.sin((r / teeth) * t);
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return points.join(" ");
}
const escapeXml = (s: string) => s.replace(/[&<>]/g, c => `&#${c.charCodeAt(0)};`);

const drawing = await ganymede.controls.interact(
  ({ teeth, pen, color, filled, title }) => ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="350" viewBox="-100 -100 200 219" font-family="system-ui">
    <polyline points="${spirograph(teeth, pen)}" stroke="${color}" stroke-width="0.7" fill="${filled ? color : "none"}" fill-opacity="0.2" fill-rule="evenodd"/>
    <text y="114" text-anchor="middle" font-size="9" fill="currentColor">${escapeXml(title)}</text>
  </svg>`,
  {
    teeth: ganymede.controls.dropdown({ label: "Wheel", options: [30, 36, 40, 45, 52, 63, 75].map(n => ({ label: `${n} teeth`, value: n })), value: 52 }),
    pen: ganymede.controls.slider({ label: "Pen", min: 0.1, max: 1, step: 0.05, value: 0.8 }),
    color: ganymede.controls.color({ label: "Color", value: "#4f7cac" }),
    filled: ganymede.controls.checkbox({ label: "Filled", value: true }),
    title: ganymede.controls.text({ label: "Title", value: "A wheel in a ring" }),
  },
);
```

If the function throws, its error shows in place of the result. If a control
moves while it runs, it runs once more afterwards with the latest values.

That is all most notebooks need. The rest of this one is for building a control that
`ganymede.controls` doesn't have, and takes some JavaScript for web pages.

## A view of your own

`ganymede.widget` makes a widget in the [anywidget](https://anywidget.dev)
format: the view is a small JavaScript module, and the kernel and every view
of it share a state object.

The view is a module whose `render({ model, el })` draws into `el`. A click
changes the model and `save_changes()` sends it to the kernel.

```ts
const counter = ganymede.widget({
  esm: `export default {
    render({ model, el }) {
      const button = document.createElement("button");
      const update = () => { button.textContent = "Clicked " + model.get("count") + " times"; };
      button.onclick = () => {
        model.set("count", model.get("count") + 1);
        model.save_changes();
      };
      model.on("change:count", update);
      update();
      el.append(button);
    },
  };`,
  css: `button { font: inherit; padding: 6px 14px; border-radius: 8px; border: 1px solid #4f7cac; background: #4f7cac22; cursor: pointer; }`,
  state: { count: 0 },
});
counter;
```

The kernel reads the count after a few clicks, and can set it too:

```ts
counter.set("count", 10);
counter.get("count");
```

### The kernel reacts

A slider sets a planet's orbit; a listener in the kernel works out its
period with Kepler's third law and sends it back for the view to show.

```ts
const orbit = ganymede.widget({
  esm: `export default {
    render({ model, el }) {
      const slider = Object.assign(document.createElement("input"), { type: "range", min: "0.2", max: "40", step: "0.1" });
      const label = document.createElement("div");
      const update = () => {
        slider.value = model.get("au");
        label.textContent = model.get("au") + " AU from the Sun: one orbit takes " + model.get("years") + " years";
      };
      slider.oninput = () => { model.set("au", slider.valueAsNumber); model.save_changes(); };
      model.on("change", update);
      update();
      el.append(slider, label);
    },
  };`,
  state: { au: 5.2, years: 11.86 },
});

orbit.on("change:au", au => {
  orbit.set("years", Number((Number(au) ** 1.5).toFixed(2)));
});
orbit;
```

### A chart the kernel redraws

The view sends the chosen seed with `model.send`; the kernel draws a new
SVG and sets it in the state, and the view shows it. The work happens in
the kernel, the view stays small.

```ts
function walk(seed: number, steps = 400) {
  let x = 0, s = seed;
  const points: string[] = [];
  for (let i = 0; i < steps; i++) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    x += s / 2 ** 31 - 0.5;
    points.push(`${(i * 600) / steps},${(100 - x * 6).toFixed(1)}`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"><polyline points="${points.join(" ")}" fill="none" stroke="#e3974a" stroke-width="1.5"/></svg>`;
}

const chart = ganymede.widget({
  esm: `export default {
    render({ model, el }) {
      const button = document.createElement("button");
      button.textContent = "New walk";
      const figure = document.createElement("div");
      const update = () => { figure.innerHTML = model.get("svg"); };
      button.onclick = () => model.send({ seed: Math.floor(Math.random() * 1e6) });
      model.on("change:svg", update);
      update();
      el.append(button, figure);
    },
  };`,
  state: { svg: walk(1) },
});
chart.on("msg:custom", content => chart.set("svg", walk((content as { seed: number }).seed)));
chart;
```

### One model, several views

Display the same widget again and both views stay in step: move either
slider.

```ts
orbit;
```

### Binary data

State can hold bytes. Here the kernel draws a picture as SVG and sets its
bytes; the view shows them as an image and asks for a new hue.

```ts
async function swatch(hue: number) {
  const stripes = Array.from({ length: 24 }, (_, i) =>
    `<rect x="${i * 10}" width="10" height="80" fill="hsl(${hue + i * 4} 60% ${30 + i * 2}%)"/>`);
  return new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80">${stripes.join("")}</svg>`);
}

const palette = ganymede.widget({
  esm: `export default {
    render({ model, el }) {
      const img = document.createElement("img");
      const slider = Object.assign(document.createElement("input"), { type: "range", min: "0", max: "360" });
      const update = () => {
        const svg = model.get("svg");
        img.src = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
        slider.value = model.get("hue");
      };
      slider.onchange = () => { model.set("hue", slider.valueAsNumber); model.save_changes(); };
      model.on("change:svg", update);
      update();
      el.append(img, document.createElement("br"), slider);
    },
  };`,
  state: { hue: 200, svg: await swatch(200) },
});
palette.on("change:hue", async hue => palette.set("svg", await swatch(Number(hue))));
palette;
```
