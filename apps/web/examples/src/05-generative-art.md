# Generative Art

Pictures from rules and randomness. A seeded random number generator makes
every run of a cell draw the same picture; change the seed for another.
Cells draw on a canvas and show it as an image, or build SVG as text.

## A first drawing

Thirty squares, one inside the other, each turned a little more than the last.
Change `4` to another angle and run the cell again.

```ts
const squares = Array.from({ length: 30 }, (_, i) =>
  `<rect x="-100" y="-100" width="200" height="200" transform="rotate(${i * 4}) scale(${(0.93 ** i).toFixed(3)})"/>`);
ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="-145 -145 290 290">
  <g fill="none" stroke="#2a9d8f" stroke-width="1.2" vector-effect="non-scaling-stroke">${squares.join("")}</g>
</svg>`;
```

## Seeded randomness

`Math.random()` can't be seeded. Mulberry32 is a small generator that can:
the same seed gives the same sequence. The rest of this cell sets up a canvas
for the pictures further down; you can skip over it.

```ts
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// In the apps, an OffscreenCanvas: a canvas that needs no page. Node and Bun
// have none, and Deno's draws no 2D, so there @napi-rs/canvas draws instead.
const offscreen = typeof OffscreenCanvas === "function" && new OffscreenCanvas(1, 1).getContext("2d") !== null;
const napi = offscreen ? undefined : await import("npm:@napi-rs/canvas@1.1.0");

/** A canvas to draw on, with a 2D context. */
function makeCanvas(width: number, height: number): OffscreenCanvas {
  return offscreen ? new OffscreenCanvas(width, height) : (napi!.createCanvas(width, height) as any);
}

/** The canvas as image output: PNG, or JPEG for a busy picture, which it keeps smaller. */
async function show(canvas: OffscreenCanvas, type: "image/png" | "image/jpeg" = "image/png") {
  const bytes = offscreen
    ? new Uint8Array(await (await canvas.convertToBlob({ type, quality: 0.85 })).arrayBuffer())
    : await (canvas as any).encode(type === "image/png" ? "png" : "jpeg", 85);
  return ganymede.image(bytes);
}

const random = rng(42);
Array.from({ length: 5 }, () => random().toFixed(3));
```

## Truchet tiles

Each square gets one of two quarter-circle tiles, at random. The arcs join
across tiles into long winding paths.

```ts
function truchet(seed: number, n = 16, size = 32, color = "#e3974a") {
  const random = rng(seed);
  const paths: string[] = [];
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const x = col * size, y = row * size, h = size / 2;
      paths.push(random() < 0.5
        ? `M${x + h},${y} A${h},${h} 0 0 1 ${x},${y + h} M${x + size},${y + h} A${h},${h} 0 0 0 ${x + h},${y + size}`
        : `M${x + h},${y} A${h},${h} 0 0 0 ${x + size},${y + h} M${x},${y + h} A${h},${h} 0 0 1 ${x + h},${y + size}`);
    }
  }
  const side = n * size;
  return ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}">
    <rect width="${side}" height="${side}" fill="#1d2433"/>
    <path d="${paths.join(" ")}" fill="none" stroke="${color}" stroke-width="${size / 6}" stroke-linecap="round"/>
  </svg>`;
}
truchet(7);
```

Controls make it quicker to look for a picture you like. Run the cell, then
move the sliders.

```ts
const tiles = await ganymede.controls.interact(
  ({ seed, across, color }) => truchet(seed, across, 512 / across, color),
  {
    seed: ganymede.controls.slider({ label: "Seed", min: 1, max: 200, value: 8 }),
    across: ganymede.controls.slider({ label: "Tiles across", min: 4, max: 32, value: 12 }),
    color: ganymede.controls.color({ label: "Color", value: "#2a9d8f" }),
  },
);
```

## A flow field

Simplex noise gives smooth randomness: nearby points get similar values.
Read as an angle at each point, it is a field of directions. Thousands of
particles follow it, each leaving a faint line.

```ts
import { createNoise2D } from "npm:simplex-noise@4";

async function flowField(seed: number, { width = 720, height = 480, particles = 3000, steps = 120 } = {}) {
  const random = rng(seed);
  const noise = createNoise2D(random);
  const canvas = makeCanvas(width, height);
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#0f1420";
  g.fillRect(0, 0, width, height);
  g.lineWidth = 0.6;
  for (let i = 0; i < particles; i++) {
    let x = random() * width, y = random() * height;
    const hue = 180 + (x / width) * 160;
    g.strokeStyle = `hsla(${hue}, 70%, 65%, 0.18)`;
    g.beginPath();
    g.moveTo(x, y);
    for (let s = 0; s < steps; s++) {
      const angle = noise(x / 260, y / 260) * Math.PI * 2;
      x += Math.cos(angle) * 2;
      y += Math.sin(angle) * 2;
      if (x < 0 || x > width || y < 0 || y > height) break;
      g.lineTo(x, y);
    }
    g.stroke();
  }
  return show(canvas, "image/jpeg");
}
await flowField(2026);
```

