## 2027-01-02, Paths and tokens that redaction missed on a published page (#1655)

A published page replaces the server's root, the home folder and tokens.
Some ways of writing them got through.

Python's repr and JSON double a Windows path's backslashes. A run of
backslashes now matches a run at least as long. Inside a path it also
matches forward slashes, as in `file:///C:/Users/tom`.

In a repr, an escape is written out: `\n`, `\x00`, or a color code such as
`\x1b[32m`. One just before a path or token no longer makes it part of a
longer name. An escape whose own backslash is doubled, as in a repr of
JSON, is left alone: it can't be told from a path.

Colored text in the notebook copy is matched on what a terminal would show.
The escape sequences stay. The text is then searched as it is too, for the
URL of a terminal link. `ESC ( B`, which `tput sgr0` prints, is now one
sequence, so it no longer leaves a `B` that joins the text beside it.

The kernel's display name, the "Journal kept by" names, the language name,
a table column's type and the MIME types of a left-out output were drawn
without redaction.

In the notebook copy, a table's columns are now renamed together: the field,
the primary key and every row's key get the same name. So two columns that
redact to one name keep their own values, and a row keyed by a name that
isn't a string is redacted.

Markdown export applies no redaction at all, since it writes the notebook's
own file for its owner, and this change leaves it so.
