"""The client for the app's device API, over ``ganymede.device.v1``.

The wire is in Ganymede's ``apps/web/packages/device/docs/protocol.md``, "Over
a Jupyter comm", and this follows that package's ``connectDevice``. The kernel
announces itself from the calling cell, the app showing the notebook opens a
calls comm back, and calls and replies go over it. Only the methods that need
no permission (``REMOTE_METHODS``) are offered. The app decides what a cell
may do and asks the person; this only sends.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import copy
import itertools
import json
import threading
import time
from datetime import date, datetime, timezone
from datetime import time as clock
from functools import partial
from typing import Any

import comm

from ._comm import data_of, lacks_subshells, settle, take, wait, wake

ANNOUNCE_TARGET = "ganymede.device.v1"
CALLS_TARGET = "ganymede.device.v1.calls"
# The rows of the device package's src/support.ts whose remote column isn't
# "no". A test reads that file and checks the two agree.
REMOTE_METHODS = frozenset(
    {
        "info",
        "clipboard.readText",
        "clipboard.writeText",
        "clipboard.readImage",
        "clipboard.writeImage",
        "haptics.impact",
        "haptics.notification",
        "haptics.selection",
        "openURL",
        "ui.alert",
        "ui.confirm",
        "ui.prompt",
        "ui.actionSheet",
        "ui.pickDate",
        "share",
        "preview",
        "files.pick",
        "files.export",
        "sound.play",
        "photos.pick",
    }
)
# The largest binary value one call carries, either way.
MAX_BINARY_BYTES = 16 * 1024 * 1024
# While calls are in flight, how often the app is pinged, and how many pings
# may go unanswered before it is taken as gone.
_PING = 5.0
_UNANSWERED = 2
# How long ``device()`` waits for an open link's app to say something after a
# ping. An app that has said something this recently isn't pinged.
_PROBE = 1.0
# After the app has gone and didn't answer again, how long calls fail at once.
_FAIL_FAST = 10.0
_CODES = frozenset(
    {"unavailable", "denied", "cancelled", "timeout", "failed", "disconnected"}
)


class DeviceError(Exception):
    """A failed device call. ``code`` says why:

    ``unavailable`` (no app answered, or it doesn't have the method),
    ``denied`` (the person or the system refused), ``cancelled``, ``timeout``,
    ``failed`` (such as an argument the method refuses; the message says what)
    or ``disconnected`` (the app went away).

    A person dismissing a dialog or a picker is not an error.
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class _Announce:
    """One announce, and who waits for the app to answer it."""

    def __init__(self, deadline: float) -> None:
        self.deadline = deadline
        self.channel: Any = None
        self.waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Future]] = set()


class _Probe:
    """One ping ``device()`` sent, and who waits for the app to say something."""

    def __init__(self, ends: float) -> None:
        self.ends = ends
        self.answered = False
        self.waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Future]] = set()


class _Link:
    """The kernel's end: at most one calls comm, shared by every Device."""

    def __init__(self) -> None:
        # How long a caller waits for an announce's answer, unless it says.
        self.timeout = 5.0
        self.channel: Any = None  # The calls comm, while it is open.
        self.hello: dict[str, Any] | None = None  # The last app's answer.
        self.announcing: _Announce | None = None
        self.failed_at = float("-inf")
        self.registered: Any = None
        # Call id -> the loop that waits, and its future.
        self.pending: dict[int, tuple[asyncio.AbstractEventLoop, asyncio.Future]] = {}
        self.ids = itertools.count(1)
        self.pings = itertools.count(1)
        self.pinged = 0.0  # When the last ping was due.
        self.unanswered = 0  # Pings since the app last said anything.
        self.heard = float("-inf")  # When it last did.
        self.probe: _Probe | None = None  # Unanswered so far.


_lock = threading.RLock()
_link = _Link()


