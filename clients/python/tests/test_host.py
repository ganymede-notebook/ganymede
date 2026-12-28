"""The host API client against a fake comm and a fake server."""

import asyncio
import subprocess
import sys
import threading
import time

import comm
import pytest
from comm.base_comm import BaseComm

import ganymede
from ganymede import HostError, _host

HELLO = {
    "protocol": 1,
    "server": "9.9.9",
    "notebook": "a.ipynb",
    "methods": ["notebooks.list", "notebooks.read"],
}


class FakeComm(BaseComm):
    """comm's own BaseComm, so that handlers run as in a kernel. Only what it
    publishes is faked."""

    def __init__(self, server, **kwargs):
        self.server = server
        self.sent = []
        self.closed = False
        super().__init__(**kwargs)

    def publish_msg(self, msg_type, data=None, metadata=None, buffers=None, **keys):
        if msg_type == "comm_open":
            assert keys["target_name"] == "ganymede.host.v1"
            if self.server.at_once:
                self.server.on_open(self)
            else:
                asyncio.get_running_loop().call_soon(self.server.on_open, self)
        elif msg_type == "comm_msg":
            assert not self.closed
            self.sent.append(data)
            self.server.on_call(self, data)
        elif msg_type == "comm_close":
            self.closed = True

    def deliver(self, data):
        self.handle_msg({"content": {"data": data}})

    def hang_up(self, error=None):
        """The server closes the comm, as CommManager.comm_close does."""
        self.closed = self._closed = True
        self.server.comms.pop(self.comm_id, None)
        self.handle_close({"content": {"data": {} if error is None else {"error": error}}})


class Server:
    """The comm manager, and what answers the comms the client opens."""

    def __init__(self):
        self.opened = []
        self.targets = {}
        self.comms = {}
        self.at_once = False  # Whether it answers inside open().
        self.on_open = lambda c: c.deliver({"hello": HELLO})
        self.on_call = lambda c, data: None

    def register_target(self, name, handler):
        self.targets[name] = handler

    def register_comm(self, channel):
        self.comms[channel.comm_id] = channel

    def unregister_comm(self, channel):
        del self.comms[channel.comm_id]

    def create_comm(self, **kwargs):
        channel = FakeComm(self, **kwargs)
        self.opened.append(channel)
        return channel

    def open_from_server(self, hello=HELLO):
        channel = FakeComm(self, primary=False, target_name="ganymede.host.v1")
        self.register_comm(channel)
        self.targets["ganymede.host.v1"](channel, {"content": {"data": hello}})
        return channel


@pytest.fixture
def server(monkeypatch):
    fake = Server()
    monkeypatch.setattr(comm, "get_comm_manager", lambda: fake)
    monkeypatch.setattr(comm, "create_comm", fake.create_comm)
    monkeypatch.setattr(_host, "_link", None)
    monkeypatch.setattr(_host, "_no_server", False)
    monkeypatch.setattr(_host, "_registered", None)
    monkeypatch.setattr(_host, "_waiters", set())
    return fake


def run(coroutine):
    return asyncio.run(asyncio.wait_for(coroutine, 10))


def answering(result=None, error=None):
    def on_call(channel, data):
        if "method" in data:
            reply = {"error": error} if error else {"result": result(data) if result else None}
            asyncio.get_running_loop().call_soon(channel.deliver, {"id": data["id"], **reply})

    return on_call


# In a new interpreter: this one has already imported the package.
IMPORT = """
import comm

calls = []


class Manager:
    def register_target(self, *args):
        calls.append(args)

    def register_comm(self, *args):
        calls.append(args)


comm.get_comm_manager = Manager
comm.create_comm = lambda *args, **kwargs: calls.append(args)
import ganymede

assert calls == [], calls
"""


def test_importing_opens_nothing():
    subprocess.run([sys.executable, "-c", IMPORT], check=True, timeout=60)


