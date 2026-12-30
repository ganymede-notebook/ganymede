## 2026-12-30, The Mac toolbar's title gives way (#1561)

- **Cause:** the toolbar's title could take up to 320 points in any window.
  In a narrow window with a long kernel chip, the chip, Run and the
  Share, More and Inspector group went into the overflow menu.
- **Fix:** the title's width now depends on the detail column's width, the
  sidebar, the chip's words and the buttons that come and go
  (`ToolbarTitleWidth`). It stays between 80 and 320 points. Pointing at a
  cut title shows all of it.
- **How it was found:** a Mac UI test failed now and then. Its results
  showed only the title and the overflow button in the toolbar. The title
  held random digits, and the runs with the wider ones failed.
