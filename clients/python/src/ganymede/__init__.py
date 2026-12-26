"""Ganymede's kernel protocols for Python.

``params()`` reads a run's parameters, ``result()`` publishes a named
result, ``table()`` shows a table that pages through the kernel, and
``host()`` asks the Ganymede server for other notebooks. The
protocols are specified in Ganymede's ``docs/kernel-protocols.md``.
"""

from ._host import Host, HostError, host
from ._params import params
from ._results import result
from ._tables import Table, table

__all__ = ["Host", "HostError", "Table", "host", "params", "result", "table"]
