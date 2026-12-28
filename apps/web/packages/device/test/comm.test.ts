// The remote transport against a fake `jupyter.comm` and a fake app
// frontend: the announce, the calls comm the app opens back, replies,
// cancels, a second app turned away, and the app going away.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  ANNOUNCE_TARGET,
  CALLS_TARGET,
  type CommApiLike,
  type CommLike,
  type CommMessageLike,
  connectDevice,
  REMOTE_METHODS,
} from "../src/comm.ts";
import type { Device } from "../src/device.ts";
import { DeviceError } from "../src/errors.ts";

class FakeComm implements CommLike {
  closed = false;
  sent: Record<string, unknown>[] = [];
  closedWith: Record<string, unknown> | undefined;
  #onMsg: ((msg: CommMessageLike) => void)[] = [];
  #onClose: ((msg: CommMessageLike) => void)[] = [];
  /** What the other end gets: the app's handler for kernel sends. */
  peer: ((data: Record<string, unknown>) => void) | undefined;

  send(data: Record<string, unknown> = {}): void {
    if (this.closed) throw new Error("send on a closed comm");
    this.sent.push(data);
    this.peer?.(data);
  }
  close(data: Record<string, unknown> = {}): void {
    if (this.closed) return;
    this.closed = true;
    this.closedWith = data;
  }
  onMsg(handler: (msg: CommMessageLike) => void): void {
    this.#onMsg.push(handler);
  }
  onClose(handler: (msg: CommMessageLike) => void): void {
    this.#onClose.push(handler);
  }
  /** A message from the other end. */
  receive(data: Record<string, unknown>): void {
    for (const h of this.#onMsg) h({ data });
  }
  /** The other end closes it. */
  remoteClose(): void {
    this.closed = true;
    for (const h of this.#onClose) h({ data: {} });
  }
}

const HELLO = { platform: "ipados", appVersion: "0.3", capabilities: ["clipboard.readText", "clipboard.writeText", "secrets.get", "sound.player", "ui.actionSheet"] };

/**
 * cdp-kernel's comm API with an app on the other side: on each announce it
 * opens a calls comm back (when `answer` is on), and answers calls with
 * `reply`, from a microtask, as a websocket would.
 */
function fakeKernel(options: { answer?: boolean; reply?: (msg: Record<string, unknown>) => Record<string, unknown> | null } = {}) {
  let target: ((comm: CommLike, msg: CommMessageLike) => void) | undefined;
  const announces: FakeComm[] = [];
  const calls: FakeComm[] = [];
  const state = { answer: options.answer ?? true, pong: true, registered: 0 };
  const api: CommApiLike = {
    open(name, data) {
      assert.equal(name, ANNOUNCE_TARGET);
      assert.deepEqual(data, { protocol: 1 });
      const announce = new FakeComm();
      announces.push(announce);
      if (state.answer) queueMicrotask(() => openCalls());
      return announce;
    },
    registerTarget(name, handler) {
      assert.equal(name, CALLS_TARGET);
      state.registered++;
      target = handler;
    },
  };
  function openCalls(hello: Record<string, unknown> = HELLO): FakeComm {
    const comm = new FakeComm();
    comm.peer = (data) => {
      if (data.cancel) return;
      if (typeof data.ping === "number") {
        if (state.pong) queueMicrotask(() => comm.receive({ pong: data.ping }));
        return;
      }
      const answer = options.reply?.(data);
      if (answer) queueMicrotask(() => comm.receive({ id: data.id, ...answer }));
    };
    calls.push(comm);
    target!(comm, { data: hello });
    return comm;
  }
  return { api, announces, calls, state, openCalls };
}

test("connectDevice announces, takes the app's calls comm, and offers only the remote subset", async () => {
  const kernel = fakeKernel({ reply: (msg) => (msg.method === "clipboard.readText" ? { result: "from the iPad" } : { result: null }) });
  const device = await connectDevice(kernel.api);
  assert.equal(kernel.announces.length, 1);
  assert.equal(kernel.announces[0].closed, true, "the announce closes once answered");
  assert.equal(device.has("clipboard.readText"), true);
  assert.equal(device.has("secrets.get"), false, "not in SUPPORT, so not remote");
  assert.equal(device.has("sound.player"), false);
  assert.equal(await device.clipboard.readText(), "from the iPad");
  assert.deepEqual(kernel.calls[0].sent[0], { id: 1, method: "clipboard.readText", params: {} });
  assert.equal((await device.info()).platform, "ipados");
  assert.ok(REMOTE_METHODS.has("clipboard.readText") && !REMOTE_METHODS.has("hello"));
});

test("with no app answering, connectDevice gives a device whose calls reject unavailable", async () => {
  const kernel = fakeKernel({ answer: false });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  assert.equal(kernel.announces[0].closed, true);
  await assert.rejects(device.clipboard.readText(), (err) => err instanceof DeviceError && err.code === "unavailable");
});

test("errors carry their code, binary results decode, and a late or second app is turned away", async () => {
  const kernel = fakeKernel({
    reply: (msg) =>
      msg.method === "clipboard.readImage" ? { result: { base64: "AQI=" } } : { error: { code: "denied", message: "no" } },
  });
  const device = await connectDevice(kernel.api);
  await assert.rejects(device.clipboard.writeText("x"), (err) => err instanceof DeviceError && err.code === "denied" && err.message === "no");
  const second = kernel.openCalls();
  assert.deepEqual(second.closedWith, { error: "taken" });
  kernel.calls[0].peer = (data) => {
    if (typeof data.ping === "number") return;
    queueMicrotask(() => kernel.calls[0].receive(data.id === 3 ? { id: 3, error: "denied" } : { id: data.id, result: { base64: "!!" } }));
  };
  await assert.rejects(device.clipboard.readText(), (err) => err instanceof DeviceError && err.code === "failed", "a result that fails to decode rejects");
  await assert.rejects(device.clipboard.readText(), (err) => err instanceof DeviceError && err.code === "failed" && err.message === "denied");
  const bad = kernel.openCalls({ nonsense: true });
  assert.equal(bad.closed, true);
});

test("an abort sends a cancel and rejects at once; a late reply is dropped", async () => {
  const kernel = fakeKernel({ reply: () => null });
  const device = await connectDevice(kernel.api);
  const controller = new AbortController();
  const pending = device.clipboard.readText({ signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await assert.rejects(pending, (err) => err instanceof DeviceError && err.code === "cancelled");
  assert.deepEqual(kernel.calls[0].sent.at(-1), { id: 1, cancel: true });
  kernel.calls[0].receive({ id: 1, result: "late" });
  // What AbortSignal.timeout() aborts with; its own timer doesn't keep the test alive.
  const timeout = new AbortController();
  setTimeout(() => timeout.abort(new DOMException("timed out", "TimeoutError")), 5);
  await assert.rejects(
    device.clipboard.readText({ signal: timeout.signal }),
    (err) => err instanceof DeviceError && err.code === "timeout",
  );
});

test("when the app goes away, calls in flight reject disconnected and the next call announces again", async () => {
  const kernel = fakeKernel({ reply: (msg) => (msg.method === "clipboard.readText" && msg.id !== 1 ? { result: "back" } : null) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  const pending = device.clipboard.readText();
  await new Promise((resolve) => setTimeout(resolve, 0));
  kernel.calls[0].remoteClose();
  await assert.rejects(pending, (err) => err instanceof DeviceError && err.code === "disconnected");
  assert.equal(await device.clipboard.readText(), "back");
  assert.equal(kernel.announces.length, 2);
  assert.equal(kernel.calls.length, 2);
  kernel.calls[1].remoteClose();
  kernel.state.answer = false;
  await assert.rejects(device.clipboard.readText(), (err) => err instanceof DeviceError && err.code === "disconnected");
});

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test("connecting again from another cell reuses the link and its calls target", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const first = await connectDevice(kernel.api);
  const second = await connectDevice(kernel.api);
  assert.equal(kernel.state.registered, 1);
  assert.equal(kernel.announces.length, 1, "the open calls comm is reused");
  assert.equal(await first.clipboard.readText(), "ok");
  assert.equal(await second.clipboard.readText(), "ok");
});

test("an app that answers pings keeps a slow call alive; one that goes silent is dropped", async () => {
  const kernel = fakeKernel({ reply: () => null });
  const device = await connectDevice(kernel.api, { pingMs: 25 });
  const slow = device.clipboard.readText();
  let settled = false;
  slow.catch(() => {}).finally(() => (settled = true));
  await tick(150);
  assert.equal(settled, false, "pongs keep it waiting");
  assert.ok(kernel.calls[0].sent.some((m) => typeof m.ping === "number"));
  kernel.state.pong = false;
  await assert.rejects(slow, (err) => err instanceof DeviceError && err.code === "disconnected");
  assert.equal(kernel.calls[0].closed, true);
});

test("after a failed reconnect, calls fail at once until the retry window passes", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 10, retryMs: 30 });
  kernel.state.answer = false;
  kernel.calls[0].remoteClose();
  await assert.rejects(device.clipboard.readText(), (err) => err instanceof DeviceError && err.code === "disconnected");
  assert.equal(kernel.announces.length, 2);
  await assert.rejects(device.clipboard.readText(), (err) => err instanceof DeviceError && err.code === "disconnected");
  assert.equal(kernel.announces.length, 2, "no second announce inside the window");
  await tick(35);
  kernel.state.answer = true;
  assert.equal(await device.clipboard.readText(), "ok");
  assert.equal(kernel.announces.length, 3);
});

test("a reconnect stops waiting when the caller's signal aborts", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 1000 });
  kernel.state.answer = false;
  kernel.calls[0].remoteClose();
  const controller = new AbortController();
  const call = device.clipboard.readText({ signal: controller.signal });
  await tick(5);
  controller.abort();
  await assert.rejects(call, (err) => err instanceof DeviceError && err.code === "cancelled");
  // Let the announce run out so the test ends cleanly.
  kernel.openCalls();
});

