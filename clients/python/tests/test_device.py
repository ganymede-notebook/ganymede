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
        self.silent = False  # Takes what is sent and answers no ping.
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
                if self.app.pong and not self.silent:
                    pong = {"pong": data["ping"]}
                    if self.app.at_once:
                        self.deliver(pong)
                    else:
                        asyncio.get_running_loop().call_soon(self.deliver, pong)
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


@pytest.mark.parametrize("zone", [None, "UTC", "Asia/Tokyo"], ids=["naive", "UTC", "Tokyo"])
@pytest.mark.parametrize("mode", ["date", "time", "datetime"])
def test_a_pandas_timestamp_is_a_datetime(app, tokyo, mode, zone):
    pd = pytest.importorskip("pandas")
    value = pd.Timestamp("2026-03-05 08:30", tz=zone)

    async def main():
        ui = (await ganymede.device()).ui
        await ui.pick_date(mode=mode, value=value)
        await ui.pick_date(mode=mode, value=value.to_pydatetime())
        first, second = app.sent
        assert first["params"] == second["params"] and "value" in first["params"]

    run(main())


@pytest.mark.parametrize("option", ["value", "min", "max"])
@pytest.mark.parametrize("mode", ["date", "time", "datetime"])
def test_pandas_nat_is_refused(app, mode, option):
    pd = pytest.importorskip("pandas")

    async def main():
        ui = (await ganymede.device()).ui
        with pytest.raises(DeviceError) as raised:
            await ui.pick_date(mode=mode, **{option: pd.NaT})
        assert raised.value.code == "failed" and app.sent == []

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
        old = _device._Announce(-1)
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


def idle(seconds=float("inf")):
    """As if the app had said nothing for ``seconds``."""
    _device._link.heard = time.monotonic() - seconds


@pytest.fixture
def quick(app, monkeypatch):
    """A short ping and announce."""
    monkeypatch.setattr(_device, "_PROBE", 0.1)
    _device._link.timeout = 0.3
    app.results = {"clipboard.readText": "ok"}


async def until(condition):
    end = time.monotonic() + 2
    while not condition():
        assert time.monotonic() < end, "never happened"
        await asyncio.sleep(0.005)


async def reloaded(app):
    """A linked Device whose page then reloaded: its comm answers nothing, and
    nothing answers an announce until ``app.on_announce`` says so."""
    device = await ganymede.device()
    (old,) = app.calls
    old.silent = True
    app.on_announce = lambda c: None
    idle()
    return device, old


async def suspect(app):
    """A link whose ping went unanswered, with ``device()`` and a call waiting
    on an announce nothing has answered."""
    device, old = await reloaded(app)
    connecting = asyncio.ensure_future(ganymede.device())
    await until(lambda: len(app.announces) == 2)
    value = asyncio.ensure_future(device.clipboard.read_text())
    await asyncio.sleep(0.02)
    # Kept while we announce, and nothing is sent on it.
    assert old.closes == [] and old.sent == [] and not value.done()
    return old, connecting, value


def test_the_waits_are_a_second():
    assert (_device._IDLE, _device._PROBE, _device._FAIL_FAST) == (1.0, 1.0, 10.0)


def test_device_pings_an_open_link_every_time(app, quick):
    async def main():
        await ganymede.device()
        (channel,) = app.calls
        assert channel.pings == []  # Connecting announces; there is nothing to ping.
        for count in (1, 2):  # Just heard from, and pinged all the same.
            assert (await ganymede.device()).available
            assert len(channel.pings) == count
        assert channel.closes == [] and len(app.announces) == 1

    run(main())


def test_a_call_pings_only_after_a_seconds_silence(app, quick):
    async def main():
        device = await ganymede.device()
        (channel,) = app.calls
        idle(0.9)
        assert await device.clipboard.read_text() == "ok"
        assert channel.pings == []
        idle(1.1)
        assert await device.clipboard.read_text() == "ok"
        assert len(channel.pings) == 1 and channel.closes == []
        assert len(app.announces) == 1

    run(main())


