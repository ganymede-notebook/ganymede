## 2027-01-02, shortcut search by a modifier's name (#1687)

- Names were read as modifiers only when a `+` followed, so on a Mac, iPad or
  iPhone `option` alone found nothing, and `cmd+option` emptied the list until
  the next `+`.
- Modifiers' names alone now find every key that has them all, with others
  between: `cmd+option` finds `⌥⇧⌘K`. The word as typed still matches too.
- The read-only list uses the same matching.
