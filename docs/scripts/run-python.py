"""Runs the Python examples on the docs pages, for the outputs the site shows.

    uv run --with ./clients/python --with ipykernel --with nbclient --with pandas \\
        python docs/scripts/run-python.py

A page in docs/ or in apps/web/docs/ that names a notebook in a comment
(<!-- notebook: notebooks/name.ipynb -->) and marks blocks as ```python cell
gets that notebook: its cells are those blocks, run in order on ipykernel
with this tree's Python client. The site puts what each one showed after it
(withOutputs in fetch-cell-api.mjs), and fails to build when a block and
its cell differ. A page in apps/web/docs/ keeps its notebook in
docs/notebooks/ too, since any change under apps/web/ but a .md file starts
the apps' builds in CI.
"""

import re
from pathlib import Path

import nbformat
from nbclient import NotebookClient

ROOT = Path(__file__).resolve().parents[2]
MARKER = re.compile(r"^<!--\s*notebook:\s*(\S+\.ipynb)\s*-->", re.M)
CELL = re.compile(r"^```python cell\n(.*?)\n```$", re.M | re.S)


def main():
    for page in sorted([*ROOT.glob("docs/*.md"), *ROOT.glob("apps/web/docs/*.md")]):
        text = page.read_text(encoding="utf-8")
        marker, sources = MARKER.search(text), CELL.findall(text)
        if not sources:
            continue
        if not marker:
            raise SystemExit(f"{page}: has `python cell` blocks but names no notebook")
        nb = nbformat.v4.new_notebook()
        nb.metadata = {"kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}}
        nb.cells = [nbformat.v4.new_code_cell(s, id=f"cell-{i}") for i, s in enumerate(sources, 1)]
        NotebookClient(nb, kernel_name="python3", timeout=60, record_timing=False).execute()
        # It names the Python that ran it, which would change with each run.
        nb.metadata.pop("language_info", None)
        out = (page.parent / marker[1]).resolve()
        out.parent.mkdir(exist_ok=True)
        nbformat.write(nb, out)
        print(f"{out.relative_to(ROOT)}: {len(sources)} cells")


if __name__ == "__main__":
    main()