@pytest.mark.parametrize("first", ["device", "call"])
def test_a_reloaded_page_is_found_silent_and_the_new_one_answers(app, quick, first):
    async def main():
        device, old = await reloaded(app)
        app.on_announce = app.answer
        if first == "device":
            assert (await ganymede.device()).available
        assert await device.clipboard.read_text() == "ok"
        _, new = app.calls
        assert len(old.pings) == 1 and old.closes == [{}] and old.sent == []
        assert len(new.sent) == 1 and len(app.announces) == 2

    run(main())


def test_the_ping_waits_no_longer_than_the_announce(app):
    async def main():
        _device._link.timeout = 0.1
        await reloaded(app)
        app.on_announce = app.answer
        start = time.monotonic()
        assert (await ganymede.device()).available
        assert 0.1 <= time.monotonic() - start < 0.8  # Not the whole second.

    run(main())


@pytest.mark.parametrize("end", ["close", "send"])
def test_a_link_gone_under_its_ping_is_announced_for_at_once(app, monkeypatch, end):
    monkeypatch.setattr(_device, "_PROBE", 30)
    _device._link.timeout = 30

    async def main():
        _, old = await reloaded(app)
        if end == "send":

            def refuse(data):
                raise OSError("no")

            old.send = refuse
        connecting = asyncio.ensure_future(ganymede.device())
        await asyncio.sleep(0.02)
        if end == "close":
            old.hang_up()
        await until(lambda: len(app.announces) == 2)
        # Gone, not silent: dropped before the announce ends.
        assert _device._link.channel is None
        app.answer()
        assert (await connecting).available

    run(main())


def test_a_silent_comm_is_closed_once_another_is_taken(app, quick):
    async def main():
        old, connecting, value = await suspect(app)
        new = app.answer()
        assert (await connecting).available and await value == "ok"
        assert old.closes == [{}] and old.sent == [] and len(new.sent) == 1

    run(main())


@pytest.mark.parametrize("swap", [True, False], ids=["speaks, then swaps", "only closes"])
def test_what_the_silent_comm_does_leaves_the_announce_waiting(app, quick, swap):
    async def main():
        old, connecting, value = await suspect(app)
        if swap:  # A slow page that ran the cell, as frontend.ts does it.
            old.deliver({"pong": old.pings[0]})
            await asyncio.sleep(0.02)
            assert not connecting.done() and not value.done() and old.sent == []
        old.hang_up()
        await asyncio.sleep(0.02)
        assert not connecting.done() and app.announces[1].closes == []
        new = app.answer()
        assert (await connecting).available and await value == "ok"
        assert old.sent == [] and len(new.sent) == 1 and len(app.announces) == 2

    run(main())


def test_a_slow_page_that_spoke_keeps_its_link(app, quick):
    """Another client's cell reaches no page, but the one that was slow is there."""

    async def main():
        old, connecting, value = await suspect(app)
        old.deliver({"pong": old.pings[0]})
        await asyncio.sleep(0.02)
        assert app.announces[1].closes == []  # Its answer may still come.
        assert (await connecting).available and await value == "ok"
        assert app.announces[1].closes == [{}] and len(app.announces) == 2
        assert app.answer().closes == [{"error": "taken"}]
        assert old.closes == [] and len(old.sent) == 1

    run(main())


@pytest.mark.parametrize("spoke", [False, True], ids=["silent", "spoke, then closed"])
def test_a_comm_that_is_silent_or_closed_at_the_timeout_is_no_link(app, quick, spoke):
    async def main():
        old, connecting, value = await suspect(app)
        if spoke:
            old.deliver({"pong": old.pings[0]})
            old.hang_up()
        assert not (await connecting).available
        with pytest.raises(DeviceError) as raised:
            await value
        assert raised.value.code == "disconnected"
        assert old.sent == [] and _device._link.channel is None
        assert spoke or old.closes == [{}]

    run(main())


def test_all_who_wait_share_one_ping_and_one_announce(app, quick):
    async def main():
        device, old = await reloaded(app)
        app.on_announce = app.answer
        first, second, value = await asyncio.gather(
            ganymede.device(), ganymede.device(), device.clipboard.read_text()
        )
        assert first.available and second.available and value == "ok"
        assert len(old.pings) == 1 and len(app.announces) == 2

    run(main())


