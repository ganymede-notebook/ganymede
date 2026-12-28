## 2026-12-26, API guides: cases, checks and differences (#1356)

`packages/probe` has four more things: `api.cases` (several inputs to one
operation), `probe.check` (named tests, published as a named result),
`api.differences` (an answer against the description) and `api.coverage`. The
guide is [probe.md](../probe.md).

Choices made while building it:

- `cases` makes every request before it sends one, so that a missing path
  parameter, a credential for another origin, or a header or body that can't
  be sent sends nothing. A missing query
  parameter, header or body is sent that way. A call that got no answer is a
  row, and so is a case that its own signal ended. The cell's interrupt stops all the cases.
- Its rows are made once all have run, and `check` learns from every thrown
  message before it hides any name or reason, so that what a later one teaches
  is hidden in an earlier one.
- `check` takes only `true` as a pass, and awaits a value as well as a
  function's result. An interrupt stops it.
- `differences` walks the data itself and doesn't use `flatten`, which merges
  `allOf` parts and would drop one of two schemas for a field. It gathers all
  the schemas that apply to a value, and follows one `$ref` at a time, keeping
  what is beside each. A `oneOf` or `anyOf` branch is tried up to its first
  problem. The branches share one budget of values.
- Fields that nothing describes are looked for in a second walk, with a budget
  of its own as large, against every schema and branch together. So they are
  no reason for a branch not to fit, unless the branch has
  `additionalProperties: false`. A branch that says nothing of an object's
  fields, such as `{ "type": "object" }`, leaves it open.
- A schema with `patternProperties`, `if`, `dependentSchemas`, `not` or an
  unresolved `$ref` counts as open, and with `patternProperties` no field is
  compared with its `additionalProperties`. A response with no `content` has no
  schema to compare with. A schema that is closed and names no field, or that is
  `false`, allows nothing, and that is told.

Long secrets that start alike, as the tokens of one issuer do, were each
searched for in the whole text. 2,000 of them now take milliseconds: they are
looked up in order, as short ones are. In a text that repeats itself, those too
long to look up at each place where one may start get the full search.

Run against api.weather.gov, `cases` first said "Bad Request" for each of its
errors: that API puts the reason in `parameterErrors`. So a message that only
repeats the status gives way to the first problem in such a list, as FastAPI,
Laravel and JSON:API also send. The endpoint card also kept only the outermost
keywords beside a `$ref`; it now keeps those of each `$ref` in a chain, and the
outer ones win.