async def device(*, timeout: float | None = None) -> Device:
    """The device that shows this notebook, through the Ganymede app.

    Announces the kernel and waits up to ``timeout`` seconds for the app to
    answer. It always returns a Device: with no app answering, ``available``
    is False, ``has()`` is False and every call raises DeviceError
    ``unavailable``. Run it from a cell: the app answers the cells it runs.
    Calling it again reuses the same link. An app can go without closing it,
    as a reloaded page does, so an open link with no calls waiting, whose app
    has said nothing for a second, is pinged first. With no answer within a
    second it is dropped and the kernel announces again, all within
    ``timeout``.

    The wait is shared: it is also how long a later call waits when it has to
    reconnect. It is 5 seconds to begin with, and changes only when
    ``timeout`` is given.

    Raises DeviceError ``unavailable`` in an ipykernel without subshells, where
    a cell awaiting the answer would never get it.

    ::

        device = await ganymede.device()
        if device.has("clipboard.readText"):
            text = await device.clipboard.read_text()
    """
    if lacks_subshells():
        raise DeviceError(
            "unavailable",
            "the device API needs kernel subshells, which this ipykernel doesn't have: "
            "install ipykernel 7 or later",
        )
    link = _link
    if timeout is not None:
        link.timeout = timeout
    allowed = link.timeout
    deadline = time.monotonic() + allowed
    try:
        await _probe(link, deadline)
        await _connect(link, deadline, allowed)
    except DeviceError as err:
        if err.code not in ("unavailable", "timeout"):
            raise
        return Device(None, {"platform": "none", "appVersion": "", "capabilities": []})
    return Device(link, link.hello)


def _remaining(deadline: float | None) -> float | None:
    return None if deadline is None else max(0, deadline - time.monotonic())


async def _probe(link: _Link, deadline: float) -> None:
    """Drops an open calls comm whose app says nothing when pinged.

    Callers share the ping, and only silence for all of ``_PROBE`` drops the
    link: raises ``timeout`` when the caller's ``deadline`` comes first. A
    link with calls waiting is left to their pings.
    """
    loop = asyncio.get_running_loop()
    waiter = (loop, loop.create_future())
    with _lock:
        channel, now = link.channel, time.monotonic()
        if channel is None or link.pending or now - link.heard < _PROBE:
            return
        probe = link.probe
        if probe is not None:
            probe.waiters.add(waiter)
        else:
            probe = link.probe = _Probe(now + _PROBE)
            # Before the ping: an answer may arrive inside the send.
            probe.waiters.add(waiter)
            if not _send(channel, {"ping": next(link.pings)}):
                _drop(link, channel)
                return
    try:
        await wait(waiter[1], _remaining(min(probe.ends, deadline)))
    finally:
        with _lock:
            probe.waiters.discard(waiter)
    with _lock:
        if probe.answered or link.channel is not channel or link.pending:
            return
        if deadline < probe.ends:
            raise DeviceError("timeout", "the app didn't answer a ping before the timeout")
        _drop(link, channel)


async def _connect(
    link: _Link, deadline: float | None = None, allowed: float | None = None
) -> None:
    """Returns once a calls comm is open.

    Raises ``unavailable`` when no app answers within ``allowed`` seconds
    (``link.timeout`` unless given), and
    ``timeout`` when the caller's ``deadline`` comes first. An announce is
    shared, but each caller waits only its own time: the last to stop
    waiting closes it.
    """
    loop = asyncio.get_running_loop()
    waiter = (loop, loop.create_future())
    until = time.monotonic() + (link.timeout if allowed is None else allowed)
    with _lock:
        manager = comm.get_comm_manager()
        if manager is not link.registered:
            manager.register_target(CALLS_TARGET, _accept)
            link.registered = manager
        if link.channel is not None:
            return
        announce = link.announcing
        if announce is not None and time.monotonic() >= announce.deadline:
            _withdraw(link, announce)
            announce = None
        if announce is None:
            announce = link.announcing = _Announce(until)
            # Before the comm opens: an answer may arrive inside the open.
            announce.waiters.add(waiter)
            try:
                # From this cell, so its parent header carries this session.
                announce.channel = comm.create_comm(
                    target_name=ANNOUNCE_TARGET, data={"protocol": 1}
                )
            except Exception as err:
                link.announcing = None
                raise DeviceError("failed", f"cannot announce: {err}") from err
            if link.announcing is not announce:  # Answered inside the open.
                announce.channel.close()
        else:
            announce.deadline = max(announce.deadline, until)
            announce.waiters.add(waiter)
    ends = until if deadline is None else min(until, deadline)
    try:
        done = await wait(waiter[1], _remaining(ends))
    finally:
        with _lock:
            announce.waiters.discard(waiter)
            if not announce.waiters and link.announcing is announce:
                _withdraw(link, announce)
    if done or link.channel is not None:
        return
    if ends < until:
        raise DeviceError("timeout", "no app answered before the call's timeout")
    raise DeviceError(
        "unavailable", "no app answered: this notebook isn't open in the Ganymede app"
    )


