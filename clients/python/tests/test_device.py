"""The device API client against a fake comm and a fake app."""

import asyncio
import base64
import re
import threading
import time
from datetime import date, datetime, timedelta, timezone
from datetime import time as clock
from pathlib import Path
from types import SimpleNamespace

import comm
import IPython
import pytest
from comm.base_comm import BaseComm

import ganymede
from ganymede import DeviceError, _comm, _device

SUPPORT = Path(__file__).parents[3] / "apps/web/packages/device/src/support.ts"
HELLO = {
    "platform": "ipados",
    "appVersion": "9.9.9",
    "model": "iPad13,4",
    "osVersion": "26.1.0",
    "capabilities": sorted(_device.REMOTE_METHODS),
}


class FakeComm(BaseComm):
    """comm's own BaseComm, so that handlers run as in a kernel. Only what it
    publishes is faked."""

    def __init__(self, app, **kwargs):
        self.app = app
        self.sent = []
        self.closes = []
        self.pings = []
        super().__init__(**kwargs)

    def publish_msg(self, msg_type, data=None, metadata=None, buffers=None, **keys):
        if msg_type == "comm_open":
            assert keys["target_name"] == "ganymede.device.v1"
            assert data == {"protocol": 1}
            if self.app.at_once:
                self.app.on_announce(self)
            else:
                asyncio.get_running_loop().call_soon(self.app.on_announce, self)
        elif msg_type == "comm_msg":
            if "ping" in data:
                self.pings.append(data["ping"])
                if self.app.pong:
                    self.deliver({"pong": data["ping"]})
                return
            if self.app.broken:
                raise OSError("socket gone")
            self.sent.append(data)
            self.app.on_call(self, data)
        elif msg_type == "comm_close":
            self.closes.append(data or {})

    def deliver(self, data):
        self.handle_msg({"content": {"data": data}})

    def hang_up(self):
        """The app closes the comm, as CommManager.comm_close does."""
        self._closed = True
        self.app.comms.pop(self.comm_id, None)
        self.handle_close({"content": {"data": {}}})


class App:
    """The comm manager, and the app that answers the kernel's announces."""

    def __init__(self):
        self.announces = []
        self.calls = []  # The calls comms this app opened.
        self.targets = {}
        self.comms = {}
        self.hello = HELLO
        self.results = {}
        self.at_once = False
        self.pong = True
        self.broken = False
        self.answers = True  # Whether it answers calls.
        self.on_announce = self.answer

    def register_target(self, name, handler):
        self.targets[name] = handler

    def register_comm(self, channel):
        self.comms[channel.comm_id] = channel

    def unregister_comm(self, channel):
        del self.comms[channel.comm_id]

    def create_comm(self, **kwargs):
        channel = FakeComm(self, **kwargs)
        self.announces.append(channel)
        return channel

    def answer(self, announce=None, hello=None):
        """Opens a calls comm back to the kernel."""
        channel = FakeComm(self, primary=False, target_name="ganymede.device.v1.calls")
        self.register_comm(channel)
        self.calls.append(channel)
        data = self.hello if hello is None else hello
        self.targets["ganymede.device.v1.calls"](channel, {"content": {"data": data}})
        return channel

    def on_call(self, channel, data):
        if self.answers and "method" in data:
            reply = self.results.get(data["method"])
            message = {"id": data["id"], **(reply if isinstance(reply, Error) else {"result": reply})}
            asyncio.get_running_loop().call_soon(channel.deliver, message)

    @property
    def sent(self):
        return [data for channel in self.calls for data in channel.sent]


class Error(dict):
    def __init__(self, code, message="no"):
        super().__init__(error={"code": code, "message": message})


@pytest.fixture
def app(monkeypatch):
    fake = App()
    monkeypatch.setattr(comm, "get_comm_manager", lambda: fake)
    monkeypatch.setattr(comm, "create_comm", fake.create_comm)
    monkeypatch.setattr(_device, "_link", _device._Link())
    return fake


def run(coroutine):
    return asyncio.run(asyncio.wait_for(coroutine, 10))


def b64(data):
    return {"base64": base64.b64encode(data).decode()}


def test_the_methods_are_support_ts_remote_column():
    text = SUPPORT.read_text(encoding="utf-8")
    table = text[text.index("export const SUPPORT") :]
    rows = re.findall(r'^  (?:"([^"]+)"|(\w+)): \{(.*?)^  \},', table, re.S | re.M)
    remote = {}
    for quoted, plain, body in rows:
        (remote[quoted or plain],) = re.findall(r'^    remote: "(\w+)",', body, re.M)
    assert len(remote) == len(re.findall(r'^    call: "', table, re.M)) > 40
    assert _device.REMOTE_METHODS == {name for name, column in remote.items() if column != "no"}


def test_device_announces_and_reads_the_hello(app):
    app.hello = {**HELLO, "capabilities": ["clipboard.readText", "location.current", 5]}

    async def main():
        device = await ganymede.device()
        assert (device.platform, device.app_version) == ("ipados", "9.9.9")
        assert (device.model, device.os_version) == ("iPad13,4", "26.1.0")
        assert device.available
        # Cut to the remote subset, whatever the app lists.
        assert device.capabilities == ("clipboard.readText",)
        assert device.has("clipboard.readText") and not device.has("location.current")
        (announce,) = app.announces
        assert announce.closes == [{}]
        again = await ganymede.device()
        assert again.available and len(app.announces) == 1

    run(main())


