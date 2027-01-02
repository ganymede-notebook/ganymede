## 2027-01-01, Windows paths in the keys of a published dropdown value (#1638)

A dropdown whose saved value matches none of its options shows the value as
JSON. Its keys were redacted in the JSON text, where a backslash is doubled,
so `C:\Users\tom` in a key stayed on the page. Each key and value is now
redacted before it is quoted. The text is written out directly, not from a
redacted object, so that two keys redacted to one name both show.

A table output's cell that holds an object or a list had the same leak, in
its keys and its values, and is written the same way.

The notebook copy a page carries for its Download button kept every object
key as it was, on any system, so both values were still in the page's
source. Keys are redacted there too. The copy is a JSON object, where two
keys can't share a name: one that would become another's gets a number, as
`~/a (2)`.
