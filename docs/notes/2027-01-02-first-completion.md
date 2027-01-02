## 2027-01-02, the first completion and signature while TypeScript loads (#1668)

The first request to a kernel starts the worker that loads TypeScript, and
cdp-kernel answers after 500 ms without waiting for it. The app now asks once
more when TypeScript is in, if the cursor is still there.

- A null signature means two things: the cursor isn't in a call, or the kernel
  can't tell yet. So the app probes with a call that always has a signature
  when TypeScript is loaded, and asks the real question again only once the
  probe is answered.
- A kernel that can never load TypeScript (offline) is polled for 30 seconds,
  once, and after that gets one probe for each later request.
- The kernel isn't changed to wait instead. JupyterLab gives completions one
  second, and shell requests would queue behind a waiting one.
