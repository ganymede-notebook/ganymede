"""What the host and device clients share: waiting for a comm's answer.

Comm messages arrive on a subshell's thread in ipykernel, so what they
resolve is handed to the loop that waits for it.
"""

from __future__ import annotations

import asyncio
import sys
from collections.abc import Callable
from typing import Any

# How often a wait wakes the loop, so that an interrupt lands: see wait().
WAKE = 0.1


async def wait(
    future: asyncio.Future, timeout: float | None, tick: Callable[[], None] | None = None
) -> bool:
    """Whether ``future`` was done within ``timeout``. It is not cancelled.

    ipykernel's interrupt is a signal handler that queues a callback on the
    loop without waking it. A loop asleep until a reply would not run it, so
    this wakes the loop now and then, calling ``tick`` each time.
    """
    loop = asyncio.get_running_loop()
    deadline = None if timeout is None else loop.time() + timeout
    while True:
        step = WAKE if deadline is None else max(0, min(WAKE, deadline - loop.time()))
        done, _ = await asyncio.wait({future}, timeout=step)
        if done or (deadline is not None and loop.time() >= deadline):
            return bool(done)
        if tick is not None:
            tick()


def settle(
    loop: asyncio.AbstractEventLoop,
    future: asyncio.Future,
    result: Any = None,
    error: Exception | None = None,
) -> None:
    """Resolves ``future`` on its loop, from any thread."""

    def done() -> None:
        if future.done():
            return
        if error is None:
            future.set_result(result)
        else:
            future.set_exception(error)

    if not loop.is_closed():  # A closed loop has nothing waiting on it.
        loop.call_soon_threadsafe(done)


def wake(waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Future]], value: Any) -> None:
    """Settles every waiter with ``value``, and empties ``waiters``."""
    for waiter in list(waiters):
        waiters.discard(waiter)
        settle(*waiter, result=value)


def lacks_subshells() -> bool:
    """Whether this is an ipykernel without subshells, where a cell awaiting a
    reply would never get it."""
    ipython = sys.modules.get("IPython")
    shell = None if ipython is None else ipython.get_ipython()
    kernel = getattr(shell, "kernel", None)
    # The apps' Python has a stand-in ``ipykernel`` with no ``kernelbase``.
    base = sys.modules.get("ipykernel.kernelbase")
    if base is None or not isinstance(kernel, base.Kernel):
        return False
    # ipykernel 6 has no such property.
    return not getattr(kernel, "_supports_kernel_subshells", False)


def data_of(msg: Any) -> dict[str, Any]:
    """A comm message's data, or ``{}``."""
    data = msg.get("content", {}).get("data")
    return data if isinstance(data, dict) else {}


def take(channel: Any, received: Callable[[Any], None], closed: Callable[[Any], None]) -> None:
    """Sets the handlers of a comm that carries replies.

    ``received`` replaces ``handle_msg`` rather than go to ``on_msg``: comm
    runs IPython's pre_execute and post_execute around that callback. A reply
    mid-cell would run matplotlib's post_execute, which shows and closes the
    cell's figures, and the output goes to the reply, not the cell. Closing
    has no such wrapper.
    """
    channel.handle_msg = received
    channel.on_close(closed)