/** A clock for `performance.now`, so a link goes idle without a sleep. */
function fakeClock(t: TestContext) {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  return { advance: (ms: number) => (now += ms) };
}

const pings = (comm: FakeComm) => comm.sent.filter((m) => typeof m.ping === "number").length;
/** The page went away without a word: its comm takes sends and answers none. */
const reload = (comm: FakeComm) => (comm.peer = undefined);
const rejectsWith = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (err) => err instanceof DeviceError && err.code === code);

test("after a page reload, connectDevice finds the old link silent and announces again", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  await connectDevice(kernel.api, { timeoutMs: 30 });
  reload(kernel.calls[0]);
  const device = await connectDevice(kernel.api);
  assert.equal(pings(kernel.calls[0]), 1);
  assert.equal(kernel.calls[0].closed, true, "the old comm is closed");
  assert.equal(kernel.announces.length, 2);
  assert.equal(await device.clipboard.readText(), "ok");
  assert.equal(kernel.calls[1].sent.at(-1)?.method, "clipboard.readText");
});

test("after a page reload, a call on an earlier device pings the idle link and reconnects", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 30 });
  reload(kernel.calls[0]);
  clock.advance(1001);
  assert.equal(await device.clipboard.readText(), "ok");
  assert.deepEqual(kernel.calls[0].sent, [{ ping: 1 }], "the call never went on the old comm");
  assert.equal(kernel.calls[0].closed, true);
  assert.equal(kernel.announces.length, 2);
});

