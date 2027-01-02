## 2027-01-02, The page's keys in the Mac app's tooltips (#1684)

Run Cell, Trust, Notebook Access and the agent's New are native controls,
but their keys are the page's. The page now tells the app what they are.

- Web: a `page-command-keys` message on the `appCommand` handler, with all
  four keys as a tooltip writes them (`keyLabel`, which `withKeys` uses
  too), `''` for none. It goes after the app's command list arrives and
  after a change. It is text, not a keystroke, since a page key can be a
  sequence, a function key or Shift Enter, which a menu can't take.
- Apple: `PageKeyStore` keeps them in memory, with Run Cell at `⇧↩` until
  the page reports. `PageTooltip` holds the four tooltips' words.
