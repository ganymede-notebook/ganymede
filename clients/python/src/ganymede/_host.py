"""The client for a Ganymede server's host API, over ``ganymede.host.v1``.

The rules are "A host API for kernels" in Ganymede's ``docs/host-api.md``.
The API follows cdp-kernel's ``jupyter.host()``. This package loads after the
kernel starts, so it opens the comm itself, and also takes the server's own
open if that arrives once the target is registered.

What waiting for a reply takes is in ``_comm``, which the device client
shares.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import threading
from functools import partial
from typing import Any

import comm

from ._comm import data_of, lacks_subshells, take, wake
from ._comm import settle as _settle
from ._comm import wait as _wait

TARGET = "ganymede.host.v1"
_CODES = frozenset(
    {"unavailable", "denied", "cancelled", "timeout", "failed", "disconnected"}
)
# How long to wait before opening again after the server said ``taken``.
_RETRY = 0.05


class HostError(Exception):
    """A failed host call. ``code`` says why:

    ``unavailable`` (no such method, or a kernel without subshells),
    ``denied`` (not granted to this notebook), ``cancelled``, ``timeout``,
    ``failed`` (the server couldn't do it) or ``disconnected`` (the host comm
    closed).
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class _Link:
    """One host comm."""

    def __init__(self, channel: Any, ours: bool) -> None:
        self.comm = channel
        self.ours = ours  # This package opened it, not the server.
        self.host: Host | None = None
        self.closed = False
        # Call id -> the loop that waits, and its future.
        self.pending: dict[int, tuple[asyncio.AbstractEventLoop, asyncio.Future]] = {}


_lock = threading.RLock()
_link: _Link | None = None
# A comm this package opened went unanswered. Remembered, so later calls
# answer None at once, until a server opens the comm itself.
_no_server = False
# Whoever waits for a hello.
_waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Future]] = set()
_registered: Any = None
_ids = itertools.count()
_TAKEN = object()


async def host(*, timeout: float = 1.0) -> Host | None:
    """The Ganymede server that runs this kernel, or None when none answers.

    ``timeout`` is how long to wait, in seconds, for a server to answer. Once
    a wait goes unanswered, later calls return None at once.

    Raises HostError ``unavailable`` in an ipykernel without subshells, where
    a cell awaiting a reply would never get it.

    ::

        h = await ganymede.host()
        if h is not None:
            entries = await h.notebooks.list({"dir": "journal"})
    """
    global _link, _no_server
    _require_subshells()
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        waiter = (loop, loop.create_future())
        try:
            with _lock:
                _register_target()
                if _link is not None and _link.host is not None:
                    return _link.host
                if _no_server:
                    return None
                # Before the comm opens: an answer may arrive inside open().
                _waiters.add(waiter)
                if _link is None:
                    _open()
                mine = _link
            done = await _wait(waiter[1], max(0, deadline - loop.time()))
        finally:
            with _lock:
                _waiters.discard(waiter)
        if not done:
            with _lock:
                if _link is not None and _link.host is not None:
                    return _link.host
                # The last to give up on a comm this package opened closes it.
                if not _waiters and _link is mine and mine.ours:
                    _link, _no_server = None, True
                    mine.closed = True
                    mine.comm.close()
            return None
        result = waiter[1].result()
        if result is not _TAKEN:
            return result
        # The server still holds another comm, such as its own that this
        # kernel is about to close.
        if loop.time() >= deadline:
            return None
        await asyncio.sleep(_RETRY)


def _require_subshells() -> None:
    if lacks_subshells():
        raise HostError(
            "unavailable",
            "the host API needs kernel subshells, which this ipykernel doesn't have: "
            "install ipykernel 7 or later",
        )


def _register_target() -> None:
    global _registered
    manager = comm.get_comm_manager()
    if manager is not _registered:
        manager.register_target(TARGET, _opened)
        _registered = manager


def _open() -> None:
    """Opens a host comm, with its handlers set before the server can answer."""
    global _link
    channel = comm.create_comm(target_name=TARGET, primary=False)
    _adopt(channel, None, ours=True)
    try:
        channel.open()
    except BaseException:
        _link = None
        raise