def test_an_app_that_answers_inside_the_announce_is_taken(app):
    app.at_once = True

    async def main():
        start = time.monotonic()
        assert (await ganymede.device(timeout=5)).available
        assert time.monotonic() - start < 2
        assert app.announces[0].closes == [{}]

    run(main())


def test_no_app_gives_a_device_whose_calls_are_unavailable(app):
    app.on_announce = lambda c: None

    async def main():
        start = time.monotonic()
        device = await ganymede.device(timeout=0.2)
        assert 0.2 <= time.monotonic() - start < 2
        assert not device.available and device.platform == "none"
        assert device.capabilities == () and not device.has("clipboard.readText")
        for call in (
            device.clipboard.read_text(),
            device.call("info"),
            device.ui.alert("hi"),
            device.clipboard.write_image(b"x"),
        ):
            with pytest.raises(DeviceError) as raised:
                await call
            assert raised.value.code == "unavailable"
        assert await device.info() == {"platform": "none", "appVersion": "", "capabilities": []}
        assert len(app.announces) == 1 and app.announces[0].closes == [{}]
        late = app.answer()  # After the announce timed out.
        assert late.closes == [{"error": "not waiting"}]

    run(main())


def test_only_the_first_answer_is_taken(app):
    app.on_announce = lambda c: (app.answer(), app.answer())

    async def main():
        device = await ganymede.device()
        first, second = app.calls
        assert first.closes == [] and second.closes == [{"error": "taken"}]
        app.results = {"clipboard.readText": "first"}
        assert await device.clipboard.read_text() == "first"
        assert len(first.sent) == 1 and second.sent == []

    run(main())


@pytest.mark.parametrize(
    "hello",
    [{}, {"platform": "ios"}, {"platform": 1, "capabilities": []}],
    ids=["empty", "no capabilities", "platform not text"],
)
def test_a_calls_comm_without_a_hello_is_refused(app, hello):
    app.on_announce = lambda c: (app.answer(hello=hello), app.answer())

    async def main():
        assert (await ganymede.device()).available
        assert app.calls[0].closes == [{"error": "the calls comm's open needs the app's hello"}]

    run(main())


PICKED = {"name": "a.csv", "type": "text/csv", "data": b64(b"1,2")}
READ = {"name": "a.csv", "type": "text/csv", "data": b"1,2"}


@pytest.mark.parametrize(
    "call, method, params, reply, result",
    [
        (lambda d: d.clipboard.read_text(), "clipboard.readText", {}, "t", "t"),
        (lambda d: d.clipboard.read_text(), "clipboard.readText", {}, None, None),
        (lambda d: d.clipboard.write_text(5), "clipboard.writeText", {"text": "5"}, None, None),
        (lambda d: d.clipboard.read_image(), "clipboard.readImage", {}, b64(b"\x89PNG"), b"\x89PNG"),
        (lambda d: d.clipboard.read_image(), "clipboard.readImage", {}, None, None),
        (lambda d: d.clipboard.write_image(memoryview(b"png")), "clipboard.writeImage", {"image": b64(b"png")}, None, None),
        (lambda d: d.haptics.impact(), "haptics.impact", {"style": "medium"}, None, None),
        (lambda d: d.haptics.impact("light"), "haptics.impact", {"style": "light"}, None, None),
        (lambda d: d.haptics.notification("error"), "haptics.notification", {"type": "error"}, None, None),
        (lambda d: d.haptics.selection(), "haptics.selection", {}, None, None),
        (lambda d: d.open_url("https://a.example"), "openURL", {"url": "https://a.example", "inApp": False}, None, None),
        (lambda d: d.open_url("https://a.example", in_app=True), "openURL", {"url": "https://a.example", "inApp": True}, None, None),
        (lambda d: d.ui.alert("m"), "ui.alert", {"message": "m"}, None, None),
        (lambda d: d.ui.alert("m", title="t"), "ui.alert", {"message": "m", "title": "t"}, None, None),
        (lambda d: d.ui.confirm("m"), "ui.confirm", {"message": "m", "destructive": False}, True, True),
        (lambda d: d.ui.confirm("m", title="t", destructive=True, ok_label="Go"), "ui.confirm", {"message": "m", "destructive": True, "title": "t", "okLabel": "Go"}, False, False),
        (lambda d: d.ui.prompt("m"), "ui.prompt", {"message": "m", "secure": False}, None, None),
        (lambda d: d.ui.prompt("m", title="t", placeholder="p", default_value="v", secure=True), "ui.prompt", {"message": "m", "secure": True, "title": "t", "placeholder": "p", "defaultValue": "v"}, "typed", "typed"),
        (lambda d: d.ui.action_sheet("t", ["a", "b"]), "ui.actionSheet", {"title": "t", "options": ["a", "b"]}, 1, 1),
        (lambda d: d.ui.action_sheet("t", ["a"], message="m", cancel="No", destructive=0), "ui.actionSheet", {"title": "t", "options": ["a"], "message": "m", "cancel": "No", "destructive": 0}, None, None),
        (lambda d: d.ui.action_sheet("t", ["a"]), "ui.actionSheet", {"title": "t", "options": ["a"]}, 7, None),
        (lambda d: d.share(text="t", url="https://a.example"), "share", {"text": "t", "url": "https://a.example", "files": []}, True, True),
        (lambda d: d.share(files=[READ]), "share", {"files": [{"name": "a.csv", "data": b64(b"1,2")}]}, False, False),
        (lambda d: d.preview([{"name": "a.txt", "data": bytearray(b"a")}]), "preview", {"files": [{"name": "a.txt", "data": b64(b"a")}]}, None, None),
        (lambda d: d.files.pick(), "files.pick", {"multiple": False}, [], []),
        (lambda d: d.files.pick(types=[".csv"], multiple=True), "files.pick", {"multiple": True, "types": [".csv"]}, [PICKED], [READ]),
        (lambda d: d.files.export(b"x", name="a.txt"), "files.export", {"name": "a.txt", "data": b64(b"x")}, True, True),
        (lambda d: d.photos.pick(), "photos.pick", {"limit": 1}, [PICKED], [READ]),
        (lambda d: d.photos.pick(limit=0), "photos.pick", {"limit": 0}, None, []),
        (lambda d: d.sound.play(b"wav"), "sound.play", {"data": b64(b"wav")}, None, None),
        (lambda d: d.sound.play(b"wav", volume=0.5), "sound.play", {"data": b64(b"wav"), "volume": 0.5}, None, None),
        (lambda d: d.call("clipboard.writeImage", {"image": b"i", "more": [b"j"]}), "clipboard.writeImage", {"image": b64(b"i"), "more": [b64(b"j")]}, {"a": [b64(b"k")], "base64": "x"}, {"a": [b"k"], "base64": "x"}),
    ],
)
def test_each_method_sends_its_message_and_returns_the_result(app, call, method, params, reply, result):
    app.results = {method: reply}

    async def main():
        device = await ganymede.device()
        assert await call(device) == result
        (sent,) = app.sent
        assert sent == {"id": sent["id"], "method": method, "params": params}

    run(main())