test("a live idle app: connectDevice pings once and reuses the link", async () => {
  const kernel = fakeKernel();
  await connectDevice(kernel.api);
  await connectDevice(kernel.api);
  assert.equal(pings(kernel.calls[0]), 1);
  assert.equal(kernel.announces.length, 1);
  assert.equal(kernel.calls[0].closed, false);
});

test("calls in quick succession send no ping; one after a second's silence does", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api);
  for (let i = 0; i < 3; i++) {
    clock.advance(1000);
    await device.clipboard.readText();
  }
  assert.equal(pings(kernel.calls[0]), 0);
  clock.advance(1001);
  await device.clipboard.readText();
  assert.equal(pings(kernel.calls[0]), 1);
  assert.equal(kernel.announces.length, 1);
});

test("with a call in flight, neither connectDevice nor another call probes, and the call survives", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => null });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  const slow = device.clipboard.readText();
  await tick();
  kernel.state.pong = false;
  clock.advance(5000);
  await connectDevice(kernel.api);
  const second = device.clipboard.readText();
  await tick(40);
  assert.equal(pings(kernel.calls[0]), 0);
  assert.equal(kernel.announces.length, 1);
  kernel.calls[0].receive({ id: 1, result: "answered" });
  kernel.calls[0].receive({ id: 2, result: "too" });
  assert.deepEqual([await slow, await second], ["answered", "too"]);
});

