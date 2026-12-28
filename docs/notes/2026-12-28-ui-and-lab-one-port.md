## 2026-12-28, `ui` and `lab` on one port (#1452)

`ganymede lab` on the port `ganymede ui` had used showed the web app: the
app's service worker answered every page load but a short list, so `/lab`
never reached the server, and nothing removed the worker. It now answers
only `/` and `/index.html`. Workers already installed can't be changed that
way, so a JupyterLab server answers `/sw.js`, which the browser fetches as
their update, with a worker that unregisters and reloads the `/lab` tabs.
An app tab at `/` is reloaded too, by the app's own update handling, not by
that worker.

`ganymede ui` also joined a running `lab` server and opened JupyterLab. It
now asks each candidate for `/` and joins one only if the answer is an HTML
page.
