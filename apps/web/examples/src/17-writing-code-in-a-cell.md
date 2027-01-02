# Writing Code in a Cell

A cell is a small code editor that knows the whole notebook. It marks mistakes
before you run anything, completes names, shows how to call a function, and
renames a variable in every cell at once. This notebook has something to try for
each.

The keys are for a Mac or a keyboard on an iPad; elsewhere ⌘ is Ctrl. On a touch
screen, the bar above the keyboard has Run, esc and tab. Run this cell first: the
rest use it.

```ts
type Trip = { to: string; km: number; hours: number };

/** Average speed in km/h. */
function speed(trip: Trip, decimals = 0): number {
  return Number((trip.km / trip.hours).toFixed(decimals));
}

const trips: Trip[] = [
  { to: "Kyoto", km: 476, hours: 2.25 },
  { to: "Nara", km: 513, hours: 3.1 },
  { to: "Nikko", km: 147, hours: 1.9 },
];
trips.map(t => `${t.to}: ${speed(t)} km/h`);
```

## Mistakes, before you run

Change `86` to `87` below and wait a moment: `hours` gets a red line, because it has
to be a number. Rest the pointer on it to read why. Change `"fast"` to `3` and the
line goes away.

```ts no-run
const next: Trip = { to: "Hakone", km: 86, hours: "fast" };
speed(next);
```

The marks are advice. A cell with one still runs, because types are removed
before the code runs; here you would get `NaN`.

## Complete a name, look one up

Type a dot at the end of the line and press **Tab** to list what a trip has. Pick
one and run the cell. The first list can take a moment; if none shows, press **Tab**
again.

```ts no-run
trips[0]
```

Type `(` after the name below. The function's signature shows over the cursor,
with the argument you are on marked and the comment written above it. Finish the
call with `trips[0], 1)` and run it. The first time, the signature may show only as
you type on.

```ts no-run
speed
```

For a closer look, put the cursor in any name and press **Shift-Tab**.

## Go to it, rename it

With the cursor in `speed` below, press **F12**, or ⌘-click it, to jump to where it
is declared. Press **F2** to rename it: its declaration and every use change, in all
the cells. Then run the first cell again, so the kernel knows the new name. The other
cells may mark it as a mistake: they run all the same, and the mark goes when you
next edit the cell. To take a rename back, rename it again.
Both are also in the Command Palette, which has no need of a function key.

```ts
const fastest = trips.reduce((a, b) => (speed(b) > speed(a) ? b : a));
`Fastest: ${fastest.to}, ${speed(fastest, 1)} km/h`;
```

## Change your mind

Edit a cell and run it again: a `const` or `function` may be declared again, here or
in another cell. Cells that ran before keep the old result until you run them again;
**Run All** brings them all up to date.

```ts
const places = trips.map(t => t.to);
places.join(", ");
```

```ts
const places = trips.filter(t => t.hours < 3).map(t => t.to);
places.join(", ");
```

**Variables** lists what the notebook has defined, with the values now. On the Mac and
iPad it is in the inspector, which the button at the right of the toolbar opens; in a
browser, choose **Show Variables** in the ⋯ menu. Click the arrow before a variable to look inside it.
The **ƒ** button adds the functions.

## HTML and CSS inside code

Text in an `html` template is colored as HTML, with its styles as CSS. On a new line
after `</style>`, type `ul>li*3` and press **Tab** to write out a list.

```ts
ganymede.html`<style>
  .trip { display: inline-block; margin: 4px; padding: 8px 12px; border: 1px solid #8888; border-radius: 8px; }
</style>
${trips.map(t => `<div class="trip"><b>${t.to}</b><br>${t.km} km</div>`).join("")}`;
```

## Data from outside

Types are checked while you write, so they say nothing about what arrives when the
code runs, such as a file or an answer from an API. [Zod](https://zod.dev) checks
that, and its message names the value that is wrong.

```ts
import { z } from "npm:zod@4";
const TripSchema = z.object({ to: z.string(), km: z.number().positive(), hours: z.number().positive() });
const received = JSON.parse('{ "to": "Hakone", "km": "86", "hours": 1.5 }');
const checked = TripSchema.safeParse(received);
checked.success ? checked.data : z.prettifyError(checked.error);
```

## When something goes wrong

An error names the line in your cell: `In[7]:3` is line 3 of the cell numbered 7.
Use `console.log` to see values on the way there.

```ts error
function nights(trip: Trip) {
  console.log("looking at", trip.to);
  return trip.hotel.nights;
}
nights(trips[1]);
```

A cell that never ends, such as `while (true) {}`, stops with **Interrupt** in the
toolbar. In the app's own kernel, stopping one that is busy like that also clears the
variables, and a notice offers **Restart & Run All**.

## The rest

- **⇧⌘P** opens the Command Palette, with every command.
- **⌥⌘/** lists the keyboard shortcuts.
- **API Reference** has everything `ganymede` and `device` offer, and works offline.
  It is in the Help menu or the Reference tab, and in a browser under the sidebar's
  file list.