def test_host_opens_the_comm_and_reads_the_hello(server):
    async def main():
        h = await ganymede.host()
        assert (h.protocol, h.server, h.notebook) == (1, "9.9.9", "a.ipynb")
        assert h.methods == ("notebooks.list", "notebooks.read")
        assert h.has("notebooks.read") and not h.has("notebooks.run")
        assert await ganymede.host() is h
        assert len(server.opened) == 1

    run(main())


@pytest.mark.parametrize(
    "call, method, params",
    [
        (lambda h: h.notebooks.list(), "notebooks.list", {}),
        (lambda h: h.notebooks.list({"dir": "j"}), "notebooks.list", {"dir": "j"}),
        (lambda h: h.notebooks.read({"path": "p"}), "notebooks.read", {"path": "p"}),
        (lambda h: h.notebooks.search({"query": "q"}), "notebooks.search", {"query": "q"}),
        (lambda h: h.notebooks.results({"path": "p"}), "notebooks.results", {"path": "p"}),
        (lambda h: h.notebooks.run({"path": "p", "timeout": 5}), "notebooks.run", {"path": "p", "timeout": 5}),
        (lambda h: h.runs.list(), "runs.list", {}),
        (lambda h: h.runs.list({"path": "p", "status": "ok", "caller": "http", "since": "2026-12-01", "limit": 5, "cursor": "41"}), "runs.list", {"path": "p", "status": "ok", "caller": "http", "since": "2026-12-01", "limit": 5, "cursor": "41"}),
        (lambda h: h.runs.get({"id": "r"}), "runs.get", {"id": "r"}),
        (lambda h: h.self.add({"cell_type": "code", "source": "1"}), "self.add", {"cell_type": "code", "source": "1"}),
        (lambda h: h.self.edit({"id": "c", "source": "2", "source_hash": "h"}), "self.edit", {"id": "c", "source": "2", "source_hash": "h"}),
        (lambda h: h.self.delete({"id": "c", "source_hash": "h"}), "self.delete", {"id": "c", "source_hash": "h"}),
        (lambda h: h.call("new.method", {"a": None}), "new.method", {"a": None}),
    ],
)
def test_each_method_sends_its_message_and_returns_the_result(server, call, method, params):
    server.on_call = answering(lambda data: {"answer": [data["method"], None]})

    async def main():
        h = await ganymede.host()
        assert await call(h) == {"answer": [method, None]}
        (sent,) = server.opened[0].sent
        assert sent == {"id": sent["id"], "method": method, "params": params}

    run(main())


@pytest.mark.parametrize("cursor", ["41", None])
def test_a_pages_next_goes_back_as_the_cursor_unchanged(server, cursor):
    server.on_call = answering(lambda data: {"runs": [], "next": cursor})

    async def main():
        h = await ganymede.host()
        page = await h.runs.list()
        await h.runs.list({"cursor": page["next"]})
        assert server.opened[0].sent[1]["params"] == {"cursor": cursor}

    run(main())


@pytest.mark.parametrize(
    "call",
    [lambda h: h.runs.list(), lambda h: h.runs.get({"id": "r"})],
    ids=["list", "get"],
)
@pytest.mark.parametrize(
    "message",
    ["no host method {method}", "the run ledger isn't available"],
    ids=["older server", "record off"],
)
def test_runs_that_are_unavailable_keep_the_servers_message(server, call, message):
    def on_call(channel, data):
        error = {"code": "unavailable", "message": message.format(method=data["method"])}
        asyncio.get_running_loop().call_soon(channel.deliver, {"id": data["id"], "error": error})

    server.on_call = on_call

    async def main():
        h = await ganymede.host()
        with pytest.raises(HostError) as raised:
            await call(h)
        method = server.opened[0].sent[0]["method"]
        assert (raised.value.code, str(raised.value)) == ("unavailable", message.format(method=method))

    run(main())