def _withdraw(link: _Link, announce: _Announce) -> None:
    """Gives up on ``announce``. JupyterLab may have closed its comm already."""
    link.announcing = None
    announce.channel.close()


def _accept(channel: Any, msg: Any) -> None:
    """The app opened a calls comm, on any thread."""
    hello = _hello_of(data_of(msg))
    if hello is None:
        channel.close(data={"error": "the calls comm's open needs the app's hello"})
        return
    with _lock:
        link = _link
        announce = link.announcing
        # Only an answer to our announce, and only the first: a second app
        # window, or one late after a timeout, is turned away. There is no
        # announce while a calls comm is open.
        if announce is None:
            channel.close(data={"error": "taken" if link.channel is not None else "not waiting"})
            return
        link.announcing = None
        link.channel, link.hello, link.unanswered = channel, hello, 0
        link.heard = time.monotonic()
        take(channel, partial(_received, link, channel), partial(_closed, link, channel))
        wake(announce.waiters, True)
        if announce.channel is not None:
            announce.channel.close()


def _hello_of(data: dict[str, Any]) -> dict[str, Any] | None:
    """The app's hello, cut to the remote subset, or None when it isn't one."""
    platform, capabilities = data.get("platform"), data.get("capabilities")
    if not isinstance(platform, str) or not isinstance(capabilities, list):
        return None
    version = data.get("appVersion")
    return {
        **data,
        "appVersion": version if isinstance(version, str) else "",
        "capabilities": [m for m in capabilities if isinstance(m, str) and m in REMOTE_METHODS],
    }


def _received(link: _Link, channel: Any, msg: Any) -> None:
    data = data_of(msg)
    with _lock:
        if link.channel is not channel:
            return
        link.unanswered, link.heard = 0, time.monotonic()
        if link.probe is not None:
            link.probe.answered = True
            wake(link.probe.waiters, True)
            link.probe = None
        call = data.get("id")
        waiting = link.pending.pop(call, None) if isinstance(call, int) else None
    if waiting is None:
        return
    error = data.get("error")
    if error is None:
        try:
            result = _decode(data.get("result"))
        except DeviceError as err:
            settle(*waiting, error=err)
        else:
            settle(*waiting, result=result)
        return
    code, message = (error.get("code"), error.get("message")) if isinstance(error, dict) else (None, error)
    settle(
        *waiting,
        error=DeviceError(
            code if isinstance(code, str) and code in _CODES else "failed",
            str(error if message is None else message),
        ),
    )


def _closed(link: _Link, channel: Any, msg: Any) -> None:
    _drop(link, channel)


def _drop(link: _Link, channel: Any) -> None:
    """The app is gone: forgets its comm and fails what it never answered."""
    with _lock:
        if link.channel is not channel:
            return
        link.channel = None
        link.failed_at = float("-inf")
        if link.probe is not None:
            wake(link.probe.waiters, False)
            link.probe = None
        while link.pending:
            _, waiting = link.pending.popitem()
            lost = DeviceError("disconnected", "the app went away; the next call reconnects")
            settle(*waiting, error=lost)
        try:
            channel.close()  # Does nothing when the app closed it.
        except Exception:
            # The socket is gone too. comm unregisters after it sends.
            with contextlib.suppress(Exception):
                comm.get_comm_manager().unregister_comm(channel)


