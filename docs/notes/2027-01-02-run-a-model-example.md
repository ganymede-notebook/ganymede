## 2027-01-02, an example that runs a model (#1659)

**18 Run a Model** searches a dozen notes by meaning with Transformers.js 4 and
`all-MiniLM-L6-v2`, a 23 MB model that runs in the kernel.

- A sentiment model is three times larger and shows less: search by meaning
  is something a reader can use on notes of their own.
- Many single words work as well as a question, but some topics miss: "home
  repairs" finds the dentist. The example says so.
- The library is larger than the model on Node, Deno and Bun: its native
  runtime is a 115 MB download. In the apps it is 6 MB of WebAssembly.
- For other languages the example names a model whose scores are on the same
  scale. `multilingual-e5-small` scores everything near 0.8.
- Also tried: `gte-small` scores everything between 0.75 and 0.87, which is hard
  to read, and `bge-small-en` was no better on these notes.
- The notebook doesn't free the model in a cell: after Run All, the search box
  would stop working.
- Hugging Face answered 429 (too many requests) once from a shared address.
  The kernel checks run a failed example again after a wait.
- Run in Chromium, not in WebKit or the Mac, iPad or iPhone app.