def test_a_call_just_after_the_app_spoke_joins_the_ping(app, quick):
    async def main():
        device = await ganymede.device()
        (channel,) = app.calls
        channel.silent = True
        connecting = asyncio.ensure_future(ganymede.device())
        value = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.02)
        assert channel.sent == [] and len(channel.pings) == 1
        channel.deliver({"pong": channel.pings[0]})
        assert (await connecting).available and await value == "ok"
        assert len(app.announces) == 1

    run(main())


@pytest.mark.parametrize("during", ["ping", "announce"])
def test_a_cancelled_caller_stops_at_once_and_the_wait_goes_on(app, quick, during):
    async def main():
        device, old = await reloaded(app)
        stopped = asyncio.ensure_future(device.clipboard.read_text())
        other = asyncio.ensure_future(device.clipboard.read_text())
        if during == "announce":
            await until(lambda: len(app.announces) == 2)
        else:
            await asyncio.sleep(0.02)
        stopped.cancel()
        start = time.monotonic()
        with pytest.raises(asyncio.CancelledError):
            await stopped
        assert time.monotonic() - start < 0.05 and not other.done()
        await until(lambda: len(app.announces) == 2)
        app.answer()
        assert await other == "ok"
        assert len(old.pings) == 1 and len(app.announces) == 2

    run(main())


def test_those_who_joined_an_unanswered_announce_announce_once_more(app, quick):
    async def main():
        device, old = await reloaded(app)
        # A cell from before the reload: its announce carries the old session.
        before = asyncio.ensure_future(device.clipboard.read_text())
        await until(lambda: len(app.announces) == 2)
        # The reloaded page's cells come while that one waits.
        connecting = asyncio.ensure_future(ganymede.device())
        value = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.02)
        app.on_announce = app.answer
        with pytest.raises(DeviceError) as raised:
            await before
        assert raised.value.code == "disconnected"
        assert (await connecting).available and await value == "ok"
        assert len(app.announces) == 3  # One more, shared.

    run(main())


def test_joined_callers_announce_once_more_and_no_more(app, quick):
    async def main():
        app.on_announce = lambda c: None
        devices = await asyncio.gather(ganymede.device(), ganymede.device())
        assert not any(device.available for device in devices)
        assert len(app.announces) == 2

    run(main())


def test_a_call_that_found_a_link_starts_no_fail_fast(app, quick):
    async def main():
        device, _ = await reloaded(app)
        # A cell from before the reload, which the new page doesn't answer.
        with pytest.raises(DeviceError, match="didn't answer again"):
            await device.clipboard.read_text()
        app.on_announce = app.answer
        assert await device.clipboard.read_text() == "ok"  # The next cell's.
        assert len(app.announces) == 3

    run(main())


def test_device_starts_no_fail_fast(app, quick):
    async def main():
        device = await ganymede.device()
        app.calls[0].hang_up()
        app.on_announce = lambda c: None
        assert not (await ganymede.device()).available
        app.on_announce = app.answer
        assert await device.clipboard.read_text() == "ok"

    run(main())


def test_a_link_with_calls_waiting_is_not_pinged(app, quick):
    async def main():
        device = await ganymede.device()
        (channel,) = app.calls
        app.answers = False
        first = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.02)
        channel.silent = True
        idle()
        assert (await ganymede.device()).available
        second = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.15)
        assert channel.pings == [] and channel.closes == []
        for sent in channel.sent:
            channel.deliver({"id": sent["id"], "result": "slow"})
        assert await asyncio.gather(first, second) == ["slow", "slow"]

    run(main())


@pytest.mark.parametrize("when", ["before the ping", "while the ping waits"])
def test_a_call_encoding_its_params_is_in_flight(app, quick, monkeypatch, when):
    """A call on another thread, as a subshell's cell makes it: past its link
    check and not yet sent."""
    checked, go_on = threading.Event(), threading.Event()
    encoding, send = threading.Event(), threading.Event()
    reconnect, encode = _device._reconnect, _device._encode

    async def held_reconnect(*args):
        await reconnect(*args)
        checked.set()
        assert go_on.wait(2)

    def held_encode(value):
        encoding.set()
        assert send.wait(2)
        return encode(value)

    async def main():
        device = await ganymede.device()
        (channel,) = app.calls
        monkeypatch.setattr(_device, "_reconnect", held_reconnect)
        monkeypatch.setattr(_device, "_encode", held_encode)
        results = []
        thread = threading.Thread(
            target=lambda: results.append(run(device.clipboard.read_text()))
        )
        thread.start()
        try:
            await until(checked.is_set)
            channel.silent = True
            idle()
            if when == "before the ping":
                go_on.set()
                await until(encoding.is_set)
            connecting = asyncio.ensure_future(ganymede.device())
            await asyncio.sleep(0.02)
            go_on.set()
            await until(encoding.is_set)
            assert (await connecting).available
            assert len(channel.pings) == (0 if when == "before the ping" else 1)
            assert channel.closes == [] and len(app.announces) == 1
        finally:
            go_on.set()
            send.set()
            await until(lambda: not thread.is_alive())
        assert results == ["ok"]

    run(main())