@pytest.mark.parametrize(
    "call, message",
    [
        (lambda d: d.clipboard.write_image("png"), "expected bytes"),
        (lambda d: d.ui.action_sheet("t", []), "at least one option"),
        (lambda d: d.ui.action_sheet("t", "ab"), "at least one option"),
        (lambda d: d.share(), "needs text, a url or files"),
        (lambda d: d.share(files=[]), "needs text, a url or files"),
        (lambda d: d.share(files="a"), "list of files"),
        (lambda d: d.share(files=[{"name": "a/b", "data": b""}]), "plain file name"),
        (lambda d: d.preview([]), "at least one file"),
        (lambda d: d.preview([{"name": "..", "data": b""}]), "plain file name"),
        (lambda d: d.preview([b"x"]), "plain file name"),
        (lambda d: d.files.pick(types="csv"), "types must be"),
        (lambda d: d.files.pick(types=[""]), "types must be"),
        (lambda d: d.files.pick(multiple=1), "multiple must be"),
        (lambda d: d.files.export(b"x", name=" "), "plain file name"),
        (lambda d: d.photos.pick(limit=-1), "whole number"),
        (lambda d: d.photos.pick(limit=True), "whole number"),
        (lambda d: d.sound.play(b"x", volume=2), "from 0 to 1"),
        (lambda d: d.sound.play(b"x", volume=float("nan")), "from 0 to 1"),
        (lambda d: d.sound.play(b""), "needs some bytes"),
        (lambda d: d.ui.pick_date(mode="year"), "mode of date, time or datetime"),
        (lambda d: d.ui.pick_date(value=date(2026, 1, 2)), "takes a datetime"),
        (lambda d: d.ui.pick_date(mode="date", min=clock(1)), "takes a date"),
        (lambda d: d.ui.pick_date(mode="time", max=date(2026, 1, 2)), "takes a time"),
        (lambda d: d.ui.pick_date(value=datetime.max.replace(tzinfo=timezone(timedelta(hours=-1)))), "out of range"),
        (lambda d: d.call("info", {"n": float("nan")}), "cannot send"),
        (lambda d: d.call("info", {"n": {1}}), "cannot send"),
    ],
)
def test_a_bad_argument_fails_and_nothing_is_sent(app, call, message):
    async def main():
        device = await ganymede.device()
        with pytest.raises(DeviceError, match=message) as raised:
            await call(device)
        assert raised.value.code == "failed"
        assert app.sent == []

    run(main())


