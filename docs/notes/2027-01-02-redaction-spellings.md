## 2027-01-02, Redaction reads paths and tokens that are spelled another way (#1671)

A published page and its notebook copy now redact `\/`, `\u00e9`,
`\ ` and `\'` escapes, `%2F`, Windows paths in any ASCII case, shares and `file:`,
`smb:` and `cifs:` URLs written with forward slashes or a host, numbers,
and paths that a cursor move or an unfinished terminal title hid.

Two faults in the server's roots are fixed too. A root given with a
trailing slash did reach its pages: `--root-dir /x/notes/` and
`--mount M=/x/notes/` published `/x/notes/a.csv`, as only the spelling
with the slash was searched for. A relative root was searched for as
typed, so `--root-dir notes` rewrote the word "notes". Roots are now made
absolute and trimmed; an absolute one is also searched for as typed, as
`$HOME` may hold a doubled slash.

- A spelling is read as a decoded copy of the text, searched with the
  same boundary rules, and the original bytes are replaced. No reading
  replaces the plain search, so one that reads too much loses nothing.
- An even number of escapes' worth of backslashes starts no escape. In
  `D:\\2024`, `\202` is not octal.
- On the page, cursor moves are read before the escape sequences are
  removed. After that, `/home/tom`, a move and `main` is one word. Screen
  switches, scrolling, inserted lines and resets end a name the same way.
- A terminal title (OSC) that doesn't end on its own line counts as
  unfinished: a BEL far below would otherwise hide all the text between.
  The reading where it does end there is searched too.
- All readings of a path are tried before the next, shorter path, on the
  page too. Otherwise the home directory matches inside the root.
- This changes the rule of #1655: `\\n/home/tom` is now redacted, since a
  repr of JSON doubles the backslash of `\n`. Shares keep the old rule,
  as `\\temp\\server\\share` is more likely a longer path.

Left as they are:

- Two spellings at once: a color inside an escaped or percent-encoded
  path, or text encoded twice (`%252F`).
- A share address with a user name, `smb://tom@server/users`.
- A number written as a float (`12345678.0`) or a negative one.
- `+` for a space, `\u{e9}`, HTML entities and base64.
- A Windows path whose non-ASCII letters differ in case.
- A longer name that goes on with an escape, such as
  `/home/tom\u0079`, is still redacted up to the backslash, as a
  backslash can be a Windows separator.

The readings cost time on large output that is full of their trigger
characters: 5 MB of `%2` takes about 0.7 s to publish (0.08 s before),
of `\` 0.5 s (0.13 s), of colored lines 0.44 s (0.21 s).