def _send(channel: Any, data: dict[str, Any]) -> bool:
    try:
        channel.send(data)
    except Exception:
        return False
    return True


def _ping(link: _Link, channel: Any) -> None:
    """Pings the app when a ping is due, and drops a comm that has answered
    nothing for two: a frontend that is killed or suspended never closes its
    comms. Every waiting call runs this; one ping goes out each time."""
    with _lock:
        now = time.monotonic()
        if link.channel is not channel or now - link.pinged < _PING:
            return
        link.pinged = now
        if link.unanswered >= _UNANSWERED:
            _drop(link, channel)
            return
        link.unanswered += 1
        if not _send(channel, {"ping": next(link.pings)}):
            _drop(link, channel)


async def _reconnect(link: _Link, deadline: float | None) -> None:
    """Connects if needed, for a call."""
    if link.channel is not None:
        return
    linked_before = link.hello is not None
    # Gone a moment ago and no answer since: fail now rather than make every
    # call in a loop wait out another announce.
    if linked_before and time.monotonic() - link.failed_at < _FAIL_FAST:
        raise DeviceError("disconnected", "the app went away and hasn't answered since")
    try:
        await _connect(link, deadline)
    except DeviceError as err:
        if err.code != "unavailable":
            raise
        link.failed_at = time.monotonic()
        if linked_before:
            raise DeviceError(
                "disconnected", f"the app went away and didn't answer again ({err})"
            ) from None
        raise


async def _call(link: _Link, method: str, params: dict[str, Any], timeout: float | None) -> Any:
    deadline = None if timeout is None else time.monotonic() + timeout
    await _reconnect(link, deadline)
    # What the app answers now, which may differ from the hello the Device was
    # made with if a different app answered since.
    if method not in (link.hello or {}).get("capabilities", ()):
        raise DeviceError(
            "unavailable", f"{method} isn't available from this app over a remote kernel"
        )
    try:
        encoded = _encode(params)
        # As it goes on the socket: a lone surrogate has no UTF-8.
        json.dumps(encoded, ensure_ascii=False, allow_nan=False).encode()
    except (TypeError, ValueError, RecursionError) as err:
        raise DeviceError("failed", f"cannot send {method}: {err}") from None
    loop = asyncio.get_running_loop()
    future = loop.create_future()
    with _lock:
        channel = link.channel
        if channel is None:
            raise DeviceError("disconnected", "the app went away")
        if not link.pending:
            link.pinged, link.unanswered = time.monotonic(), 0
        call = next(link.ids)
        link.pending[call] = (loop, future)
        if not _send(channel, {"id": call, "method": method, "params": encoded}):
            _drop(link, channel)  # Which fails this call with the others.
    try:
        done = await wait(future, _remaining(deadline), partial(_ping, link, channel))
    except asyncio.CancelledError:
        _abandon(link, channel, call, future)
        raise
    if not done:
        _abandon(link, channel, call, future)
        raise DeviceError("timeout", f"{method} took more than {timeout} seconds")
    return future.result()


def _abandon(link: _Link, channel: Any, call: int, future: asyncio.Future) -> None:
    """Stops waiting for ``call``, and has the app stop it."""
    future.cancel()
    with _lock:
        # A dropped comm has no pending calls.
        if link.pending.pop(call, None) is not None:
            _send(channel, {"id": call, "cancel": True})


# Binary values: bytes here, ``{ "base64": ... }`` on the wire.


def _bytes(value: Any) -> bytes:
    """``value`` as bytes, checked to be bytes and within the limit."""
    if not isinstance(value, (bytes, bytearray, memoryview)):
        raise DeviceError("failed", "expected bytes, bytearray or memoryview")
    _check_size(value.nbytes if isinstance(value, memoryview) else len(value))
    return bytes(value)


def _check_size(size: int) -> None:
    if size > MAX_BINARY_BYTES:
        raise DeviceError(
            "failed",
            f"binary values are limited to {MAX_BINARY_BYTES} bytes; this one is {size}",
        )


