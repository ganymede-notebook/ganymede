## 2026-12-28, `ui` and `lab` on one port (#1452)

`ganymede lab` on the port `ganymede ui` had used showed the web app: the
app's service worker answered every page load but a short list, so `/lab`
never reached the server, and nothing removed the worker. It now answers
only `/` and `/index.html`. Workers already installed can't be changed that
way, so a JupyterLab server answers `/sw.js`, which the browser fetches as
their update, with a worker that only unregisters; under a non-root
`base_url` it answers the origin's `/sw.js` too. The worker reloads no tab,
since one showing JupyterLab may hold unsaved edits. App tabs, `/lab` ones
included, reload through the app's own update handling, which now saves the
open notebooks first, or asks. A released app's tab still reloads by
itself.

`ganymede ui` also joined a running `lab` server and opened JupyterLab. It
now asks each candidate for `/` and joins one only if the answer is an HTML
page.
