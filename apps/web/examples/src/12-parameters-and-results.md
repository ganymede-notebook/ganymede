# Parameters and Results

Any notebook can take values from whatever starts it, and give back results
by name. It stays a notebook that you read and run by hand.

## Parameters

`ganymede.params` holds the values a run was given. Take them with defaults,
so the notebook also works when you run it yourself.

```ts
const { amount = 10_000, rate = 4.5, years = 10 } = ganymede.params as { amount?: number; rate?: number; years?: number };
ganymede.md`Borrow **${amount.toLocaleString("en-US")}** at **${rate}%** for **${years} years**.`;
```

## The work

An ordinary cell: what a loan costs each month, and what is left to pay after
each year.

```ts
const monthly = rate / 100 / 12;
const payment = monthly ? (amount * monthly) / (1 - (1 + monthly) ** (-12 * years)) : amount / (12 * years);
const schedule = [];
let left = amount, interest = 0;
for (let month = 1; month <= 12 * years; month++) {
  const due = left * monthly;
  interest += due;
  left -= payment - due;
  if (month % 12 === 0) schedule.push({ year: month / 12, left: Math.abs(Number(left.toFixed(2))), interest_paid: Number(interest.toFixed(2)) });
}
ganymede.table(schedule, { title: "What is left after each year" });
```

## Results

`ganymede.result` publishes a value under a name. It shows here as a line of
text, and whatever ran the notebook reads it without parsing the page.

```ts
ganymede.result("payment", Number(payment.toFixed(2)));
ganymede.result("total_interest", Number(interest.toFixed(2)));
```

## Run it with other values

From a terminal, with the `ganymede` command:

```sh
ganymede execute "12 Parameters and Results.ipynb" --kernel cdp-node -p amount=25000 -p years=5 --results
```

The app's own kernel runs only in the app, so this names one that you
[install](https://ganymede-notebook.com/docs/install). The command prints one
line of JSON for the notebook, with its results by name. Shortcuts' **Run
Notebook** action, `ganymede://run` links and other notebooks can pass
parameters too.
[Notebooks as programs](https://ganymede-notebook.com/docs/programs) has each
way.

## Ask the server

Where a Ganymede server runs the kernel, a cell can ask it about notebooks.
`ganymede.host()` is `null` where there is none, such as in plain Jupyter.
These cells have no saved output, since the answer depends on where you run
them.

A notebook may always read itself. Here, its own headings:

```ts no-run
const host = await ganymede.host();
if (!host) {
  console.log("No Ganymede server answers here.");
} else {
  const { notebook } = await host.notebooks.read({ path: host.notebook });
  const text = (source: string | string[]) => (Array.isArray(source) ? source.join("") : source);
  ganymede.table(notebook.cells
    .filter((cell: any) => cell.cell_type === "markdown")
    .flatMap((cell: any) => text(cell.source).match(/^#+ .+$/gm) ?? [])
    .map((heading: string) => ({ level: heading.match(/^#+/)![0].length, heading: heading.replace(/^#+ /, "") })));
}
```

By default a notebook may also read the other notebooks in the server's
folder. This lists the ones beside it, by their titles:

```ts no-run
if (host?.has("notebooks.list")) {
  const dir = host.notebook.split("/").slice(0, -1).join("/");
  const entries = await host.notebooks.list({ dir });
  ganymede.table(entries.filter(e => e.type === "notebook"), { columns: ["path", "title", "kernel", "modified"] });
} else {
  console.log("No Ganymede server answers here.");
}
```

Running another notebook needs a grant that you give on the server. With one,
`host.notebooks.run({ path, params })` starts it in a fresh kernel and answers
its named results.
