## 2026-12-27, a form to try an API (#1356)

`api.form(op, options)` in `packages/probe` makes a widget with a field for
each parameter and credential, and shows the reply's card below it. A new
example, Document an API, uses it with the National Weather Service API. The
guide is [probe.md](../probe.md#send-it-from-a-form).

Choices made while building it:

- What is typed goes to the kernel in a custom message. The widget's state is
  saved in the notebook, so it holds only the fields, the starting values that
  hiding leaves as they are, and the answer's card.
- A Send carries the count of answers the view has seen. The kernel takes one
  only when that is current, so one that waited in its queue behind another is
  dropped.
- A header or query parameter that a description names as an API key is a
  credential by its name from the moment `openApi` reads the description, like
  `Authorization`: every place that hides by name hides it, a key shorter than 6
  characters too. The names last as long as the module. Only the `Api` of that
  description refuses to send it to another origin: a name from one API must
  not stop calls to another. `openApi` picks the headers for the description's
  own request by the built-in names, so that running it twice sends the same. Fields of an answer don't use
  them. `User-Agent` is left out: the National Weather Service's description
  names it as a key, but it is no secret.
- A list is typed with commas unless that would change it: a list of objects,
  or one that starts with an object, a list or an item with a comma, is JSON.
  A parameter with more than one type is plain text.
- JupyterLab keeps the browser from sending a form on Enter, so the view does it.
- The bundle has `text/html` beside the widget view, so a published page, an
  untrusted notebook and a kernel without widgets show the fields.
- The example is skipped by `examples-kernels.mjs` until the package is on npm.

The form ran in JupyterLab 4 with anywidget on cdp-node: a typed token and
Enter sent the request, and the token was in neither the card nor the saved
notebook (2026-12-27).