test("a call that goes out while a probe waits keeps the link from being dropped", async () => {
  const kernel = fakeKernel({ reply: () => null });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  kernel.state.pong = false;
  // The call is past its link check, and not yet sent, when the probe starts.
  const slow = device.clipboard.readText();
  await connectDevice(kernel.api);
  assert.equal(pings(kernel.calls[0]), 1);
  assert.equal(kernel.calls[0].closed, false);
  assert.equal(kernel.announces.length, 1);
  kernel.calls[0].receive({ id: 1, result: "answered" });
  assert.equal(await slow, "answered");
});

test("connects and a call during a probe share it: one ping, one announce", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const earlier = await connectDevice(kernel.api, { timeoutMs: 30 });
  reload(kernel.calls[0]);
  clock.advance(1001);
  const first = connectDevice(kernel.api);
  const second = connectDevice(kernel.api);
  const value = earlier.clipboard.readText();
  await Promise.all([first, second]);
  assert.equal(await value, "ok");
  assert.equal(pings(kernel.calls[0]), 1);
  assert.equal(kernel.announces.length, 2);
  assert.deepEqual(kernel.calls[0].sent, [{ ping: 1 }]);
});

test("a comm that closes during the probe ends the wait and announces at once", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  await connectDevice(kernel.api, { timeoutMs: 60_000 });
  reload(kernel.calls[0]);
  const started = performance.now();
  const again = connectDevice(kernel.api);
  kernel.calls[0].remoteClose();
  const device = await again;
  assert.ok(performance.now() - started < 500, "didn't wait out the 1 s probe");
  assert.equal(kernel.announces.length, 2);
  assert.equal(await device.clipboard.readText(), "ok");
});

test("an abort during a probe rejects that caller at once; the probe goes on for others", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 30 });
  reload(kernel.calls[0]);
  clock.advance(1001);
  const controller = new AbortController();
  const aborted = device.clipboard.readText({ signal: controller.signal });
  const other = device.clipboard.readText();
  controller.abort();
  await rejectsWith(aborted, "cancelled");
  assert.equal(kernel.announces.length, 1, "rejected before the probe gave up");
  assert.equal(await other, "ok");
  assert.equal(kernel.announces.length, 2);
  // A pong that comes too late changes nothing.
  kernel.calls[0].receive({ pong: 1 });
  assert.equal(await device.clipboard.readText(), "ok");
  assert.equal(kernel.calls[1].closed, false);
  assert.equal(kernel.announces.length, 2);
});

