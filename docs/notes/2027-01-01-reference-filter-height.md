## 2027-01-01, Reference filter keeps up with the text size (#1605)

- **Seen:** in one CI run on a Mac, the API Reference tab's Filter field stayed
  26 points tall for the six seconds the tab showed, at the largest text size,
  with its large text cut off. 120 other showings measured 48.
- **Cause:** the text took the large font, but SwiftUI kept the rounded
  `TextField`'s old height. Why it did isn't known.
- **Fix:** on the Mac the filter is `FindField`, Find's AppKit field, which
  reads its height from the field after the font is set. Tab switches and
  terminals still take the keyboard from it (`keepsKeyboard`).
- **Side effects:** at any text size the filter looks like the Find field, and
  Escape clears it.
