"""Ganymede's kernel protocols for Python.

``params()`` reads a run's parameters, ``result()`` publishes a named
result, ``table()`` shows a table that pages through the kernel,
``host()`` asks the Ganymede server for other notebooks, and ``device()``
asks the app showing the notebook for the device's features. The
protocols are specified in Ganymede's ``docs/kernel-protocols.md``.
"""

from ._device import Device, DeviceError, device
from ._host import Host, HostError, host
from ._params import params
from ._results import result
from ._tables import Table, table

__all__ = [
    "Device",
    "DeviceError",
    "Host",
    "HostError",
    "Table",
    "device",
    "host",
    "params",
    "result",
    "table",
]
