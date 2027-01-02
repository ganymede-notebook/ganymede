## 2027-01-02, Redaction with terminal codes inside and after a name (#1696)

On a published page, `/home/tom` stayed when one cursor code sat inside it and
another ended it: redaction read either every code as a break or none. It now
also lets a match run through one code while another ends it. Scrolling down
(`CSI ^`) and left (`CSI @` with a space before the `@`) now end a name too.
A newline after a lone `ESC` or an unfinished `CSI` was dropped, which could
join two lines into one name; it now stays, as does any other character that
can't be part of the sequence.
