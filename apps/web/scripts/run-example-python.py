"""Runs a Python example's cells on ipykernel, for the outputs saved in it.

`examples.mjs --run` starts it. It reads the cells' sources as a JSON list on
stdin, with the data files in the current folder, and writes each cell's
outputs as a JSON list on stdout.
"""

import json
import sys

import nbformat
from nbclient import NotebookClient

nb = nbformat.v4.new_notebook(
    cells=[nbformat.v4.new_code_cell(source) for source in json.load(sys.stdin)]
)
NotebookClient(nb, kernel_name="python3", timeout=120, allow_errors=True).execute()
# As nbformat writes them to a file: text in lines.
written = json.loads(nbformat.writes(nb))
json.dump([cell["outputs"] for cell in written["cells"]], sys.stdout)
