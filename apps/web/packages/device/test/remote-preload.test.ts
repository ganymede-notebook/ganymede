// The preload for a kernel that runs as a process (src/remote-preload.ts).
// test/comm.test.ts covers the link it opens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ANNOUNCE_TARGET, type CommLike, connectDevice } from "../src/comm.ts";
import install, { type KernelGanymede } from "../src/remote-preload.ts";

function kernel() {
  const opened: string[] = [];
  let calls: Parameters<KernelGanymede["comm"]["registerTarget"]>[1] | undefined;
  const comm = (): CommLike => ({ closed: false, send() {}, close() {}, onMsg() {}, onClose() {} });
  const answer = { on: false };
  const ganymede: KernelGanymede = {
    comm: {
      open(target) {
        opened.push(target);
        const hello = { platform: "macos", appVersion: "1", capabilities: ["clipboard.writeText"] };
        if (answer.on) queueMicrotask(() => calls?.(comm(), { data: hello }));
        return comm();
      },
      registerTarget: (_, handler) => void (calls = handler),
    },
  };
  return { ganymede, opened, answer };
}

test("asks nothing until a cell calls ganymede.device(), then answers the app's device", async () => {
  const { ganymede, opened, answer } = kernel();
  install({ ganymede });
  assert.deepEqual(opened, []);
  answer.on = true;
  const device = await ganymede.device!();
  assert.deepEqual(opened, [ANNOUNCE_TARGET]);
  assert.equal(device.available, true);
  assert.equal(device.has("clipboard.writeText"), true);
});

test("with no answer within `timeout` ms, the device isn't available", async () => {
  const { ganymede } = kernel();
  install({ ganymede });
  const start = performance.now();
  const device = await ganymede.device!({ timeout: 20 });
  assert.ok(performance.now() - start < 2000, "waited `timeout`, not connectDevice's 5 s");
  assert.equal(device.available, false);
});

test("a second copy of the package shares the link", async () => {
  const { ganymede, answer, opened } = kernel();
  install({ ganymede });
  answer.on = true;
  await ganymede.device!();
  const copy = (await import(new URL("../src/comm.ts?copy", import.meta.url).href)) as typeof import("../src/comm.ts");
  const device = await copy.connectDevice(ganymede.comm, { timeoutMs: 20 });
  assert.notEqual(copy.connectDevice, connectDevice);
  assert.equal(device.available, true);
  assert.equal((await ganymede.device!({ timeout: 20 })).available, true);
  // The fake app answers no ping, so each later call announced again on the one link.
  assert.ok(opened.every((target) => target === ANNOUNCE_TARGET));
});