test("after a reload with nothing to answer, connectDevice is unavailable and a call disconnected", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const earlier = await connectDevice(kernel.api, { timeoutMs: 20, retryMs: 10_000 });
  reload(kernel.calls[0]);
  kernel.state.answer = false;
  clock.advance(1001);
  await rejectsWith(earlier.clipboard.readText(), "disconnected");
  assert.equal(kernel.announces.length, 2);
  const gone = await connectDevice(kernel.api);
  await rejectsWith(gone.clipboard.readText(), "unavailable");
  // The silent comm was dropped when the announce timed out.
  assert.equal(kernel.calls[0].closed, true);
  // A new page connects, and reloads: the call probes and announces.
  kernel.state.answer = true;
  await connectDevice(kernel.api);
  reload(kernel.calls[1]);
  clock.advance(1001);
  assert.equal(await earlier.clipboard.readText(), "ok");
  assert.equal(kernel.calls.length, 3);
});

test("after a reload with nothing to answer, connectDevice gives the unavailable device", async () => {
  const kernel = fakeKernel();
  await connectDevice(kernel.api, { timeoutMs: 20 });
  reload(kernel.calls[0]);
  kernel.state.answer = false;
  const device = await connectDevice(kernel.api);
  assert.equal(kernel.calls[0].closed, true);
  await rejectsWith(device.clipboard.readText(), "unavailable");
});

test("a refused ping drops the link and announces at once", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  await connectDevice(kernel.api, { timeoutMs: 60_000 });
  kernel.calls[0].send = () => {
    throw new Error("no");
  };
  kernel.state.answer = false;
  const connecting = connectDevice(kernel.api);
  await tick();
  assert.equal(kernel.calls[0].closed, true, "gone, not suspect: closed before the announce ends");
  assert.equal(kernel.announces.length, 2);
  kernel.state.answer = true;
  kernel.openCalls();
  const device = await connecting;
  assert.equal(await device.clipboard.readText(), "ok");
});

/** Lets microtasks run while `setTimeout` is mocked. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

for (const [timeoutMs, wait] of [
  [undefined, 1000],
  [300, 300],
] as const) {
  test(`a silent link is waited on for ${wait} ms with timeoutMs ${timeoutMs ?? "unset"}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const kernel = fakeKernel();
    await connectDevice(kernel.api, { timeoutMs });
    reload(kernel.calls[0]);
    const again = connectDevice(kernel.api);
    t.mock.timers.tick(wait - 1);
    await flush();
    assert.equal(kernel.announces.length, 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(kernel.announces.length, 2);
    await again;
    assert.equal(kernel.calls[0].closed, true, "the suspect comm is closed once another is taken");
  });
}

test("a call just after the app spoke joins the ping connectDevice is waiting on", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api);
  kernel.state.pong = false;
  const connecting = connectDevice(kernel.api);
  const value = device.clipboard.readText();
  await tick();
  assert.deepEqual(kernel.calls[0].sent, [{ ping: 1 }]);
  kernel.calls[0].receive({ pong: 1 });
  await connecting;
  assert.equal(await value, "ok");
});

test("an answered ping's timer doesn't end the next ping", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const kernel = fakeKernel();
  await connectDevice(kernel.api);
  await connectDevice(kernel.api);
  t.mock.timers.tick(500);
  kernel.state.pong = false;
  const again = connectDevice(kernel.api);
  t.mock.timers.tick(600);
  await flush();
  kernel.calls[0].receive({ pong: 2 });
  t.mock.timers.tick(5000);
  await again;
  assert.equal(kernel.announces.length, 1);
});

/** A link whose ping went unanswered, with an announce nothing has answered. */
async function suspectLink(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api);
  kernel.state.answer = false;
  kernel.state.pong = false;
  const connecting = connectDevice(kernel.api);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(kernel.announces.length, 2);
  assert.equal(kernel.calls[0].closed, false, "kept while we announce");
  const value = device.clipboard.readText();
  await flush();
  assert.deepEqual(kernel.calls[0].sent, [{ ping: 1 }], "no call goes on a suspect comm");
  return { kernel, connecting, value };
}

