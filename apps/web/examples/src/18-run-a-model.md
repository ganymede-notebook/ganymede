# Run a Model

A small machine learning model can run inside the notebook, with no account and
no key. This one turns a sentence into numbers that stand for its meaning, so
you can search notes by what they say instead of by the words in them.

The model is downloaded once, about 23 MB, from [Hugging Face](https://huggingface.co).
[Transformers.js](https://huggingface.co/docs/transformers.js), the library that runs
it, adds about 6 MB in the apps, and over 100 MB the first time on Node, Deno or
Bun. After that the work happens on your own device: the text you give it isn't
sent anywhere.

## Load the model

`feature-extraction` is the task, and `q8` asks for the small version of the
model, with its numbers rounded to 8 bits.

```ts
import { pipeline } from "npm:@huggingface/transformers@4";

const embed = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });

/** One row of 384 numbers per text, each row of length 1. */
async function vectors(texts: string[]): Promise<number[][]> {
  const result = await embed(texts, { pooling: "mean", normalize: true });
  return result.tolist();
}
const [first] = await vectors(["The ferry was late again."]);
`${first.length} numbers, starting ${first.slice(0, 4).map(n => n.toFixed(3)).join(", ")}`;
```

## Some notes

Made-up ones. Put your own here, one to a line.

```ts
const notes = `
The boiler makes a knocking sound when the heating comes on
Lemon cake: three eggs, and less sugar than it says
Dentist moved to Thursday at ten
The bike's back brake squeals in the rain
Tomatoes need tying up before the wind gets to them
Renew the passport by March
Soup for a cold evening: leeks, potatoes, a bay leaf
Left knee hurts after long runs downhill
The kitchen tap drips unless you turn it hard
Seeds to start indoors: basil, peppers, marigolds
Book the train to Lisbon while it is cheap
Slept badly, too much coffee after lunch
`.trim().split("\n");
const noteVectors = await vectors(notes);
noteVectors.length;
```

## Search by meaning

Texts with similar meanings get rows that point the same way. Multiply two rows
number by number and add it all up: 1 is the same meaning, near 0 is unrelated.

Type a question and press Enter. The notes don't have to share a word with it:
"What can I make for dinner?" finds the soup.

```ts
const closeness = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i], 0);

async function search(question: string) {
  const [asked] = await vectors([question]);
  return notes
    .map((note, i) => ({ note, closeness: Number(closeness(asked, noteVectors[i]).toFixed(2)) }))
    .sort((a, b) => b.closeness - a.closeness);
}

const finder = await ganymede.controls.interact(
  async ({ question }) => ganymede.table((await search(question)).slice(0, 3)),
  { question: ganymede.controls.text({ label: "Find", value: "Why was I so tired?" }) },
);
```

## See what it sees

Each row is a note and each column a question. The stronger the color, the closer
the two are. The best match is right each time here, and the second best shows how sure
to be: a closeness of 0.2 is often chance.

```ts
import * as Plot from "npm:@observablehq/plot@0.6";

const questions = ["What needs a plumber?", "What can I make for dinner?", "Which plants need care?", "I have an injury"];
const cells = (await Promise.all(questions.map(async question =>
  (await search(question)).map(found => ({ question, ...found }))))).flat();

ganymede.chart(Plot, {
  title: "How close each note is to each question",
  width: 680,
  height: 90 + 25 * notes.length,
  marginLeft: 310,
  marginTop: 60,
  x: { label: null, domain: questions, axis: "top", tickFormat: (question: string) => question.replace(/(\S.{6,}?) /g, "$1\n") },
  y: { label: null, domain: notes },
  color: { type: "linear", range: ["#4f7cac10", "#4f7cac"], domain: [0, 0.6], clamp: true },
  marks: [
    Plot.cell(cells, { x: "question", y: "note", fill: "closeness", inset: 1 }),
    Plot.text(cells, { x: "question", y: "note", text: d => d.closeness.toFixed(2), fill: "currentColor" }),
  ],
});
```

## What it gets wrong

The numbers say what a text is about, not whether it is true or which way it
leans. These two say opposite things, and the model finds them close.

```ts
const [love, hate, other] = await vectors(["I love this cafe", "I hate this cafe", "The train leaves at nine"]);
({ opposite: closeness(love, hate).toFixed(2), unrelated: closeness(love, other).toFixed(2) });
```

Short topics can miss too: "home repairs" finds the dentist before the tap. And the
model was trained on English. For other languages, use
`Xenova/paraphrase-multilingual-MiniLM-L12-v2`, which is about five times larger.

## Other models

The same `pipeline` function runs other tasks, each with its own kind of input. For
example, this says whether a text is positive or negative, with a model of 67 MB:

```ts no-run
const mood = await pipeline("sentiment-analysis", "Xenova/distilbert-base-uncased-finetuned-sst-2-english", { dtype: "q8" });
await mood(["What a lovely evening", "The soup was cold and so was the waiter"]);
```

There are models that turn speech into text, translate, and find things in pictures:
see the [list](https://huggingface.co/models?library=transformers.js). Look at the
size before you load one, and on a phone keep to small ones. A model stays in memory
until you run `await embed.dispose()` or restart the kernel.