@pytest.mark.parametrize(
    "call",
    [
        lambda d, data: d.clipboard.write_image(data),
        lambda d, data: d.files.export(data, name="a"),
        lambda d, data: d.sound.play(data),
        lambda d, data: d.call("files.export", {"data": data}),
        lambda d, data: d.share(files=[{"name": "a", "data": data}]),
        lambda d, data: d.preview(
            [{"name": "a", "data": data[: len(data) // 2]}, {"name": "b", "data": data[: len(data) // 2 + 1]}]
        ),
    ],
)
def test_bytes_over_the_limit_are_not_sent(app, call):
    data = bytes(_device.MAX_BINARY_BYTES + 1)

    async def main():
        device = await ganymede.device()
        with pytest.raises(DeviceError, match="limited to 16777216 bytes") as raised:
            await call(device, data)
        assert raised.value.code == "failed"
        assert app.sent == []

    run(main())


def test_bytes_at_the_limit_go_and_come_back(app):
    data = bytes(_device.MAX_BINARY_BYTES)
    app.results = {"clipboard.readImage": b64(data)}

    async def main():
        device = await ganymede.device()
        await device.clipboard.write_image(data)
        assert await device.clipboard.read_image() == data

    run(main())


@pytest.mark.parametrize(
    "reply, message",
    [
        (b64(bytes(_device.MAX_BINARY_BYTES + 1)), "limited to"),
        ({"base64": "!!!!"}, "malformed base64"),
    ],
    ids=["too big", "not base64"],
)
def test_bytes_the_app_sends_wrong_fail(app, reply, message):
    app.results = {"clipboard.readImage": reply}

    async def main():
        device = await ganymede.device()
        with pytest.raises(DeviceError, match=message):
            await device.clipboard.read_image()

    run(main())


@pytest.mark.parametrize("reply", [[{"name": "a"}], [5]], ids=["no data", "not a file"])
def test_a_picked_file_that_is_not_one_fails(app, reply):
    app.results = {"files.pick": reply}

    async def main():
        with pytest.raises(DeviceError, match="answered a file it can't read"):
            await (await ganymede.device()).files.pick()

    run(main())


@pytest.fixture
def tokyo(monkeypatch):
    """This kernel's time zone, nine hours ahead of UTC with no summer time."""
    if not hasattr(time, "tzset"):
        pytest.skip("needs time.tzset")
    monkeypatch.setenv("TZ", "Asia/Tokyo")
    time.tzset()
    yield timezone(timedelta(hours=9))
    monkeypatch.undo()
    time.tzset()


@pytest.mark.parametrize(
    "options, params, reply, result",
    [
        (
            {"value": datetime(2026, 3, 5, 8, 30), "min": datetime(2026, 3, 1, tzinfo=timezone.utc)},
            {"mode": "datetime", "value": "2026-03-04T23:30:00.000Z", "min": "2026-03-01T00:00:00.000Z"},
            "2026-03-05T01:02:03.250Z",
            datetime(2026, 3, 5, 10, 2, 3, 250000, timezone(timedelta(hours=9))),
        ),
        (
            {"mode": "date", "title": "When", "value": date(2026, 3, 5), "min": date(2026, 3, 5), "max": date(2026, 3, 5)},
            {
                "mode": "date",
                "title": "When",
                "value": "2026-03-05T03:00:00.000Z",
                "min": "2026-03-04T15:00:00.000Z",
                "max": "2026-03-05T14:59:59.999Z",
            },
            "2026-03-04T15:00:00.000Z",
            date(2026, 3, 5),
        ),
        ({"mode": "time"}, {"mode": "time"}, "2026-03-05T23:45:00Z", clock(8, 45)),
        ({}, {"mode": "datetime"}, None, None),
    ],
    ids=["datetime", "date", "time", "dismissed"],
)
def test_pick_date_takes_and_returns_by_mode_in_this_time_zone(app, tokyo, options, params, reply, result):
    app.results = {"ui.pickDate": reply}

    async def main():
        picked = await (await ganymede.device()).ui.pick_date(**options)
        assert picked == result and type(picked) is type(result)
        assert app.sent[0]["params"] == params

    run(main())


def test_a_time_to_pick_is_todays(app, tokyo):
    async def main():
        await (await ganymede.device()).ui.pick_date(mode="time", value=clock(12, 0))
        sent = app.sent[0]["params"]["value"]
        assert sent == f"{date.today().isoformat()}T03:00:00.000Z"

    run(main())


@pytest.mark.parametrize(
    "mode, reply, result",
    [
        # A device behind this kernel, one ahead of it, and one on UTC.
        ("date", "2026-03-05T00:00:00.000+01:00", date(2026, 3, 5)),
        ("date", "2026-03-05T23:30:00.000-08:00", date(2026, 3, 5)),
        ("date", "2026-03-05T00:00:00.000+13:00", date(2026, 3, 5)),
        ("time", "2026-03-05T08:45:00.000+01:00", clock(8, 45)),
        ("time", "2026-03-05T23:15:00.000-08:00", clock(23, 15)),
        ("time", "2026-03-05T08:45:00.000+00:00", clock(8, 45)),
        # The day the device's zone moved its clocks on.
        ("date", "2026-03-29T00:00:00.000+01:00", date(2026, 3, 29)),
        ("time", "2026-03-29T03:30:00.000+02:00", clock(3, 30)),
        # An older app's answer is read here, as it was.
        ("date", "2026-03-04T23:00:00.000Z", date(2026, 3, 5)),
        ("time", "2026-03-04T23:00:00.000Z", clock(8, 0)),
        (
            "datetime",
            "2026-03-05T00:00:00.000+01:00",
            datetime(2026, 3, 5, 8, tzinfo=timezone(timedelta(hours=9))),
        ),
    ],
)
def test_a_picked_date_or_time_is_the_devices(app, tokyo, mode, reply, result):
    app.results = {"ui.pickDate": reply}

    async def main():
        picked = await (await ganymede.device()).ui.pick_date(mode=mode)
        assert picked == result and type(picked) is type(result)
        if mode == "datetime":
            assert picked.utcoffset() == timedelta(hours=9)
        else:
            assert getattr(picked, "tzinfo", None) is None

    run(main())


@pytest.mark.parametrize(
    "options",
    [
        {"value": datetime(2020, 1, 1, 12), "min": clock(9), "max": clock(17)},
        {"value": clock(12), "min": datetime(2020, 1, 1, 9), "max": datetime(2031, 5, 5, 17)},
        {
            "value": datetime(2020, 1, 1, 3, tzinfo=timezone.utc),
            "min": clock(0, tzinfo=timezone.utc),
            "max": clock(17),
        },
    ],
    ids=["a datetime value", "datetime bounds", "with time zones"],
)
def test_a_times_value_and_bounds_are_on_one_day(app, tokyo, options):
    async def main():
        await (await ganymede.device()).ui.pick_date(mode="time", **options)
        params = app.sent[0]["params"]
        today = date.today().isoformat()
        sent = [datetime.fromisoformat(params[k][:-1] + "+00:00") for k in ("value", "min", "max")]
        assert {t.astimezone().date().isoformat() for t in sent} == {today}
        hours = [t.astimezone().hour for t in sent]
        assert hours == [12, 9, 17]

    run(main())


@pytest.mark.parametrize(
    "call",
    [
        lambda d: d.clipboard.write_text("a\ud800"),
        lambda d: d.call("clipboard.writeText", {"\udc00": 1}),
    ],
    ids=["value", "key"],
)
def test_text_that_cannot_be_encoded_fails_only_its_call(app, call):
    app.answers = False

    async def main():
        device = await ganymede.device()
        waiting = asyncio.ensure_future(device.ui.prompt("m"))
        await asyncio.sleep(0.01)
        with pytest.raises(DeviceError, match="cannot send") as raised:
            await call(device)
        assert raised.value.code == "failed"
        (channel,) = app.calls
        (sent,) = channel.sent
        assert channel.closes == []
        channel.deliver({"id": sent["id"], "result": "still here"})
        assert await waiting == "still here"

    run(main())


@pytest.mark.parametrize("short_first", [True, False], ids=["short first", "long first"])
def test_each_caller_waits_its_own_time_for_an_announce(app, short_first):
    app.on_announce = lambda c: None

    async def main():
        start = time.monotonic()

        async def ask(timeout):
            found = await ganymede.device(timeout=timeout)
            return found.available, time.monotonic() - start

        times = [0.1, 0.8] if short_first else [0.8, 0.1]
        tasks = []
        for timeout in times:
            tasks.append(asyncio.ensure_future(ask(timeout)))
            await asyncio.sleep(0.01)
        short, long = tasks if short_first else tasks[::-1]
        available, took = await short
        assert not available and took < 0.6
        # The announce stays for the caller that asked for longer.
        (announce,) = app.announces
        assert announce.closes == [] and not long.done()
        await asyncio.sleep(0.2)
        app.answer()
        available, took = await long
        assert available and took < 0.8

    run(main())


def test_a_longer_wait_outlasts_the_one_that_announced(app):
    app.on_announce = lambda c: None

    async def main():
        first = asyncio.ensure_future(ganymede.device(timeout=0.1))
        await asyncio.sleep(0.01)
        start = time.monotonic()
        assert not (await ganymede.device(timeout=0.4)).available
        assert time.monotonic() - start >= 0.4
        assert not (await first).available
        assert len(app.announces) == 1 and app.announces[0].closes == [{}]

    run(main())


def test_the_reconnect_wait_changes_only_when_given(app):
    async def main():
        await ganymede.device()
        assert _device._link.timeout == 5.0
        await ganymede.device(timeout=0.1)
        await ganymede.device()
        assert _device._link.timeout == 0.1

    run(main())


def test_an_app_lost_again_is_announced_to_at_once(app):
    async def main():
        device = await ganymede.device(timeout=0.1)
        app.calls[0].hang_up()
        app.on_announce = lambda c: None
        with pytest.raises(DeviceError, match="didn't answer again"):
            await device.clipboard.read_text()
        app.on_announce = app.answer
        await ganymede.device()  # It is back, well within the fail-fast.
        app.calls[1].hang_up()
        assert await device.clipboard.read_text() is None
        assert len(app.calls) == 3

    run(main())


def test_a_comm_that_cannot_close_is_still_dropped(app):
    app.answers = False

    async def main():
        device = await ganymede.device()
        task = asyncio.ensure_future(device.ui.alert("m"))
        await asyncio.sleep(0.01)
        channel = app.calls[0]
        order = []

        def broken(*args, **kwargs):
            order.append(len(_device._link.pending))
            raise OSError("socket gone")

        channel.close = broken
        app.broken = True
        with pytest.raises(DeviceError) as raised:
            await device.ui.alert("lost")
        assert raised.value.code == "disconnected"
        with pytest.raises(DeviceError, match="went away"):
            await task
        assert order == [0]  # Nothing waits on the close.
        assert channel.comm_id not in app.comms

    run(main())


def test_a_date_that_cannot_be_read_fails(app):
    app.results = {"ui.pickDate": "soon"}

    async def main():
        with pytest.raises(DeviceError, match="can't read: soon"):
            await (await ganymede.device()).ui.pick_date()

    run(main())


def test_info_adds_the_current_state_and_keeps_what_the_hello_said(app):
    app.results = {"info": {"darkMode": True, "platform": "other", "capabilities": []}}

    async def main():
        device = await ganymede.device()
        info = await device.info()
        assert info["darkMode"] is True and info["model"] == "iPad13,4"
        assert info["platform"] == "ipados" and info["capabilities"] == list(device.capabilities)
        info["capabilities"].clear()
        assert (await device.info())["capabilities"] == list(device.capabilities)

    run(main())


def test_info_is_the_hello_without_the_method(app):
    app.hello = {**HELLO, "capabilities": []}

    async def main():
        assert (await (await ganymede.device()).info())["model"] == "iPad13,4"
        assert app.sent == []

    run(main())


def test_a_method_outside_the_remote_subset_is_never_sent(app):
    app.hello = {**HELLO, "capabilities": [*HELLO["capabilities"], "location.current", "stream.next"]}

    async def main():
        device = await ganymede.device()
        for method in ("location.current", "stream.next", "handle.close", "sound.player"):
            with pytest.raises(DeviceError) as raised:
                await device.call(method)
            assert raised.value.code == "unavailable"
        assert app.sent == []

    run(main())


@pytest.mark.parametrize(
    "reply, code, message",
    [
        (Error("denied", "the person said no"), "denied", "the person said no"),
        (Error("unavailable", "muted"), "unavailable", "muted"),
        (Error("new", "?"), "failed", "?"),
        ({"error": "boom"}, "failed", "boom"),
        ({"error": {"code": ["denied"]}}, "failed", "{'code': ['denied']}"),
    ],
)
def test_an_error_reply_raises_with_its_code(app, reply, code, message):
    app.on_call = lambda c, d: asyncio.get_running_loop().call_soon(c.deliver, {"id": d["id"], **reply})

    async def main():
        with pytest.raises(DeviceError) as raised:
            await (await ganymede.device()).ui.alert("m")
        assert (raised.value.code, str(raised.value)) == (code, message)

    run(main())


def test_cancelling_the_task_cancels_the_call(app):
    app.answers = False

    async def main():
        device = await ganymede.device()
        task = asyncio.ensure_future(device.ui.alert("m"))
        await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        call, cancel = app.sent
        assert cancel == {"id": call["id"], "cancel": True}
        app.calls[0].deliver({"id": call["id"], "result": 1})  # Late: ignored.

    run(main())


def test_a_timeout_cancels_the_call(app):
    app.answers = False

    async def main():
        device = await ganymede.device()
        with pytest.raises(DeviceError) as raised:
            await device.ui.alert("m", timeout=0.05)
        assert raised.value.code == "timeout"
        call, cancel = app.sent
        assert cancel == {"id": call["id"], "cancel": True}

    run(main())


def test_concurrent_calls_get_their_own_replies_over_one_link(app):
    app.answers = False

    async def main():
        first, second = await asyncio.gather(ganymede.device(), ganymede.device())
        assert len(app.announces) == 1 and first.available and second.available
        calls = [asyncio.ensure_future(first.call("ui.prompt", {"n": n})) for n in range(5)]
        await asyncio.sleep(0.01)
        channel = app.calls[0]
        for sent in reversed(channel.sent):
            channel.deliver({"id": sent["id"], "result": sent["params"]["n"]})
        assert await asyncio.gather(*calls) == [0, 1, 2, 3, 4]

    run(main())


def test_messages_that_answer_no_call_are_ignored(app):
    app.answers = False

    async def main():
        device = await ganymede.device()
        task = asyncio.ensure_future(device.ui.prompt("m", timeout=5))
        await asyncio.sleep(0.01)
        channel = app.calls[0]
        for data in ({}, {"id": [1]}, {"id": "1", "result": "text"}, {"pong": 1}):
            channel.deliver(data)
        channel.deliver({"id": channel.sent[0]["id"], "result": "mine"})
        assert await task == "mine"

    run(main())


def test_replies_from_another_thread_reach_the_waiting_loop(app, monkeypatch):
    """As ipykernel's subshell delivers them: handed to the loop, not set from
    the other thread, which a loop in debug mode refuses."""
    errors = []
    monkeypatch.setattr(threading, "excepthook", errors.append)
    app.on_announce = lambda c: threading.Timer(0.02, app.answer).start()
    app.on_call = lambda c, d: threading.Timer(
        0.02, c.deliver, [{"id": d["id"], "result": "ok"}]
    ).start()

    async def main():
        asyncio.get_running_loop().set_debug(True)
        start = time.monotonic()
        device = await ganymede.device()
        assert time.monotonic() - start < 2  # The answer woke it, not the timeout.
        assert await device.clipboard.read_text() == "ok"

    run(main())
    assert errors == []


@pytest.mark.parametrize("end", ["close", "send"])
def test_a_lost_app_fails_its_calls_and_the_next_call_announces_again(app, end):
    app.answers = False

    async def main():
        device = await ganymede.device()
        task = asyncio.ensure_future(device.ui.alert("m"))
        await asyncio.sleep(0.01)
        first = app.calls[0]
        if end == "close":
            first.hang_up()
            waiting = [task]
        else:
            app.broken = True
            waiting = [asyncio.ensure_future(device.ui.alert("lost")), task]
        for call in waiting:
            with pytest.raises(DeviceError) as raised:
                await call
            assert raised.value.code == "disconnected"
        app.broken, app.answers = False, True
        app.results = {"clipboard.readText": "back"}
        assert await device.clipboard.read_text() == "back"
        assert len(app.announces) == 2 and len(app.calls) == 2

    run(main())


def test_an_app_that_does_not_come_back_fails_at_once_for_a_while(app, monkeypatch):
    monkeypatch.setattr(_device, "_FAIL_FAST", 0.3)

    async def main():
        device = await ganymede.device(timeout=0.1)
        app.calls[0].hang_up()
        app.on_announce = lambda c: None
        for expected, announces in (("didn't answer again", 2), ("hasn't answered since", 2)):
            with pytest.raises(DeviceError, match=expected) as raised:
                await device.clipboard.read_text()
            assert raised.value.code == "disconnected"
            assert len(app.announces) == announces
        await asyncio.sleep(0.3)
        app.on_announce = app.answer
        assert await device.clipboard.read_text() is None
        assert len(app.announces) == 3

    run(main())


def test_an_app_that_now_has_less_is_not_sent_what_it_lost(app):
    async def main():
        device = await ganymede.device()
        app.calls[0].hang_up()
        app.hello = {**HELLO, "capabilities": ["info"]}
        with pytest.raises(DeviceError, match="isn't available from this app"):
            await device.clipboard.read_text()
        assert app.sent == []

    run(main())


def test_a_call_that_times_out_while_reconnecting_says_so(app):
    async def main():
        device = await ganymede.device(timeout=5)
        app.calls[0].hang_up()
        app.on_announce = lambda c: None
        start = time.monotonic()
        with pytest.raises(DeviceError) as raised:
            await device.clipboard.read_text(timeout=0.05)
        assert raised.value.code == "timeout"
        assert time.monotonic() - start < 2
        assert app.announces[1].closes == [{}]

    run(main())


def test_cancelling_while_the_announce_waits_closes_it_after_the_last(app):
    app.on_announce = lambda c: None

    async def main():
        first = asyncio.ensure_future(ganymede.device())
        second = asyncio.ensure_future(ganymede.device())
        await asyncio.sleep(0.01)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert app.announces[0].closes == []
        second.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second
        assert app.announces[0].closes == [{}]
        app.on_announce = app.answer
        assert (await ganymede.device()).available

    run(main())


def test_an_announce_past_its_deadline_is_not_joined(app):
    app.on_announce = lambda c: None

    async def main():
        old = _device._Announce(time.monotonic() - 1)
        old.channel = app.create_comm(target_name="ganymede.device.v1", data={"protocol": 1})
        _device._link.announcing = old
        app.on_announce = app.answer
        assert (await ganymede.device()).available
        assert old.channel.closes == [{}] and len(app.announces) == 2

    run(main())


def test_an_announce_that_cannot_open_raises_and_the_next_one_works(app):
    def fail(channel):
        raise RuntimeError("no kernel")

    app.at_once, app.on_announce = True, fail

    async def main():
        with pytest.raises(DeviceError, match="no kernel") as raised:
            await ganymede.device()
        assert raised.value.code == "failed"
        app.on_announce = app.answer
        assert (await ganymede.device()).available

    run(main())


@pytest.fixture
def quick_pings(monkeypatch):
    monkeypatch.setattr(_comm, "WAKE", 0.01)
    monkeypatch.setattr(_device, "_PING", 0.05)


def test_pings_go_only_while_calls_are_in_flight(app, quick_pings):
    app.answers = False

    async def main():
        device = await ganymede.device()
        channel = app.calls[0]
        await asyncio.sleep(0.15)
        assert channel.pings == []
        tasks = [asyncio.ensure_future(device.ui.alert("m")) for _ in range(3)]
        await asyncio.sleep(0.33)
        # One ping each time, not one per call; a pong keeps the app.
        assert 4 <= len(channel.pings) <= 7
        assert channel.pings == sorted(set(channel.pings))
        for sent in channel.sent:
            channel.deliver({"id": sent["id"], "result": None})
        await asyncio.gather(*tasks)
        count = len(channel.pings)
        await asyncio.sleep(0.15)
        assert len(channel.pings) == count and channel.closes == []

    run(main())


def test_an_app_that_answers_no_two_pings_is_dropped(app, quick_pings):
    app.answers, app.pong = False, False

    async def main():
        device = await ganymede.device()
        start = time.monotonic()
        with pytest.raises(DeviceError) as raised:
            await device.ui.alert("m")
        assert raised.value.code == "disconnected"
        assert 0.14 <= time.monotonic() - start < 2
        channel = app.calls[0]
        assert len(channel.pings) == 2 and channel.closes == [{}]
        app.answers, app.pong = True, True
        await device.ui.alert("again")
        assert len(app.calls) == 2

    run(main())


def test_an_app_dropped_by_a_ping_that_cannot_be_sent(app, quick_pings):
    app.answers = False

    async def main():
        device = await ganymede.device()
        task = asyncio.ensure_future(device.ui.alert("m"))
        await asyncio.sleep(0.01)

        def broken(data):
            raise OSError("gone")

        app.calls[0].send = broken
        with pytest.raises(DeviceError) as raised:
            await task
        assert raised.value.code == "disconnected"

    run(main())


def test_an_ipykernel_without_subshells_is_refused_at_once(app, monkeypatch):
    monkeypatch.setattr(_device, "lacks_subshells", lambda: True)

    async def main():
        start = time.monotonic()
        with pytest.raises(DeviceError, match="ipykernel 7") as raised:
            await ganymede.device(timeout=5)
        assert raised.value.code == "unavailable"
        assert time.monotonic() - start < 1 and app.announces == []

    run(main())


def test_a_reply_runs_no_cell_events(app, monkeypatch):
    """comm runs pre_execute and post_execute around ``on_msg``, where
    matplotlib would show and close the running cell's figure."""
    events = []
    shell = SimpleNamespace(events=SimpleNamespace(trigger=events.append))
    monkeypatch.setattr(IPython, "get_ipython", lambda: shell)

    async def main():
        await (await ganymede.device()).ui.alert("m")

    run(main())
    assert events == []


def idle():
    """As if the app had said nothing for a while."""
    _device._link.heard = float("-inf")


@pytest.fixture
def quick_probe(monkeypatch):
    monkeypatch.setattr(_device, "_PROBE", 0.2)


def test_a_reloaded_page_is_dropped_and_the_new_one_answers(app, quick_probe):
    async def main():
        before = await ganymede.device()
        (old,) = app.calls
        app.pong = False  # The page reloaded: no comm_close, and no pong.
        idle()
        after = await ganymede.device()
        assert after.available and len(app.announces) == 2
        _, new = app.calls
        assert len(old.pings) == 1 and old.closes == [{}]
        app.results = {"clipboard.readText": "new page"}
        assert await after.clipboard.read_text() == "new page"
        # A Device from before goes over the new link too.
        assert await before.clipboard.read_text() == "new page"
        assert old.sent == [] and len(new.sent) == 2

    run(main())


def test_a_reload_with_no_app_after_it_is_unavailable_in_time(app, quick_probe):
    async def main():
        await ganymede.device()
        app.pong, app.on_announce = False, lambda c: None
        idle()
        start = time.monotonic()
        assert not (await ganymede.device(timeout=0.5)).available
        assert 0.5 <= time.monotonic() - start < 2
        assert app.calls[0].closes == [{}] and len(app.announces) == 2

    run(main())


def test_an_idle_live_app_is_pinged_once_and_kept(app):
    async def main():
        await ganymede.device()
        idle()
        start = time.monotonic()
        assert (await ganymede.device()).available
        assert time.monotonic() - start < 0.9  # The pong ends the wait.
        # It has just answered, so no second ping.
        assert (await ganymede.device()).available
        (channel,) = app.calls
        assert len(channel.pings) == 1 and channel.closes == []
        assert len(app.announces) == 1

    run(main())


def test_recent_traffic_and_plain_calls_send_no_ping(app):
    async def main():
        device = await ganymede.device()
        (channel,) = app.calls
        idle()
        await device.clipboard.read_text()
        assert channel.pings == []  # A call doesn't ping.
        await ganymede.device()
        assert channel.pings == []  # Its reply was just now.
        idle()
        await ganymede.device()
        assert len(channel.pings) == 1

    run(main())


@pytest.mark.parametrize("live", [True, False], ids=["live app", "silent app"])
def test_callers_at_once_share_one_ping(app, quick_probe, live):
    async def main():
        await ganymede.device()
        app.pong = live
        idle()
        devices = await asyncio.gather(*(ganymede.device() for _ in range(3)))
        assert all(device.available for device in devices)
        old = app.calls[0]
        assert len(old.pings) == 1
        assert len(app.announces) == len(app.calls) == (1 if live else 2)
        assert app.calls[-1].closes == []

    run(main())


def test_a_late_answer_keeps_the_link_for_the_caller_still_waiting(app):
    async def main():
        await ganymede.device()
        (channel,) = app.calls
        app.pong = False
        idle()
        patient = asyncio.ensure_future(ganymede.device())
        hasty = await ganymede.device(timeout=0.1)
        assert not hasty.available and channel.closes == []
        channel.deliver({"pong": channel.pings[0]})
        assert (await patient).available
        assert channel.closes == [] and len(channel.pings) == 1

    run(main())


def test_a_ping_nobody_waited_out_still_drops_a_silent_app(app, quick_probe):
    async def main():
        await ganymede.device()
        app.pong = False
        idle()
        assert not (await ganymede.device(timeout=0.05)).available
        await asyncio.sleep(0.3)
        assert (await ganymede.device(timeout=0.05)).available
        assert app.calls[0].closes == [{}] and len(app.calls) == 2

    run(main())


def test_an_answer_on_a_dropped_comm_does_not_matter(app, quick_probe):
    async def main():
        await ganymede.device()
        app.pong = False
        idle()
        device = await ganymede.device()
        old, new = app.calls
        app.answers = False
        waiting = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.05)
        (sent,) = new.sent
        old.deliver({"pong": old.pings[0]})
        old.deliver({"id": sent["id"], "result": "old"})
        old.hang_up()
        await asyncio.sleep(0.05)
        assert not waiting.done() and new.closes == []
        new.deliver({"id": sent["id"], "result": "new"})
        assert await waiting == "new"

    run(main())


def test_a_link_with_calls_waiting_is_left_to_their_pings(app, quick_probe):
    async def main():
        device = await ganymede.device()
        (channel,) = app.calls
        app.answers = app.pong = False
        idle()
        waiting = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.05)
        assert (await ganymede.device()).available
        assert channel.pings == [] and channel.closes == [] and not waiting.done()
        channel.deliver({"id": channel.sent[0]["id"], "result": "slow"})
        assert await waiting == "slow"
        # A call made while a ping is out keeps the link as well.
        idle()
        probing = asyncio.ensure_future(ganymede.device())
        await asyncio.sleep(0.05)
        waiting = asyncio.ensure_future(device.clipboard.read_text())
        assert (await probing).available
        assert len(channel.pings) == 1 and channel.closes == [] and not waiting.done()
        channel.deliver({"id": channel.sent[1]["id"], "result": "slow"})
        assert await waiting == "slow"

    run(main())
