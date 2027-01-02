# Device

In the Ganymede apps, TypeScript cells can use the device they run on
through a global named `device`: the clipboard, haptics, dialogs, files,
photos, maps, the calendar, secrets and more. The app answers each call from
Swift.

This notebook has no saved outputs, because the answers depend on your
device. Run the cells one at a time: several open a dialog or a picker.

`device` exists in the kernel the app runs itself, "TypeScript
(cdp-kernel)" (on the Mac, "TypeScript (cdp-kernel, in app)"). Kernels on
a server can ask for the methods that need no permission. Everywhere else
it is `undefined`, so each cell checks first. The
[Device API page](https://github.com/ganymede-notebook/ganymede/blob/main/apps/web/docs/device.md)
lists every method and where it works.

## What this device offers

`device.info()` says which platform this is and which methods the app
answers. `device.has(method)` checks one.

```ts no-run
if (typeof device === "undefined") {
  console.log("No device here: open this notebook in the Ganymede app and pick its TypeScript kernel.");
} else {
  const info = await device.info();
  ganymede.md`**${info.platform}** ${info.osVersion}, Ganymede ${info.appVersion}${info.model ? `, ${info.model}` : ""}

${info.battery ? `Battery ${Math.round((info.battery.level ?? 0) * 100)}%${info.battery.charging ? ", charging" : ""}. ` : ""}${info.darkMode ? "Dark mode. " : ""}Locale ${info.locale ?? "unknown"}.

Methods: ${info.capabilities.map(c => `\`${c}\``).join(", ")}`;
}
```

A helper for the cells below: run `use` only where the method works, and
say so where it doesn't.

```ts no-run
async function where<T>(method: string, use: () => Promise<T>): Promise<T | string> {
  if (typeof device === "undefined") return "No device here.";
  if (!device.has(method)) return `This device doesn't offer ${method}.`;
  return use();
}
```

Some calls ask you first. This one also says so when the answer was no.

```ts no-run
async function asking<T>(method: string, use: () => Promise<T>): Promise<T | string> {
  try {
    return await where(method, use);
  } catch (e) {
    if ((e as { code?: string }).code === "denied") return `${method} was not allowed.`;
    throw e;
  }
}
```

## Clipboard

Copy text from a cell, then read it back. On iPhone and iPad, reading can
show the system's paste prompt.

```ts no-run
await where("clipboard.writeText", () => device.clipboard.writeText(`Copied from a notebook at ${new Date().toLocaleTimeString()}`));
await where("clipboard.readText", () => device.clipboard.readText());
```

A chart from a cell can go to the clipboard as an image, ready to paste
into another app.

```ts no-run
const canvas = new OffscreenCanvas(240, 120);
const g = canvas.getContext("2d")!;
[38, 72, 55, 90, 64].forEach((v, i) => {
  g.fillStyle = `hsl(${200 + i * 15} 50% 50%)`;
  g.fillRect(10 + i * 46, 120 - v, 36, v);
});
const png = await canvas.convertToBlob({ type: "image/png" });
await where("clipboard.writeImage", () => device.clipboard.writeImage(png));
```

## Dialogs

Native alerts, confirmations, text prompts, action sheets and date pickers.
Dismissing one is not an error: it returns `null` or `false`.

```ts no-run
const name = await where("ui.prompt", () => device.ui.prompt("What should the greeting say?", { title: "Greeting", placeholder: "Your name" }));
typeof name === "string" && name ? `Hello, ${name}!` : name;
```

```ts no-run
const choice = await where("ui.actionSheet", () =>
  device.ui.actionSheet("Pick a moon", ["Io", "Europa", "Ganymede", "Callisto"], { cancel: "None" }));
