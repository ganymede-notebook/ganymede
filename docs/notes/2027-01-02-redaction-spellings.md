## 2027-01-02, Redaction reads paths and tokens that are spelled another way (#1671)

A published page and its notebook copy now redact `\/` and `\u00e9`
escapes, `%2F`, Windows paths in any ASCII case, shares and `file:` URLs
written with forward slashes or a host, numbers, and paths that a cursor
move or an unfinished terminal title hid. A root given with a trailing
slash no longer misses the files under it. The server resolves its own
roots, so that never reached its pages.

- A spelling is read as a decoded copy of the text, searched with the
  same boundary rules, and the original bytes are replaced. No reading
  replaces the plain search, so one that reads too much loses nothing.
- On the page, cursor moves are read before the escape sequences are
  removed. After that, `/home/tom`, a move and `main` is one word.
- This changes the rule of #1655: `\\n/home/tom` is now redacted, since a
  repr of JSON doubles the backslash of `\n`. Shares keep the old rule,
  as `\\temp\\server\\share` is more likely a longer path.

Left as they are:

- Two spellings at once: a color inside an escaped or percent-encoded
  path, or text encoded twice (`%252F`).
- `+` for a space, `\u{e9}`, HTML entities and base64.
- A Windows path whose non-ASCII letters differ in case.
- A longer name that goes on with an escape, such as
  `/home/tom\u0079`, is still redacted up to the backslash, as a
  backslash can be a Windows separator.

The readings cost time on large output that is full of their trigger
characters: 5 MB of `%2` takes about 0.7 s to publish (0.08 s before),
of `\` 0.5 s (0.13 s), of colored lines 0.44 s (0.21 s).