@pytest.mark.parametrize(
    "error, code",
    [
        ({"code": "denied", "message": "needs run"}, "denied"),
        ({"code": "unavailable", "message": "no such"}, "unavailable"),
        ({"code": "new", "message": "?"}, "failed"),
    ],
)
def test_an_error_reply_raises_with_its_code_and_message(server, error, code):
    server.on_call = answering(error=error)

    async def main():
        with pytest.raises(HostError) as raised:
            await (await ganymede.host()).notebooks.read({"path": "p"})
        assert (raised.value.code, str(raised.value)) == (code, error["message"])

    run(main())


@pytest.mark.parametrize("params", [{"n": float("nan")}, {"s": {1}}])
def test_params_that_are_not_json_fail_unsent(server, params):
    async def main():
        with pytest.raises(HostError, match="cannot send") as raised:
            await (await ganymede.host()).notebooks.list(params)
        assert raised.value.code == "failed"
        assert server.opened[0].sent == []

    run(main())


@pytest.mark.parametrize(
    "call",
    [
        lambda h: h.notebooks.list({"dir": "\ud800"}),
        lambda h: h.call("\udc00"),
    ],
    ids=["params", "method"],
)
def test_text_that_cannot_be_encoded_fails_unsent(server, call):
    async def main():
        h = await ganymede.host()
        with pytest.raises(HostError, match="cannot send") as raised:
            await call(h)
        assert raised.value.code == "failed"
        assert server.opened[0].sent == [] and not server.opened[0].closed

    run(main())


def test_cancelling_the_task_cancels_the_call(server):
    async def main():
        h = await ganymede.host()
        channel = server.opened[0]
        task = asyncio.ensure_future(h.notebooks.read({"path": "p"}))
        await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        call = channel.sent[0]["id"]
        assert channel.sent[1:] == [{"id": call, "cancel": True}]
        channel.deliver({"id": call, "result": 1})  # Late: ignored.

    run(main())


def test_a_timeout_cancels_the_call(server):
    async def main():
        h = await ganymede.host()
        with pytest.raises(HostError) as raised:
            await h.notebooks.list(timeout=0.01)
        assert raised.value.code == "timeout"
        sent = server.opened[0].sent
        assert sent[1] == {"id": sent[0]["id"], "cancel": True}

    run(main())


@pytest.mark.parametrize(
    "call, method",
    [
        (lambda h: h.runs.list(timeout=0.01), "runs.list"),
        (lambda h: h.runs.get({"id": "r"}, timeout=0.01), "runs.get"),
    ],
    ids=["list", "get"],
)
def test_a_timeout_on_runs_cancels_the_call(server, call, method):
    async def main():
        h = await ganymede.host()
        with pytest.raises(HostError) as raised:
            await call(h)
        assert raised.value.code == "timeout"
        sent = server.opened[0].sent
        assert sent[0]["method"] == method
        assert sent[1] == {"id": sent[0]["id"], "cancel": True}

    run(main())


def test_concurrent_calls_get_their_own_replies(server):
    async def main():
        first, second = await asyncio.gather(ganymede.host(), ganymede.host())
        assert first is second and len(server.opened) == 1
        calls = [asyncio.ensure_future(first.call("m", {"n": n})) for n in range(5)]
        await asyncio.sleep(0.01)
        channel = server.opened[0]
        for sent in reversed(channel.sent):
            channel.deliver({"id": sent["id"], "result": sent["params"]["n"]})
        assert await asyncio.gather(*calls) == [0, 1, 2, 3, 4]

    run(main())


def test_replies_from_another_thread_reach_the_waiting_loop(server, monkeypatch):
    """As ipykernel's subshell delivers them: handed to the loop, not set from
    the other thread, which a loop in debug mode refuses."""
    errors = []
    monkeypatch.setattr(threading, "excepthook", errors.append)

    def from_a_thread(channel, data):
        threading.Timer(0.02, channel.deliver, [data]).start()

    server.on_open = lambda c: from_a_thread(c, {"hello": HELLO})
    server.on_call = lambda c, d: from_a_thread(c, {"id": d["id"], "result": "ok"})

    async def main():
        loop = asyncio.get_running_loop()
        loop.set_debug(True)  # Raises on a future resolved off its loop.
        h = await ganymede.host()
        assert await h.notebooks.list() == "ok"

    run(main())
    assert errors == []