def test_a_caller_out_of_time_leaves_the_silent_comm_unused(app, quick):
    """``timeout`` ends the caller's wait, not the announce's time."""

    async def main():
        device, old = await reloaded(app)
        start = time.monotonic()
        assert not (await ganymede.device(timeout=0.2)).available
        assert 0.2 <= time.monotonic() - start < 1
        assert old.closes == [] and app.announces[1].closes == [{}]
        app.on_announce = app.answer
        assert await device.clipboard.read_text() == "ok"
        assert old.sent == [] and old.closes == [{}] and len(old.pings) == 2

    run(main())


def test_a_comm_that_spoke_is_the_link_when_the_callers_time_ends(app, quick):
    async def main():
        _, old = await reloaded(app)
        connecting = asyncio.ensure_future(ganymede.device(timeout=0.25))
        await until(lambda: len(app.announces) == 2)
        old.deliver({"pong": old.pings[0]})
        assert (await connecting).available
        assert old.closes == [] and app.announces[1].closes == [{}]

    run(main())


def test_a_callers_short_time_ends_its_wait_for_the_ping(app):
    async def main():
        await ganymede.device()
        (channel,) = app.calls
        channel.silent = True
        app.on_announce = lambda c: None
        patient = asyncio.ensure_future(ganymede.device())
        await asyncio.sleep(0.01)
        start = time.monotonic()
        hasty = await ganymede.device(timeout=0.05)
        assert time.monotonic() - start < 0.5  # Not the ping's whole second.
        # It gave up on the ping in time to announce, and then on that too.
        assert not hasty.available and channel.closes == []
        assert app.announces[1].closes == [{}]
        channel.deliver({"pong": channel.pings[0]})
        assert (await patient).available
        assert channel.closes == [] and len(channel.pings) == 1 and len(app.announces) == 2

    run(main())


def test_a_ping_nobody_waited_out_is_followed_by_an_announce(app, quick):
    async def main():
        await ganymede.device()
        app.calls[0].silent = True
        stopped = asyncio.ensure_future(ganymede.device())
        await asyncio.sleep(0.02)
        stopped.cancel()
        with pytest.raises(asyncio.CancelledError):
            await stopped
        await asyncio.sleep(0.15)
        assert (await ganymede.device(timeout=0.05)).available
        assert app.calls[0].closes == [{}] and len(app.calls) == 2

    run(main())


@pytest.mark.parametrize(
    "how", ["device 0.5 s", "device 1 s", "a call with 1 s"]
)
def test_a_short_timeout_still_finds_a_reloaded_page(app, how):
    app.results = {"clipboard.readText": "ok"}

    async def main():
        device, old = await reloaded(app)
        app.on_announce = app.answer
        if how == "a call with 1 s":
            assert await device.clipboard.read_text(timeout=1) == "ok"
        else:
            seconds = 0.5 if how == "device 0.5 s" else 1
            assert (await ganymede.device(timeout=seconds)).available
        assert len(old.pings) == 1 and old.closes == [{}] and len(app.calls) == 2

    run(main())


def test_a_new_cell_that_joined_an_old_cells_ping_announces_once_more(app, quick):
    async def main():
        device, old = await reloaded(app)
        # A cell from before the reload, waiting on the ping.
        before = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.02)
        assert len(old.pings) == 1 and len(app.announces) == 1
        connecting = asyncio.ensure_future(ganymede.device())
        await until(lambda: len(app.announces) == 2)  # The old cell's.
        app.on_announce = app.answer
        with pytest.raises(DeviceError):
            await before
        assert (await connecting).available
        assert len(old.pings) == 1 and len(app.announces) == 3

    run(main())


