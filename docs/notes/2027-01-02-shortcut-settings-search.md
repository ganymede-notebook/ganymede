## 2027-01-02, search in the shortcut settings (#1681)

The view that changes shortcuts (Settings › Shortcuts in the apps, the sheet
in a browser) has a search field, with the matching the read-only list has.

- Searching by key and then removing that key took the row away before it
  could get a new one. A changed row now stays until the search changes.
- Reset All is hidden during a search: it also resets the rows the search hides.
- In the apps the list scrolls, not the page. The page's background is
  transparent there, so a field stuck over a scrolling page would show the
  rows through it.
- The palette's and both lists' fields are 16 pixels on a touch screen: iOS
  zooms the page when a smaller field takes the focus.