def _opened(channel: Any, msg: Any) -> None:
    """The server opened the comm."""
    _adopt(channel, data_of(msg), ours=False)


def _adopt(channel: Any, data: Any, ours: bool) -> None:
    """Takes ``channel`` as the host comm, in place of any other."""
    global _link, _no_server
    with _lock:
        old = _link
        link = _link = _Link(channel, ours)
        if not ours:
            _no_server = False
        if old is not None:
            _end(old, "host comm replaced")
            old.comm.close()
        if data is not None:
            link.host = _host_of(link, data)
        take(channel, partial(_received, link), partial(_closed, link))
        if link.host is not None:
            wake(_waiters, link.host)


def _received(link: _Link, msg: Any) -> None:
    data = data_of(msg)
    with _lock:
        if "hello" in data:
            hello = _host_of(link, data["hello"])
            if hello is not None:
                link.host = hello
                if _link is link:
                    wake(_waiters, hello)
            return
        call = data.get("id")
        waiting = link.pending.pop(call, None) if isinstance(call, int) else None
    if waiting is None:
        return
    if "error" in data:
        error = data["error"] if isinstance(data["error"], dict) else {}
        code, message = error.get("code"), error.get("message")
        failure = HostError(
            code if isinstance(code, str) and code in _CODES else "failed",
            message if isinstance(message, str) else str(code),
        )
        _settle(*waiting, error=failure)
    else:
        _settle(*waiting, result=data.get("result"))


def _closed(link: _Link, msg: Any) -> None:
    global _link, _no_server
    reason = data_of(msg).get("error")
    with _lock:
        _end(link, f"host comm closed: {reason}" if isinstance(reason, str) else "host comm closed")
        if _link is not link:
            return
        _link = None
        if link.host is None:
            if reason == "taken":
                wake(_waiters, _TAKEN)
                return
            # Whoever was there closed the comm this package opened: no server.
            if link.ours:
                _no_server = True
        wake(_waiters, None)


def _end(link: _Link, message: str) -> None:
    """Marks ``link`` closed and fails its calls."""
    link.closed = True
    while link.pending:
        _, waiting = link.pending.popitem()
        _settle(*waiting, error=HostError("disconnected", message))


def _host_of(link: _Link, data: Any) -> Host | None:
    """The Host of a server's ``hello``, or None when ``data`` isn't one."""
    if not isinstance(data, dict) or not isinstance(data.get("protocol"), (int, float)):
        return None
    server, notebook, methods = data.get("server"), data.get("notebook"), data.get("methods")
    return Host(
        link,
        data["protocol"],
        server if isinstance(server, str) else "",
        notebook if isinstance(notebook, str) else None,
        tuple(m for m in methods if isinstance(m, str)) if isinstance(methods, list) else (),
    )