def test_no_answer_is_none_and_remembered_until_the_server_opens(server):
    server.on_open = lambda c: None

    async def main():
        assert await ganymede.host(timeout=0.01) is None
        assert server.opened[0].closed
        assert await ganymede.host(timeout=5) is None
        assert len(server.opened) == 1
        server.open_from_server()
        assert (await ganymede.host()).server == "9.9.9"

    run(main())


def test_the_last_caller_to_give_up_closes_the_comm(server):
    server.on_open = lambda c: None

    async def main():
        long = asyncio.ensure_future(ganymede.host(timeout=0.2))
        assert await ganymede.host(timeout=0.01) is None
        assert not server.opened[0].closed
        assert await long is None
        assert server.opened[0].closed

    run(main())


def test_a_comm_that_is_closed_unanswered_means_no_server(server):
    server.on_open = lambda c: c.hang_up()

    async def main():
        start = time.monotonic()
        assert await ganymede.host(timeout=5) is None
        assert await ganymede.host(timeout=5) is None
        assert time.monotonic() - start < 2
        assert len(server.opened) == 1

    run(main())


def test_taken_opens_again(server):
    def on_open(channel):
        if len(server.opened) < 3:
            channel.hang_up("taken")
        else:
            channel.deliver({"hello": HELLO})

    server.on_open = on_open

    async def main():
        assert (await ganymede.host()).notebook == "a.ipynb"
        assert len(server.opened) == 3

    run(main())


def test_taken_until_the_timeout_is_none_but_not_remembered(server):
    server.on_open = lambda c: c.hang_up("taken")

    async def main():
        assert await ganymede.host(timeout=0.12) is None
        server.on_open = lambda c: c.deliver({"hello": HELLO})
        assert await ganymede.host() is not None

    run(main())


def test_the_servers_own_open_replaces_ours(server):
    server.on_open = lambda c: (server.open_from_server(), c.hang_up("taken"))

    async def main():
        start = time.monotonic()
        h = await ganymede.host(timeout=5)
        assert h.server == "9.9.9"
        assert time.monotonic() - start < 2  # The server's open woke it.
        assert len(server.opened) == 1 and server.opened[0].closed
        # The old comm's "taken" did not drop the server's.
        assert await ganymede.host() is h
        assert len(server.opened) == 1

    run(main())


@pytest.mark.parametrize("end", ["close", "replace"])
def test_a_lost_comm_fails_its_calls_and_the_next_host_is_new(server, end):
    async def main():
        h = await ganymede.host()
        task = asyncio.ensure_future(h.notebooks.list())
        await asyncio.sleep(0.01)
        if end == "close":
            server.opened[0].hang_up("server stopping")
        else:
            server.open_from_server()
            assert server.opened[0].closed
        for waiting in (task, h.notebooks.list()):
            with pytest.raises(HostError) as raised:
                await waiting
            assert raised.value.code == "disconnected"
        again = await ganymede.host()
        assert again is not None and again is not h

    run(main())


def test_a_server_that_opens_after_no_answer_is_no_longer_missing(server):
    server.on_open = lambda c: None

    async def main():
        assert await ganymede.host(timeout=0.01) is None
        server.open_from_server().hang_up()
        server.on_open = lambda c: c.deliver({"hello": HELLO})
        assert await ganymede.host() is not None
        assert len(server.opened) == 2

    run(main())


@pytest.mark.parametrize("answer", ["hello", "hang up", "taken"])
def test_an_answer_inside_open_is_heard(server, answer):
    def on_open(channel):
        if answer == "hello" or len(server.opened) > 1:
            channel.deliver({"hello": HELLO})
        else:
            channel.hang_up("taken" if answer == "taken" else None)

    server.at_once, server.on_open = True, on_open

    async def main():
        start = time.monotonic()
        h = await ganymede.host(timeout=5)
        assert (h is None) == (answer == "hang up")
        assert time.monotonic() - start < 2
        assert len(server.opened) == (2 if answer == "taken" else 1)

    run(main())


