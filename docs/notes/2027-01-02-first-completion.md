## 2027-01-02, the first completion and signature while TypeScript loads (#1668)

The first request to a kernel starts the worker that loads TypeScript, and
cdp-kernel answers after 500 ms without waiting for it. The app now asks once
more when TypeScript is in, if the cursor is still there.

- A null signature means two things: the cursor isn't in a call, or the kernel
  can't tell yet. So the app probes with a question that always has an answer
  once TypeScript is loaded, and asks the real one again only after that.
- There are two probes, because completions come before signatures: cdp-kernel
  completes as soon as TypeScript is in, but answers no signature until the type
  packages are too, and never if they can't be installed. Tab probes with a
  completion that only TypeScript can type, signature help with a call.
- A call waits 30 seconds. Once one has run out, later ones of its kind probe
  once a request, until a probe is answered or the comm closes. A wait that was
  dropped counts for nothing: the worker can stop and start cold again.
- The kernel isn't changed to wait instead. JupyterLab gives completions one
  second, and shell requests would queue behind a waiting one.