def test_a_late_pong_during_the_announce_sends_a_new_call_nowhere(app, quick):
    async def main():
        old, connecting, value = await suspect(app)
        old.deliver({"pong": old.pings[0]})
        device = _device.Device(_device._link, _device._link.hello)
        later = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.02)
        assert old.sent == [] and not later.done()
        new = app.answer()
        assert (await connecting).available
        assert await value == "ok" and await later == "ok"
        assert old.sent == [] and len(new.sent) == 2

    run(main())


def test_an_announce_that_cannot_open_drops_the_silent_comm(app, quick, monkeypatch):
    def refuse(**kwargs):
        raise OSError("no socket")

    async def main():
        _, old = await reloaded(app)
        monkeypatch.setattr(comm, "create_comm", refuse)
        with pytest.raises(DeviceError, match="cannot announce") as raised:
            await ganymede.device()
        assert raised.value.code == "failed"
        assert old.closes == [{}] and _device._link.channel is None

    run(main())


def test_an_interrupt_in_the_wait_abandons_the_call(app, monkeypatch):
    """The apps' Python can raise KeyboardInterrupt where ipykernel cancels."""

    async def interrupted(*args):
        raise KeyboardInterrupt

    app.answers = False

    async def main():
        device = await ganymede.device()
        monkeypatch.setattr(_device, "wait", interrupted)
        with pytest.raises(KeyboardInterrupt):
            await device.clipboard.read_text()
        (channel,) = app.calls
        call, cancel = channel.sent
        assert cancel == {"id": call["id"], "cancel": True}
        assert _device._link.pending == {}

    run(main())


def test_an_answer_on_a_dropped_comm_does_not_matter(app, quick):
    async def main():
        _, old = await reloaded(app)
        app.on_announce = app.answer
        device = await ganymede.device()
        _, new = app.calls
        app.answers = False
        waiting = asyncio.ensure_future(device.clipboard.read_text())
        await asyncio.sleep(0.02)
        (sent,) = new.sent
        old.deliver({"pong": old.pings[0]})
        old.deliver({"id": sent["id"], "result": "old"})
        old.hang_up()
        await asyncio.sleep(0.02)
        assert not waiting.done() and new.closes == []
        new.deliver({"id": sent["id"], "result": "new"})
        assert await waiting == "new"

    run(main())


def test_a_link_made_again_inside_the_fail_fast_is_used(app, quick):
    async def main():
        device = await ganymede.device()
        app.calls[0].hang_up()
        app.on_announce = lambda c: None
        with pytest.raises(DeviceError, match="didn't answer again"):
            await device.clipboard.read_text()
        app.on_announce = app.answer
        await ganymede.device()
        idle()  # The next call pings it: the fail-fast is for no link at all.
        assert await device.clipboard.read_text() == "ok"
        assert len(app.calls[1].pings) == 1

    run(main())


def test_a_caller_on_the_ping_takes_a_link_made_meanwhile(app, quick):
    async def main():
        await reloaded(app)
        app.on_announce = app.answer
        patient = asyncio.ensure_future(ganymede.device())
        await asyncio.sleep(0)
        hasty = await ganymede.device(timeout=0.08)
        assert hasty.available
        assert (await patient).available
        assert len(app.announces) == 2 and app.calls[1].closes == []

    run(main())


def test_a_short_caller_does_not_end_the_announce_for_others(app, quick):
    async def main():
        _, old = await reloaded(app)
        patient = asyncio.ensure_future(ganymede.device())
        await until(lambda: len(app.announces) == 2)
        hasty = asyncio.ensure_future(ganymede.device(timeout=0.05))
        await asyncio.sleep(0.01)
        old.deliver({"pong": old.pings[0]})
        await hasty
        assert not patient.done()
        new = app.answer()
        assert (await patient).available
        assert old.closes == [{}] and new.closes == []

    run(main())


def test_a_message_from_the_app_restarts_the_quiet_second(app, quick):
    async def main():
        device = await ganymede.device()
        (channel,) = app.calls
        idle(1.1)
        await device.clipboard.read_text()
        await device.clipboard.read_text()
        assert len(channel.pings) == 1

    run(main())
