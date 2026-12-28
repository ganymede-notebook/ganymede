// The preload module for cdp-kernel's browser target (its `preload` option,
// ganymede-notebook/cdp-kernel#384). The Worker imports it before the first cell and
// after each restart; it asks the page's host who it is and installs
// `globalThis.device`. With no host, or one that doesn't answer `hello`,
// that global isn't installed. `ganymede.device()` is set either way (#1426):
// it resolves to the same object, or to one that isn't `available`. An `unavailable` failure
// stays quiet: that is what a page outside the app gives (no WebKit
// handler), though a bridge that doesn't answer `hello` gives it too, and
// the Worker can't tell the two apart. Any other failure, such as a
// malformed reply or a bridge error, is one line on stderr, so a Swift bug
// doesn't look like "not in the app".
//
//   startBrowserKernel({ createWorker, preload: [preloadUrl], host: webkitHost() });

import { createDevice, type Device, type DeviceTransport, hello, unavailableDevice } from "./device.ts";
import { DeviceError } from "./errors.ts";

/** The `host` cdp-kernel's Worker passes to a preload module. */
export interface WorkerHost {
  request(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
}

/** The part of cdp-kernel's `jupyter` object the preload uses. */
export interface WorkerJupyter {
  /** The running cell's signal, which an interrupt aborts. */
  readonly signal?: AbortSignal;
}

/** cdp-kernel's `ganymede` object, 0.21.0 or later: the preload sets its `device`. */
export interface WorkerGanymede {
  device?: () => Promise<Device>;
}

export default async function install({ host, ganymede, jupyter }: { host: WorkerHost; ganymede?: WorkerGanymede; jupyter?: WorkerJupyter }): Promise<void> {
  const transport: DeviceTransport = { call: (method, params, options) => host.request(method, params, options) };
  const answer = (device: Device) => {
    if (ganymede) ganymede.device = async () => device;
  };
  let info;
  try {
    info = await hello(transport);
  } catch (err) {
    const error = DeviceError.from(err);
    if (error.code !== "unavailable") console.error(`device: no device API, hello failed (${error.code}): ${error.message}`);
    answer(unavailableDevice());
    return;
  }
  const device = createDevice(transport, info, { cellSignal: () => jupyter?.signal });
  Object.defineProperty(globalThis, "device", { value: device, configurable: true, writable: false });
  answer(device);
}