class Host:
    """The Ganymede server that runs this kernel, from ``ganymede.host()``.

    ``protocol`` is the host API's version, ``server`` the server's, and
    ``notebook`` this notebook's path under the server's root, or None.
    ``methods`` are the methods this notebook may call.

    Every call takes the method's parameters as a dict and returns what the
    server answered, as JSON. ``timeout``, in seconds, gives up on a call with
    HostError ``timeout``. Cancelling the awaiting task, as a cell interrupt
    does, cancels the call on the server.
    """

    def __init__(
        self,
        link: _Link,
        protocol: int,
        server: str,
        notebook: str | None,
        methods: tuple[str, ...],
    ) -> None:
        self._link = link
        self.protocol = protocol
        self.server = server
        self.notebook = notebook
        self.methods = methods
        self.notebooks = Notebooks(self)
        self.runs = Runs(self)
        self.self = OwnCells(self)

    def __repr__(self) -> str:
        return f"Host(server={self.server!r}, notebook={self.notebook!r})"

    def has(self, method: str) -> bool:
        """Whether this notebook may call ``method``."""
        return method in self.methods

    async def call(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Call a method by name."""
        link = self._link
        params = {} if params is None else params
        try:
            # As it goes on the socket: a lone surrogate has no UTF-8.
            message = {"method": method, "params": params}
            json.dumps(message, ensure_ascii=False, allow_nan=False).encode()
        except (TypeError, ValueError) as err:
            raise HostError("failed", f"cannot send {method}: {err}") from None
        loop = asyncio.get_running_loop()
        future = loop.create_future()
        with _lock:
            if link.closed:
                raise HostError("disconnected", "host comm closed")
            call = next(_ids)
            link.pending[call] = (loop, future)
        try:
            link.comm.send({"id": call, "method": method, "params": params})
        except Exception as err:
            link.pending.pop(call, None)
            raise HostError("failed", f"cannot send {method}: {err}") from err
        try:
            done = await _wait(future, timeout)
        except asyncio.CancelledError:
            _abandon(link, call, future)
            raise
        if not done:
            _abandon(link, call, future)
            raise HostError("timeout", f"{method} took more than {timeout} seconds")
        return future.result()


def _abandon(link: _Link, call: int, future: asyncio.Future) -> None:
    """Stops waiting for ``call``, and has the server stop it."""
    future.cancel()
    with _lock:
        # A closed link has no pending calls.
        if link.pending.pop(call, None) is not None:
            link.comm.send({"id": call, "cancel": True})


class Notebooks:
    """``h.notebooks``: notebooks under the server's root, as far as this
    notebook's grant reaches."""

    def __init__(self, host: Host) -> None:
        self._host = host

    async def list(
        self, params: dict[str, Any] | None = None, *, timeout: float | None = None
    ) -> Any:
        """The notebooks and folders in ``dir`` (default the root)."""
        return await self._host.call("notebooks.list", params, timeout=timeout)

    async def read(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """``{"notebook", "hashes"}`` for the notebook at ``path``."""
        return await self._host.call("notebooks.read", params, timeout=timeout)

    async def search(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """Cells that hold every word of ``query``. Also takes ``dir``,
        ``outputs``, ``cell_type`` and ``limit``."""
        return await self._host.call("notebooks.search", params, timeout=timeout)

    async def results(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """The named results of the notebook at ``path``."""
        return await self._host.call("notebooks.results", params, timeout=timeout)

    async def run(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """Run the notebook at ``path`` with ``params``, when granted. A
        ``timeout`` inside the dict is the run's own, on the server."""
        return await self._host.call("notebooks.run", params, timeout=timeout)


class Runs:
    """``h.runs``: records of past notebook runs, of the notebooks this
    notebook may read. Calls raise HostError ``unavailable`` on a server
    without them, or whose run record is off or can't be used."""

    def __init__(self, host: Host) -> None:
        self._host = host

    async def list(
        self, params: dict[str, Any] | None = None, *, timeout: float | None = None
    ) -> Any:
        """A page ``{"runs", "next"}``, newest first. Filters: ``path``,
        ``status``, ``caller``, ``since``, ``limit`` (default 50, at most
        500) and ``cursor``. Pass ``next`` back as ``cursor`` for older
        records; None means there are none."""
        return await self._host.call("runs.list", params, timeout=timeout)

    async def get(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """The record with ``id``, such as the ``run_id`` that
        ``notebooks.run`` answers with."""
        return await self._host.call("runs.get", params, timeout=timeout)


class OwnCells:
    """``h.self``: this notebook's own cells."""

    def __init__(self, host: Host) -> None:
        self._host = host

    async def add(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """Add a cell: ``cell_type``, ``source`` and optionally ``after``."""
        return await self._host.call("self.add", params, timeout=timeout)

    async def edit(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """Change cell ``id`` to ``source``, given its old ``source_hash``."""
        return await self._host.call("self.edit", params, timeout=timeout)

    async def delete(self, params: dict[str, Any], *, timeout: float | None = None) -> Any:
        """Delete cell ``id``, given its ``source_hash``."""
        return await self._host.call("self.delete", params, timeout=timeout)