def _encode(value: Any) -> Any:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"base64": base64.b64encode(_bytes(value)).decode("ascii")}
    if isinstance(value, (list, tuple)):
        return [_encode(item) for item in value]
    if isinstance(value, dict):
        return {key: _encode(item) for key, item in value.items()}
    return value


def _decode(value: Any) -> Any:
    if isinstance(value, list):
        return [_decode(item) for item in value]
    if not isinstance(value, dict):
        return value
    text = value.get("base64")
    if len(value) != 1 or not isinstance(text, str):
        return {key: _decode(item) for key, item in value.items()}
    padding = 2 if text.endswith("==") else 1 if text.endswith("=") else 0
    _check_size(len(text) * 3 // 4 - padding)
    try:
        return base64.b64decode(text, validate=True)
    except ValueError:
        raise DeviceError("failed", "the host sent malformed base64") from None


# Arguments, checked as the TypeScript package checks them.


def _given(**fields: Any) -> dict[str, Any]:
    """``fields`` without those that are None, so they aren't sent."""
    return {name: value for name, value in fields.items() if value is not None}


def _is_plain_name(name: Any) -> bool:
    """A name a file can be saved under as it is."""
    return (
        isinstance(name, str)
        and name.strip() != ""
        and name not in (".", "..")
        and not any(c in name for c in "/\\\0")
    )


def _named_files(method: str, files: Any) -> list[dict[str, Any]]:
    """Each file as ``{ name, data }``, with a total within the binary limit."""
    if not isinstance(files, (list, tuple)):
        raise DeviceError("failed", f"{method} takes a list of files")
    out, total = [], 0
    for file in files:
        name = file.get("name") if isinstance(file, dict) else None
        if not _is_plain_name(name):
            raise DeviceError("failed", f"{method}: each file needs a plain file name (no slashes)")
        data = _bytes(file.get("data"))
        total += len(data)
        if total > MAX_BINARY_BYTES:
            raise DeviceError(
                "failed", f"{method}: files together are limited to {MAX_BINARY_BYTES} bytes"
            )
        out.append({"name": name, "data": data})
    return out


def _picked_files(method: str, result: Any) -> list[dict[str, Any]]:
    """The app's ``[{ name, type, data }]``; anything else is no files."""
    if not isinstance(result, list):
        return []
    files = []
    for item in result:
        if not (
            isinstance(item, dict)
            and isinstance(item.get("name"), str)
            and isinstance(item.get("data"), bytes)
        ):
            raise DeviceError("failed", f"{method} answered a file it can't read")
        kind = item.get("type")
        files.append(
            {"name": item["name"], "type": kind if isinstance(kind, str) else "", "data": item["data"]}
        )
    return files


# Dates. As in TypeScript, where a Date is an instant: it goes out in UTC. The
# app answers with its own UTC offset, so a picked date or time is read from
# that, and a picked datetime is given in this kernel's time zone. A datetime
# with no time zone is this kernel's local time.

# The time of day a ``date`` stands for, as each of pick_date's options.
_OF_A_DATE = {"value": clock(12), "min": clock(0), "max": clock(23, 59, 59, 999000)}


def _instant(mode: str, option: str, value: Any, today: date) -> str | None:
    """``value`` as the ISO 8601 string the app reads, or None. In ``time``
    mode only the time of day counts, and it goes on ``today``."""
    if value is None:
        return None
    if mode == "date" and isinstance(value, date) and not isinstance(value, datetime):
        value = datetime.combine(value, _OF_A_DATE[option])
    elif not isinstance(value, datetime) and not (mode == "time" and isinstance(value, clock)):
        raise DeviceError("failed", f"pick_date: in mode {mode!r}, {option} takes a {mode}")
    try:
        if mode == "time":
            # One day for all three, or the app can't compare them.
            if isinstance(value, clock) and value.tzinfo is not None:
                value = datetime.combine(today, value)
            if isinstance(value, datetime):
                value = (value if value.tzinfo is None else value.astimezone()).time()
            value = datetime.combine(today, value)
        utc = value.astimezone(timezone.utc)
    except (ValueError, OverflowError, OSError):
        raise DeviceError("failed", f"pick_date: {option} is out of range") from None
    return utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _picked_date(mode: str, result: Any) -> datetime | date | clock | None:
    if not isinstance(result, str):
        return None
    try:
        picked = datetime.fromisoformat(result.replace("Z", "+00:00"))
        # A date or time is the one on the device, by the answer's own offset.
        # An older app answers ``Z``, which says nothing about where it is.
        if mode == "datetime" or result.endswith("Z"):
            picked = picked.astimezone()
    except (ValueError, OverflowError, OSError):
        raise DeviceError(
            "failed", f"ui.pickDate answered a date it can't read: {result}"
        ) from None
    if mode == "date":
        return picked.date()
    return picked.time() if mode == "time" else picked


class Device:
    """The device that shows this notebook, from ``ganymede.device()``.

    ``platform`` (``"macos"``, ``"ipados"``, ``"ios"``, ``"browser"``, or
    ``"none"`` when no app answered), ``app_version``, ``model``,
    ``os_version`` and ``capabilities``, the methods it answers, are the app's
    answer when this Device was made.

    A dismissed dialog or picker is its dismissed answer, not an error.
    ``timeout``, in seconds, gives up on a call with DeviceError ``timeout``.
    Cancelling the awaiting task, as a cell interrupt does, cancels the call
    in the app. Bytes are ``bytes``, at most 16 MiB a call, and a file is a
    dict ``{"name", "type", "data"}``.
    """

    def __init__(self, link: _Link | None, hello: dict[str, Any]) -> None:
        self._link = link
        self._hello = copy.deepcopy(hello)
        self.platform: str = hello["platform"]
        self.app_version: str = hello["appVersion"]
        model, system = hello.get("model"), hello.get("osVersion")
        self.model: str | None = model if isinstance(model, str) else None
        self.os_version: str | None = system if isinstance(system, str) else None
        self.capabilities: tuple[str, ...] = tuple(hello["capabilities"])
        self.clipboard = Clipboard(self)
        self.haptics = Haptics(self)
        self.ui = Dialogs(self)
        self.files = Files(self)
        self.photos = Photos(self)
        self.sound = Sound(self)

    def __repr__(self) -> str:
        return f"Device(platform={self.platform!r}, app_version={self.app_version!r})"

    @property
    def available(self) -> bool:
        """Whether an app answered."""
        return self._link is not None

    def has(self, method: str) -> bool:
        """Whether this device answers ``method``, named as on the wire, such
        as ``"clipboard.readText"``."""
        return method in self.capabilities

    def _require(self, method: str) -> None:
        if not self.has(method):
            raise DeviceError("unavailable", f"{method} isn't available on {self.platform}")

    async def call(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Call a method by its name on the wire. Bytes in ``params`` and in
        the answer are ``bytes``. A method this device doesn't have, or one
        outside the remote subset, is refused here and never sent."""
        self._require(method)
        assert self._link is not None  # A device with no app has no methods.
        return await _call(self._link, method, {} if params is None else params, timeout)

    async def info(self, *, timeout: float | None = None) -> dict[str, Any]:
        """The hello, with the device's current state, under the protocol's
        names (``appVersion``, ``darkMode``, ...)."""
        snapshot = copy.deepcopy(self._hello)
        if not self.has("info"):
            return snapshot
        current = await self.call("info", timeout=timeout)
        # What the hello said stays as it said it.
        kept = {name: snapshot[name] for name in ("platform", "appVersion", "capabilities")}
        return {**snapshot, **(current if isinstance(current, dict) else {}), **kept}

    async def open_url(self, url: Any, *, in_app: bool = False, timeout: float | None = None) -> None:
        """Open an ``http``, ``https`` or ``mailto`` URL."""
        await self.call("openURL", {"url": str(url), "inApp": in_app}, timeout=timeout)

    async def share(
        self,
        *,
        text: Any = None,
        url: Any = None,
        files: list[dict[str, Any]] | None = None,
        timeout: float | None = None,
    ) -> bool:
        """The share sheet. True when sent, False when dismissed."""
        if text is None and url is None and not files:
            raise DeviceError("failed", "share needs text, a url or files")
        self._require("share")
        params = _given(
            text=None if text is None else str(text), url=None if url is None else str(url)
        )
        params["files"] = [] if files is None else _named_files("share", files)
        return await self.call("share", params, timeout=timeout) is True

    async def preview(self, files: list[dict[str, Any]], *, timeout: float | None = None) -> None:
        """Quick Look at files. Returns once closed."""
        if not isinstance(files, (list, tuple)) or not files:
            raise DeviceError("failed", "preview needs at least one file")
        self._require("preview")
        await self.call("preview", {"files": _named_files("preview", files)}, timeout=timeout)


class Clipboard:
    """``device.clipboard``: the system clipboard."""

    def __init__(self, device: Device) -> None:
        self._device = device

    async def read_text(self, *, timeout: float | None = None) -> str | None:
        """The clipboard's text, or None."""
        text = await self._device.call("clipboard.readText", timeout=timeout)
        return text if isinstance(text, str) else None

    async def write_text(self, text: Any, *, timeout: float | None = None) -> None:
        """Replace the clipboard with ``text``."""
        await self._device.call("clipboard.writeText", {"text": str(text)}, timeout=timeout)

    async def read_image(self, *, timeout: float | None = None) -> bytes | None:
        """The clipboard's image as PNG bytes, or None."""
        image = await self._device.call("clipboard.readImage", timeout=timeout)
        return image if isinstance(image, bytes) else None

    async def write_image(self, image: bytes, *, timeout: float | None = None) -> None:
        """Replace the clipboard with an image."""
        self._device._require("clipboard.writeImage")
        await self._device.call("clipboard.writeImage", {"image": _bytes(image)}, timeout=timeout)


class Haptics:
    """``device.haptics``: taps, on an iPhone."""

    def __init__(self, device: Device) -> None:
        self._device = device

    async def impact(self, style: str = "medium", *, timeout: float | None = None) -> None:
        """A tap: ``light``, ``medium``, ``heavy``, ``soft`` or ``rigid``."""
        await self._device.call("haptics.impact", {"style": style}, timeout=timeout)

    async def notification(self, type: str, *, timeout: float | None = None) -> None:
        """The ``success``, ``warning`` or ``error`` pattern."""
        await self._device.call("haptics.notification", {"type": type}, timeout=timeout)

    async def selection(self, *, timeout: float | None = None) -> None:
        """A picker's tick."""
        await self._device.call("haptics.selection", timeout=timeout)


class Dialogs:
    """``device.ui``: the system's dialogs."""

    def __init__(self, device: Device) -> None:
        self._device = device

    async def alert(
        self, message: Any, *, title: str | None = None, timeout: float | None = None
    ) -> None:
        """Show a message. Returns once closed."""
        params = {"message": str(message), **_given(title=title)}
        await self._device.call("ui.alert", params, timeout=timeout)

    async def confirm(
        self,
        message: Any,
        *,
        title: str | None = None,
        destructive: bool = False,
        ok_label: str | None = None,
        timeout: float | None = None,
    ) -> bool:
        """OK or Cancel."""
        params = {
            "message": str(message),
            "destructive": destructive,
            **_given(title=title, okLabel=ok_label),
        }
        return await self._device.call("ui.confirm", params, timeout=timeout) is True

    async def prompt(
        self,
        message: Any,
        *,
        title: str | None = None,
        placeholder: str | None = None,
        default_value: str | None = None,
        secure: bool = False,
        timeout: float | None = None,
    ) -> str | None:
        """Ask for text. None when dismissed."""
        params = {
            "message": str(message),
            "secure": secure,
            **_given(title=title, placeholder=placeholder, defaultValue=default_value),
        }
        answer = await self._device.call("ui.prompt", params, timeout=timeout)
        return answer if isinstance(answer, str) else None

    async def action_sheet(
        self,
        title: Any,
        options: list[Any],
        *,
        message: str | None = None,
        cancel: str | None = None,
        destructive: int | None = None,
        timeout: float | None = None,
    ) -> int | None:
        """Choose one of ``options``: its index, or None when dismissed."""
        if not isinstance(options, (list, tuple)) or not options:
            raise DeviceError("failed", "actionSheet needs at least one option")
        params = {
            "title": str(title),
            "options": [str(option) for option in options],
            **_given(message=message, cancel=cancel, destructive=destructive),
        }
        answer = await self._device.call("ui.actionSheet", params, timeout=timeout)
        chosen = type(answer) in (int, float) and answer in range(len(options))
        return int(answer) if chosen else None

    async def pick_date(
        self,
        *,
        mode: str = "datetime",
        title: str | None = None,
        value: datetime | date | clock | None = None,
        min: datetime | date | clock | None = None,
        max: datetime | date | clock | None = None,
        timeout: float | None = None,
    ) -> datetime | date | clock | None:
        """Pick a ``datetime``, a ``date`` or a ``time``, by ``mode``; None
        when dismissed. A datetime comes back in this kernel's time zone. A date
        or time is the one picked on the device, wherever this kernel is.
        ``min`` and ``max`` are compared as instants."""
        if mode not in ("date", "time", "datetime"):
            raise DeviceError("failed", "ui.pickDate takes a mode of date, time or datetime")
        today = date.today()
        params = {
            "mode": mode,
            **_given(
                title=title,
                value=_instant(mode, "value", value, today),
                min=_instant(mode, "min", min, today),
                max=_instant(mode, "max", max, today),
            ),
        }
        return _picked_date(mode, await self._device.call("ui.pickDate", params, timeout=timeout))


class Files:
    """``device.files``: files in and out through the system's pickers."""

    def __init__(self, device: Device) -> None:
        self._device = device

    async def pick(
        self,
        *,
        types: list[str] | None = None,
        multiple: bool = False,
        timeout: float | None = None,
    ) -> list[dict[str, Any]]:
        """The files the person picks, or ``[]``."""
        if types is not None and (
            not isinstance(types, (list, tuple))
            or not all(isinstance(t, str) and t for t in types)
        ):
            raise DeviceError("failed", "files.pick: types must be a list of MIME types or extensions")
        if not isinstance(multiple, bool):
            raise DeviceError("failed", "files.pick: multiple must be a boolean")
        params = {"multiple": multiple, **_given(types=types)}
        result = await self._device.call("files.pick", params, timeout=timeout)
        return _picked_files("files.pick", result)

    async def export(self, data: bytes, *, name: str, timeout: float | None = None) -> bool:
        """Save ``data`` where the person says. False when cancelled."""
        if not _is_plain_name(name):
            raise DeviceError("failed", "files.export needs a plain file name (no slashes)")
        self._device._require("files.export")
        params = {"name": name, "data": _bytes(data)}
        return await self._device.call("files.export", params, timeout=timeout) is True


class Photos:
    """``device.photos``: the system photo picker."""

    def __init__(self, device: Device) -> None:
        self._device = device

    async def pick(
        self, *, limit: int = 1, timeout: float | None = None
    ) -> list[dict[str, Any]]:
        """The photos the person picks, or ``[]``. ``limit`` 0 is no limit."""
        if type(limit) is not int or limit < 0:
            raise DeviceError("failed", "photos.pick: limit must be a whole number, 0 for no limit")
        result = await self._device.call("photos.pick", {"limit": limit}, timeout=timeout)
        return _picked_files("photos.pick", result)


class Sound:
    """``device.sound``: playing a sound."""

    def __init__(self, device: Device) -> None:
        self._device = device

    async def play(
        self, data: bytes, *, volume: float | None = None, timeout: float | None = None
    ) -> None:
        """Play a sound. Returns once it starts."""
        if volume is not None and (type(volume) not in (int, float) or not 0 <= volume <= 1):
            raise DeviceError("failed", "volume must be a number from 0 to 1")
        self._device._require("sound.play")
        sound = _bytes(data)
        if not sound:
            raise DeviceError("failed", "sound.play needs some bytes")
        await self._device.call("sound.play", {"data": sound, **_given(volume=volume)}, timeout=timeout)
