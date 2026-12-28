## 2026-12-28, Kernels on a machine that signs in by password (#1276)

`gateway_password` (config file or embedding JSON only) lets the gateway
run kernels on a `jupyter_server` that asks for a password, and the Apple
apps offer such a remote under **Where Kernels Run**, unless its URL has a
user name, which the gateway refuses. The mount's sign-in
moved to `ganymede-gateway`'s `login` module, which both use.

Learned:

- The gateway retries its kernelspecs every 15 seconds, so the mount's 10
  second wait after a refusal would send a wrong password for ever. A
  clear no (the login form again, or 401 or 403) is final for a `Gateway`;
  anything else is tried again.
- Scrubbing a password out of the whole error would mangle our own
  "refused the password" when the password is a common word, so it is taken
  out of what the other server says, where that is read.
- Tornado quotes a cookie value with a `=` in it, and an echo of it may be
  unquoted or encoded again. So with a password only a JSON body's
  `message` is repeated, scrubbed in each of those forms.
- A test can end a real `jupyter_server`'s sessions by starting it again on
  the same port with a new runtime dir, which gives a new cookie secret.

The config file is one more place a password could be printed from: the
TOML crates' errors quote the source line, and serde's repeat a value of
the wrong type. `Config::from_toml` now returns its own `ParseError`, with
the line, the column and what is wrong, and neither of the two. This
covers `gateway_token` and the other secrets too, at the price of the
quoted line for every other mistake.

A gateway's login runs in a task of its own. A client that disconnects
drops its request, and with it a login's answer, so a wrong password would
have been sent again.
