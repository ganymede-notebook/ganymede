## 2026-12-30, Rename and imports below a comment (#1556)

- A rename reads a cell's import statements to know whether the name is one
  that an `as` gives. A line after a backslash isn't one, as in
  `raise e \` / `from cause`; a backslash that ends a comment continues
  nothing, so an import right below it is read again.