## Circle packing

Circles grow at random points until they would touch a neighbour. The
cell tries a few thousand points and keeps what fits.

```ts
function pack(seed: number, width = 720, height = 360, tries = 6000) {
  const random = rng(seed);
  const circles: { x: number; y: number; r: number }[] = [];
  for (let i = 0; i < tries; i++) {
    const x = random() * width, y = random() * height;
    let r = Math.min(x, y, width - x, height - y, 60);
    for (const c of circles) r = Math.min(r, Math.hypot(c.x - x, c.y - y) - c.r - 2);
    if (r > 2) circles.push({ x, y, r });
  }
  const palette = ["#264653", "#2a9d8f", "#e9c46a", "#f4a261", "#e76f51"];
  return ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    ${circles.map(c => `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${c.r.toFixed(1)}" fill="${palette[Math.floor(random() * palette.length)]}"/>`).join("")}
  </svg>`;
}
pack(11);
```

## A landscape in 3D

[three.js](https://threejs.org) draws 3D scenes with WebGL. Here, a block for each
square of a grid, as high as the noise says. It needs a canvas with WebGL, which
the apps' kernel has; on Node, Deno and Bun the cell only says so.

```ts
import * as THREE from "npm:three@0.170.0";

async function landscape(seed: number, n = 48, width = 720, height = 420) {
  const noise = createNoise2D(rng(seed));
  const canvas = new OffscreenCanvas(width, height);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(width, height, false);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#10182a");
  scene.add(new THREE.AmbientLight("#9fb4d8", 1.1));
  const sun = new THREE.DirectionalLight("#ffe2b8", 2.6);
  sun.position.set(-3, 4, 1);
  scene.add(sun);

  const blocks = new THREE.InstancedMesh(new THREE.BoxGeometry(0.92, 1, 0.92), new THREE.MeshLambertMaterial(), n * n);
  const colors = ["#1d4e6b", "#2a9d8f", "#8ab17d", "#e9c46a", "#f4f1e8"].map(c => new THREE.Color(c));
  for (let i = 0; i < n * n; i++) {
    const x = (i % n) - n / 2, z = Math.floor(i / n) - n / 2;
    const h = Math.max(0.12, (noise(x / 18, z / 18) + noise(x / 7, z / 7) / 3 + 0.5) / 1.8);
    blocks.setMatrixAt(i, new THREE.Matrix4().makeScale(1, h * 12, 1).setPosition(x, h * 6, z));
    blocks.setColorAt(i, colors[Math.min(4, Math.floor(h * 5))]);
  }
  scene.add(blocks);

  const camera = new THREE.PerspectiveCamera(32, width / height, 1, 300);
  camera.position.set(53, 45, 53);
  camera.lookAt(0, 0, 0);
  renderer.render(scene, camera);
  const picture = await show(canvas, "image/jpeg");
  renderer.dispose();
  return picture;
}
const webgl = offscreen && new OffscreenCanvas(1, 1).getContext("webgl2") !== null;
webgl ? await landscape(5) : "No WebGL in this kernel.";
```

## Animation

Updating one output in place, frame by frame, animates it. This harmonograph
traces two decaying pendulums; the saved output is its last frame. Run the
cell to watch it draw, and interrupt the kernel to stop it early.

```ts
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const size = 420;
const canvas = makeCanvas(size, size);
const g = canvas.getContext("2d")!;
g.fillStyle = "#fbf8f1";
g.fillRect(0, 0, size, size);
g.strokeStyle = "rgba(38, 70, 83, 0.55)";
g.lineWidth = 0.7;
const f1 = 2.01, f2 = 3, p1 = Math.PI / 16, p2 = 0, decay = 0.0016;
let t = 0;
const point = (t: number) => {
  const d = Math.exp(-decay * t * 100);
  return [
    size / 2 + 180 * d * Math.sin(f1 * t + p1),
    size / 2 + 180 * d * Math.sin(f2 * t + p2) * Math.cos(t / 40),
  ];
};
await ganymede.display(await show(canvas), { display_id: "harmonograph" });
for (let frame = 0; frame < 40; frame++) {
  g.beginPath();
  g.moveTo(...(point(t) as [number, number]));
  for (let i = 0; i < 300; i++) {
    t += 0.02;
    g.lineTo(...(point(t) as [number, number]));
  }
  g.stroke();
  await ganymede.display(await show(canvas), { display_id: "harmonograph", update: true });
  await sleep(50);
}
```

## Your turn

Change a seed, a palette or a constant and run the cell again. Every
function here takes its seed as an argument, so `pack(12)` or
`flowField(1)` draws something new, and any of them can go in `interact`.