choice;
```

```ts no-run
await where("ui.pickDate", () => device.ui.pickDate({ mode: "date", title: "Pick a day" }));
```

## Haptics

Only iPhones have a Taptic Engine, so on an iPad or a Mac this cell says
so instead.

```ts no-run
await where("haptics.impact", async () => {
  for (const style of ["light", "medium", "heavy"] as const) {
    await device.haptics.impact(style);
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  await device.haptics.notification("success");
  return "Felt that?";
});
```

## Sound

A sound made in the cell: a WAV file of a short chord, generated sample by
sample.

```ts no-run
function wav(frequencies: number[], seconds = 1.2, rate = 44100) {
  const n = Math.floor(seconds * rate);
  const data = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (at: number, s: string) => [...s].forEach((c, i) => data.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); data.setUint32(4, 36 + n * 2, true); text(8, "WAVEfmt ");
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
  data.setUint32(24, rate, true); data.setUint32(28, rate * 2, true); data.setUint16(32, 2, true); data.setUint16(34, 16, true);
  text(36, "data"); data.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const envelope = Math.min(1, t * 20) * Math.exp(-3 * t);
    const v = frequencies.reduce((sum, f) => sum + Math.sin(2 * Math.PI * f * t), 0) / frequencies.length;
    data.setInt16(44 + i * 2, v * envelope * 0.8 * 32767, true);
  }
  return new Uint8Array(data.buffer);
}
await where("sound.play", () => device.sound.play(wav([261.63, 329.63, 392.0])));
```

## Files and photos

Pick files or photos; they come in by value, as `File`s. Here, a picked
text or CSV file's first lines.

```ts no-run
const files = await where("files.pick", () => device.files.pick({ types: ["text/plain", "text/csv"] }));
if (Array.isArray(files) && files[0]) {
  const lines = (await files[0].text()).split("\n").slice(0, 5);
  ganymede.md`**${files[0].name}**, ${files[0].size.toLocaleString("en-US")} bytes\n\n\`\`\`\n${lines.join("\n")}\n\`\`\``;
} else files;
```

```ts no-run
const photos = await where("photos.pick", () => device.photos.pick({ limit: 1 }));
if (Array.isArray(photos) && photos[0]) {
  const bitmap = await createImageBitmap(photos[0]);
  const scale = Math.min(1, 480 / bitmap.width);
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  ganymede.image(new Uint8Array(await blob.arrayBuffer()));
} else photos;
```

Or take one now. The first call asks whether this notebook may use the camera; a
Mac has none here.

```ts no-run
const shot = await asking("camera.capture", () => device.camera.capture());
shot instanceof Uint8Array ? ganymede.image(shot) : shot;
```

## Text and codes in a picture

The device reads the text in a picture itself: nothing leaves it. Pick a
photo of a sign, a receipt or a page.

```ts no-run
const pictures = await where("photos.pick", () => device.photos.pick({ limit: 1 }));
const reading = Array.isArray(pictures) && pictures[0]
  ? await where("vision.recognizeText", () => device.vision.recognizeText(pictures[0]))
  : pictures;
typeof reading === "object" && "blocks" in reading
  ? ganymede.table(reading.blocks.map(b => ({ text: b.text, confidence: Number(b.confidence.toFixed(2)) })), { title: "Text in the picture" })
  : reading;
```

QR codes and barcodes in the same picture:

```ts no-run
const codes = Array.isArray(pictures) && pictures[0]
  ? await where("vision.barcodes", () => device.vision.barcodes(pictures[0]))
  : pictures;
