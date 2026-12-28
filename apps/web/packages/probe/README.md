# The probe package

> [!NOTE]
> **Unreleased.** Available only from a build of `main` (HEAD), not in
> the latest release.

`probe` helps you explore and document an HTTP API in a TypeScript notebook:
a card for each call, a client made from an OpenAPI description, a form to send
an operation, a table of the fields that really came back, and a search through a
nested value. It also tries several inputs to one operation, runs named checks,
and compares answers with the description. It hides credentials in what it shows.
The guide is [Explore and document an API](../../docs/probe.md).

It is one file with no dependencies, [`src/mod.ts`](src/mod.ts), and is not
published to npm yet.

| Kernel                         | Import                                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| In the apps and in the browser | `import * as probe from "npm:@ganymede-notebook/probe";`                                                                         |
| Deno                           | `import * as probe from "https://raw.githubusercontent.com/ganymede-notebook/ganymede/main/apps/web/packages/probe/src/mod.ts";` |
| Node and Bun                   | Save `src/mod.ts` beside the notebook as `probe.ts`, then `import * as probe from "./probe.ts";`                                 |

In `apps/web`, `npx vitest run packages/probe` runs the unit tests, and
`node scripts/probe-kernels.mjs` runs it on the Node, Deno and Bun kernels.