def test_an_open_that_fails_raises_and_the_next_host_opens_again(server):
    def fail(channel):
        raise RuntimeError("no kernel")

    server.at_once, server.on_open = True, fail

    async def main():
        with pytest.raises(RuntimeError, match="no kernel"):
            await ganymede.host()
        assert _host._waiters == set()
        server.on_open = lambda c: c.deliver({"hello": HELLO})
        assert await ganymede.host() is not None

    run(main())


def test_a_send_that_fails_raises_failed_and_forgets_the_call(server):
    def fail(channel, data):
        raise OSError("socket gone")

    server.on_call = fail

    async def main():
        h = await ganymede.host()
        with pytest.raises(HostError, match="socket gone") as raised:
            await h.notebooks.list()
        assert raised.value.code == "failed"
        assert h._link.pending == {}

    run(main())


@pytest.mark.parametrize(
    "hello", [None, "x", {}, {"protocol": "1"}], ids=["none", "text", "empty", "text protocol"]
)
def test_a_hello_that_is_not_one_is_ignored(server, hello):
    def on_open(channel):
        channel.deliver({"hello": hello})
        asyncio.get_running_loop().call_later(0.01, channel.deliver, {"hello": HELLO})

    server.on_open = on_open

    async def main():
        assert await ganymede.host() is not None

    run(main())


@pytest.mark.parametrize("methods, kept", [("notebooks.list", ()), (["a", 1, None], ("a",))])
def test_a_hello_with_wrong_types_is_read_as_far_as_it_goes(server, methods, kept):
    hello = {"protocol": 1, "server": 5, "notebook": 5, "methods": methods}
    server.on_open = lambda c: c.deliver({"hello": hello})

    async def main():
        h = await ganymede.host()
        assert (h.server, h.notebook, h.methods) == ("", None, kept)

    run(main())


def test_a_message_that_answers_no_call_is_ignored(server):
    async def main():
        h = await ganymede.host()
        channel = server.opened[0]
        task = asyncio.ensure_future(h.notebooks.list(timeout=5))
        await asyncio.sleep(0.01)
        for data in ({}, {"id": [1]}, {"id": "x", "result": 1}):
            channel.deliver(data)
        channel.deliver({"id": channel.sent[0]["id"], "result": "mine"})
        assert await task == "mine"

    run(main())


@pytest.mark.parametrize("error", ["boom", {}, {"code": ["denied"], "message": 5}])
def test_an_error_that_is_not_as_specified_still_raises(server, error):
    def on_call(channel, data):
        if "method" in data:
            reply = {"id": data["id"], "error": error}
            asyncio.get_running_loop().call_soon(channel.deliver, reply)

    server.on_call = on_call

    async def main():
        with pytest.raises(HostError) as raised:
            await (await ganymede.host()).notebooks.list(timeout=5)
        assert raised.value.code == "failed"
        assert isinstance(raised.value.args[0], str)

    run(main())


@pytest.mark.parametrize(
    "reason, message",
    [("server stopping", "host comm closed: server stopping"), (5, "host comm closed")],
)
def test_a_close_says_why_when_the_server_does(server, reason, message):
    async def main():
        h = await ganymede.host()
        task = asyncio.ensure_future(h.notebooks.list())
        await asyncio.sleep(0.01)
        server.opened[0].hang_up(reason)
        with pytest.raises(HostError) as raised:
            await task
        assert str(raised.value) == message

    run(main())


def test_a_late_hello_on_a_replaced_comm_wakes_nobody(server):
    """As a subshell's thread may still deliver one."""
    server.on_open = lambda c: None

    async def main():
        task = asyncio.ensure_future(ganymede.host(timeout=0.2))
        await asyncio.sleep(0.01)
        server.open_from_server({})  # Replaces ours, and is yet to say hello.
        server.opened[0].deliver({"hello": HELLO})
        assert await task is None

    run(main())