codes;
```

## Save a file

Save something the notebook made, with the system's save panel or document
picker:

```ts no-run
const report = `moon,radius_km\nIo,1821.6\nEuropa,1560.8\nGanymede,2634.1\nCallisto,2410.3\n`;
await where("files.export", () => device.files.export(new TextEncoder().encode(report), { name: "moons.csv" }));
```

## Share and open

The share sheet, and links in Safari or in the app.

```ts no-run
await where("share", () => device.share({ text: "Notebooks on my phone, with no server.", url: "https://ganymede-notebook.com" }));
```

```ts no-run
await where("openURL", () => device.openURL("https://en.wikipedia.org/wiki/Ganymede_(moon)", { inApp: true }));
```

## Places

Apple Maps finds places and how long it takes to get there. It needs the
network, and no permission: it uses only the places that you give it.

```ts no-run
const powells = { latitude: 45.5231, longitude: -122.6813 };
const cafes = await where("maps.search", () => device.maps.search("coffee", { near: { ...powells, radiusMeters: 1500 }, limit: 5 }));
if (Array.isArray(cafes)) {
  const rows = [];
  for (const place of cafes) {
    const walk = await device.maps.travelTime(powells, place, { transport: "walking" });
    rows.push({ name: place.name, address: place.address, walk_min: Math.round(walk.expectedTravelTimeSeconds / 60) });
  }
  ganymede.table(rows, { title: "Coffee near Powell's Books, Portland" });
} else cafes;
```

## Calls that ask first

Location, notifications, the calendar, reminders, motion and secrets are yours
to give, as the camera was. The first call asks you, for this notebook only, and
**Settings › Device** lists your answers.

Where you are, to the nearest block, and what is there:

```ts no-run
await asking("location.current", async () => {
  const fix = await device.location.current({ accuracy: "block" });
  const [here] = await device.location.reverseGeocode(fix);
  return [here?.city, here?.region, here?.country].filter(Boolean).join(", ") || "Somewhere without a name.";
});
```

A notification, which arrives even if you close the notebook:

```ts no-run
await asking("notifications.schedule", async () => {
  await device.notifications.schedule("Sent from a cell.", { title: "Ganymede", delay: 10 });
  return "Look for it in 10 seconds.";
});
```

The next seven days of your calendar. The output is saved in the notebook, so
clear it before you share this one.

```ts no-run
const week = await asking("calendar.events", () =>
  device.calendar.events({ start: new Date(), end: new Date(Date.now() + 7 * 86_400_000) }));
Array.isArray(week) ? ganymede.table(week, { title: "The next 7 days", columns: ["start", "end", "title"] }) : week;
```

A reminder in your default list, due tomorrow:

```ts no-run
await asking("reminders.add", async () => {
  const day = new Date(Date.now() + 86_400_000);
  const due = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(n => String(n).padStart(2, "0")).join("-");
  await device.reminders.add({ title: "Look at Jupiter's moons", due });
  return "Added. It is in the Reminders app.";
});
```

The motion sensors of an iPhone or iPad. Run the cell and shake the device for
five seconds:

```ts no-run
const shakes = await asking("motion.watch", async () => {
  const samples: { second: number; g: number }[] = [];
  for await (const { userAcceleration: a } of device.motion.watch({ interval: 0.05 })) {
    samples.push({ second: samples.length * 0.05, g: Math.hypot(a.x, a.y, a.z) });
    if (samples.length === 100) break;
  }
  return samples;
});
Array.isArray(shakes)
  ? ganymede.chart({
      title: "How hard you shook it (g)",
      width: 480,
      height: 180,
      data: { values: shakes },
      mark: "line",
      encoding: { x: { field: "second", type: "quantitative", title: "Seconds" }, y: { field: "g", type: "quantitative", title: null } },
    })
  : shakes;
```

## A widget for the Home Screen

A cell can publish a few lines and a small chart to a widget on the Home Screen,
the Lock Screen or the Mac's desktop. It needs no permission, but it is off until
you turn on **Settings › Device › Notebook Widgets**. This feature is experimental.

```ts no-run
await where("widget.update", async () => {
  try {
    await device.widget.update("moon", {
      title: "Ganymede",
      rows: [{ label: "Orbit", value: 7.2, unit: "days" }, { label: "Radius", value: 2634, unit: "km" }],
      tint: "orange",
      sparkline: Array.from({ length: 40 }, (_, i) => Math.sin(i / 3)),
    });
    return "Published.";
  } catch (e) {
    if ((e as { code?: string }).code !== "unavailable") throw e;
    return "Turn on Settings › Device › Notebook Widgets, then run this cell again.";
  }
});
```

Then add the Ganymede widget as you would any other, and choose this notebook and
`moon` when you edit it.

## Secrets

A key for an API belongs in the keychain, not in a cell. `device.secrets.get`
asks whether this notebook may read one, by name. If you haven't saved it
yet, the same prompt takes it.

```ts no-run
await asking("secrets.get", async () => {
  const key = await device.secrets.get("example-api");
  // Use the key here, in a request. Don't print it: outputs are saved.
  return key === null ? "No secret has that name." : `Got a key of ${key.length} characters.`;
});
```

If you saved one to try this, **Settings › Device › Secrets** deletes it.
