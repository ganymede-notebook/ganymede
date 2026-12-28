## 2026-12-28, Run the in-page DuckDB spec without the CDN (#1405)

`page-kernels.spec.ts` ("runs New Notebook from File on the in-page
kernel") sometimes failed in WebKit on Linux with "DuckDB's worker failed to
load: NetworkError: Load failed".

**Cause.** The spec was the only one that loaded DuckDB from jsDelivr
itself. jsDelivr answered some requests from the cloud container the suite
ran in with status 403 and an HTML page (7 of 50 with `curl`), which carries
`Cross-Origin-Resource-Policy: same-origin`, so WebKit refused to load it
as the worker's script. How long the run had lasted had nothing to do with
it: in the same kind of container the spec failed on its own too.

**Fix.** The spec serves DuckDB from the installed package, as the other
DuckDB specs do (`serveDuckdb`). The app isn't at fault: it reports the
failed load, and running the cell again starts a new worker.
