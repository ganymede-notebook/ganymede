"""The host API client against a fake comm and a fake server."""

import asyncio
import threading

import comm
import pytest

import ganymede
from ganymede import HostError, _host

HELLO = {
    "protocol": 1,
    "server": "9.9.9",
    "notebook": "a.ipynb",
    "methods": ["notebooks.list", "notebooks.read"],
}


class FakeComm:
    def __init__(self, server, data=None):
        self.server = server
        self.sent = []
        self.closed = False
        self._msg = self._close = None

    def send(self, data):
        assert not self.closed
        self.sent.append(data)
        self.server.on_call(self, data)

    def close(self):
        self.closed = True

    def on_msg(self, handler):
        self._msg = handler

    def on_close(self, handler):
        self._close = handler

    def deliver(self, data):
        self._msg({"content": {"data": data}})

    def hang_up(self, error=None):
        self.closed = True
        self._close({"content": {"data": {} if error is None else {"error": error}}})


class Server:
    """What answers the comms the client opens, on the running loop."""

    def __init__(self):
        self.opened = []
        self.targets = {}
        self.on_open = lambda c: c.deliver({"hello": HELLO})
        self.on_call = lambda c, data: None

    def register_target(self, name, handler):
        self.targets[name] = handler

    def create_comm(self, target_name):
        assert target_name == "ganymede.host.v1"
        channel = FakeComm(self)
        self.opened.append(channel)
        asyncio.get_running_loop().call_soon(self.on_open, channel)
        return channel

    def open_from_server(self, hello=HELLO):
        channel = FakeComm(self)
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


def test_importing_opens_nothing(server):
    assert server.opened == [] and server.targets == {}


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
        assert await ganymede.host(timeout=5) is None
        assert await ganymede.host(timeout=5) is None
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
        assert (await ganymede.host()).server == "9.9.9"
        assert len(server.opened) == 1 and server.opened[0].closed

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
        for waiting in (task, h.notebooks.list()):
            with pytest.raises(HostError) as raised:
                await waiting
            assert raised.value.code == "disconnected"
        again = await ganymede.host()
        assert again is not None and again is not h

    run(main())


class Kernel:
    pass


@pytest.mark.parametrize("supports", [None, False, True])
def test_an_ipykernel_without_subshells_is_refused_at_once(server, monkeypatch, supports):
    import sys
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