test("a slow page that another client's announce doesn't reach keeps its link", async (t) => {
  const { kernel, connecting, value } = await suspectLink(t);
  kernel.calls[0].receive({ pong: 1 });
  await flush();
  assert.equal(kernel.announces[1].closed, false, "its answer to the announce may still come");
  t.mock.timers.tick(5000);
  await connecting;
  assert.equal(await value, "ok");
  assert.equal(kernel.announces[1].closed, true);
  assert.deepEqual(kernel.openCalls().closedWith, { error: "taken" });
  t.mock.timers.tick(10_000);
  assert.equal(kernel.calls[0].closed, false);
  assert.equal(kernel.calls[0].sent.at(-1)?.method, "clipboard.readText");
});

test("a slow page that ran the cell answers late, then swaps the comm: the new one is used", async (t) => {
  const { kernel, connecting, value } = await suspectLink(t);
  // What frontend.ts does, in order.
  kernel.calls[0].receive({ pong: 1 });
  await flush();
  kernel.calls[0].remoteClose();
  await flush();
  const next = kernel.openCalls();
  await connecting;
  assert.equal(await value, "ok");
  assert.equal(next.sent.at(-1)?.method, "clipboard.readText");
  assert.deepEqual(kernel.calls[0].sent, [{ ping: 1 }]);
});

test("a suspect comm that spoke and then closed isn't a link when the announce times out", async (t) => {
  const { kernel, connecting, value } = await suspectLink(t);
  const failed = rejectsWith(value, "disconnected");
  kernel.calls[0].receive({ pong: 1 });
  kernel.calls[0].remoteClose();
  t.mock.timers.tick(5000);
  assert.equal((await connecting).has("clipboard.readText"), false);
  // The call joined that announce, so it makes one of its own.
  await flush();
  assert.equal(kernel.announces.length, 3);
  t.mock.timers.tick(5000);
  await failed;
});

test("a cell that joined an unanswered announce makes its own", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  reload(kernel.calls[0]);
  clock.advance(1001);
  // A cell from before the reload announces with the old session.
  kernel.state.answer = false;
  const old = rejectsWith(device.clipboard.readText(), "disconnected");
  const aborted = new AbortController();
  const stopped = rejectsWith(device.clipboard.readText({ signal: aborted.signal }), "cancelled");
  await tick(25);
  assert.equal(kernel.announces.length, 2);
  // The reloaded page's cells come while that one waits.
  const connecting = connectDevice(kernel.api);
  const value = device.clipboard.readText();
  aborted.abort();
  kernel.state.answer = true;
  await old;
  await stopped;
  assert.equal(await (await connecting).clipboard.readText(), "ok");
  assert.equal(await value, "ok");
  assert.equal(kernel.announces.length, 3, "shared by the two that joined");
});

test("a call that joined an unanswered announce and was aborted announces no more", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  reload(kernel.calls[0]);
  clock.advance(1001);
  kernel.state.answer = false;
  const first = rejectsWith(device.clipboard.readText(), "disconnected");
  await tick(25);
  assert.equal(kernel.announces.length, 2);
  const aborted = new AbortController();
  const joined = rejectsWith(device.clipboard.readText({ signal: aborted.signal }), "cancelled");
  aborted.abort();
  await joined;
  await first;
  await tick(25);
  assert.equal(kernel.announces.length, 2);
});

test("a comm that closes under its ping isn't a link, even with a call still encoding", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: 0 }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  kernel.state.pong = false;
  const call = heldCall(device);
  const connecting = connectDevice(kernel.api);
  await tick();
  kernel.calls[0].remoteClose();
  await connecting;
  assert.equal(kernel.calls.length, 2);
  call.release();
  assert.equal(await call.value, 0);
});