def test_giving_up_leaves_the_servers_comm_open(server):
    """Nor is the server taken to be missing: its hello may yet come."""
    server.on_open = lambda c: None

    async def main():
        first = asyncio.ensure_future(ganymede.host(timeout=0.05))
        await asyncio.sleep(0.01)
        theirs = server.open_from_server({})
        assert await first is None  # It waited on ours, since replaced.
        assert await ganymede.host(timeout=0.01) is None  # It waited on theirs.
        assert not theirs.closed
        theirs.deliver({"hello": HELLO})
        assert await ganymede.host() is not None

    run(main())


def test_a_close_of_a_servers_comm_with_no_hello_does_not_mean_no_server(server):
    server.on_open = lambda c: None

    async def main():
        assert await ganymede.host(timeout=0.01) is None
        theirs = server.open_from_server({})
        theirs.hang_up()
        server.on_open = lambda c: c.deliver({"hello": HELLO})
        assert await ganymede.host() is not None

    run(main())


def test_a_hello_as_the_wait_runs_out_still_counts(server, monkeypatch):
    server.on_open = lambda c: None

    async def late(future, timeout):
        server.opened[0].deliver({"hello": HELLO})
        return False

    monkeypatch.setattr(_host, "_wait", late)

    async def main():
        assert await ganymede.host() is not None
        assert not server.opened[0].closed

    run(main())


def test_a_reply_that_beats_the_cancel_sends_no_cancel(server):
    async def main():
        h = await ganymede.host()
        channel = server.opened[0]
        task = asyncio.ensure_future(h.notebooks.list())
        await asyncio.sleep(0.01)
        channel.deliver({"id": channel.sent[0]["id"], "result": 1})
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert len(channel.sent) == 1

    run(main())


def test_settling_a_cancelled_future_or_a_closed_loop_does_nothing():
    closed = asyncio.new_event_loop()
    stranded = closed.create_future()
    closed.close()
    _host._settle(closed, stranded, result=1)

    async def main():
        loop = asyncio.get_running_loop()
        errors = []
        loop.set_exception_handler(lambda loop, context: errors.append(context))
        future = loop.create_future()
        future.cancel()
        _host._settle(loop, future, result=1)
        await asyncio.sleep(0)
        assert errors == []

    run(main())


class Kernel:
    pass


@pytest.mark.parametrize("where", ["no IPython", "no shell", "no kernelbase", "another kernel"])
def test_what_is_not_an_ipykernel_needs_no_subshells(server, monkeypatch, where):
    from types import SimpleNamespace

    shell = None if where == "no shell" else SimpleNamespace(kernel=object())
    ipython = None if where == "no IPython" else SimpleNamespace(get_ipython=lambda: shell)
    base = None if where == "no kernelbase" else SimpleNamespace(Kernel=Kernel)
    for name, module in (("IPython", ipython), ("ipykernel.kernelbase", base)):
        monkeypatch.setitem(sys.modules, name, module)  # None: not imported.

    async def main():
        assert await ganymede.host() is not None

    run(main())


@pytest.mark.parametrize("supports", [None, False, True])
def test_an_ipykernel_without_subshells_is_refused_at_once(server, monkeypatch, supports):
    from types import SimpleNamespace

    kernel = Kernel()
    if supports is not None:
        kernel._supports_kernel_subshells = supports
    shell = SimpleNamespace(kernel=kernel)
    monkeypatch.setitem(sys.modules, "IPython", SimpleNamespace(get_ipython=lambda: shell))
    monkeypatch.setitem(sys.modules, "ipykernel.kernelbase", SimpleNamespace(Kernel=Kernel))

    async def main():
        if supports:
            assert await ganymede.host() is not None
            return
        with pytest.raises(HostError, match="ipykernel 7") as raised:
            await ganymede.host(timeout=60)
        assert raised.value.code == "unavailable"
        assert server.opened == []

    run(main())