test("the pinger counts silence from when the call began", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => null });
  const device = await connectDevice(kernel.api, { pingMs: 20 });
  // Heard long ago by pingMs, but not long enough for a ping before the call.
  clock.advance(900);
  let settled = false;
  device.clipboard.readText().catch(() => {}).finally(() => (settled = true));
  await tick(50);
  assert.equal(settled, false);
  assert.equal(kernel.calls[0].closed, false);
  kernel.calls[0].remoteClose();
});

test("a suspect comm that closes leaves the announce waiting", async (t) => {
  const { kernel, connecting, value } = await suspectLink(t);
  kernel.calls[0].remoteClose();
  await flush();
  assert.equal(kernel.announces[1].closed, false);
  const next = kernel.openCalls();
  await connecting;
  assert.equal(await value, "ok");
  assert.equal(next.sent.at(-1)?.method, "clipboard.readText");
  assert.equal(kernel.announces.length, 2);
});

test("after a reload, a cell that started before it doesn't stop the next cell's call", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  reload(kernel.calls[0]);
  clock.advance(1001);
  // The long cell's announce carries the old session: nobody answers.
  kernel.state.answer = false;
  await rejectsWith(device.clipboard.readText(), "disconnected");
  // The next cell's announce comes from the new page.
  kernel.state.answer = true;
  assert.equal(await device.clipboard.readText(), "ok");
  assert.equal(kernel.announces.length, 3);
});

test("a link made again inside the retry window is used, and its loss announces at once", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: "ok" }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  kernel.state.answer = false;
  kernel.calls[0].remoteClose();
  await rejectsWith(device.clipboard.readText(), "disconnected");
  kernel.state.answer = true;
  await connectDevice(kernel.api);
  clock.advance(1001);
  assert.equal(await device.clipboard.readText(), "ok", "the window doesn't apply to an open link");
  kernel.calls[1].remoteClose();
  assert.equal(await device.clipboard.readText(), "ok", "dropping the link ended the window");
});

/** A device call whose params are still encoding until `release`. */
function heldCall(device: Device) {
  let release!: () => void;
  const gate = new Promise<ArrayBuffer>((resolve) => (release = () => resolve(new ArrayBuffer(1))));
  class HeldBlob extends Blob {
    override arrayBuffer() {
      return gate;
    }
  }
  // actionSheet passes `message` on as given, so it reaches the encoder.
  const value = device.ui.actionSheet("title", ["a"], { message: new HeldBlob(["x"]) as never });
  return { value, release };
}

test("a call still encoding its params is in flight: no ping drops the link under it", async (t) => {
  const clock = fakeClock(t);
  const kernel = fakeKernel({ reply: () => ({ result: 0 }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  const first = heldCall(device);
  await tick();
  kernel.state.pong = false;
  clock.advance(5000);
  await connectDevice(kernel.api);
  const second = heldCall(device);
  await tick(40);
  assert.equal(pings(kernel.calls[0]), 0, "neither connectDevice nor a call pings");
  first.release();
  second.release();
  assert.deepEqual([await first.value, await second.value], [0, 0]);
  assert.equal(kernel.announces.length, 1);
});

test("a call that starts encoding while a ping waits keeps the link", async () => {
  const kernel = fakeKernel({ reply: () => ({ result: 0 }) });
  const device = await connectDevice(kernel.api, { timeoutMs: 20 });
  kernel.state.pong = false;
  // Past its link check, and not yet sent, when the ping goes unanswered.
  const call = heldCall(device);
  await connectDevice(kernel.api);
  assert.equal(pings(kernel.calls[0]), 1);
  assert.equal(kernel.announces.length, 1);
  assert.equal(kernel.calls[0].closed, false);
  call.release();
  assert.equal(await call.value, 0);
});
