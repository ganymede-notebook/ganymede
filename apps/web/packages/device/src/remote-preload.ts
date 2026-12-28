// The preload module for a cdp-kernel that runs as a process, on Node or
// Deno (#1426): `cdp-kernel install --preload <this module>`. It sets
// `ganymede.device()`, which asks the notebook page as
// `connectDevice(jupyter.comm)` does. Nothing is asked until a cell calls
// it: the app answers only an announce from a cell it ran.

import { type CommApiLike, connectDevice } from "./comm.ts";
import type { Device } from "./device.ts";

/** Options for `ganymede.device()`. */
export interface DeviceOptions {
  /**
   * How long to wait for the app to answer, in ms: `connectDevice`'s
   * `timeoutMs`. It stays in force for later calls that don't give one.
   */
  timeout?: number;
}

/** The part of cdp-kernel's `ganymede` object the preload uses. */
export interface KernelGanymede {
  readonly comm: CommApiLike;
  device?: (options?: DeviceOptions) => Promise<Device>;
}

export default function install({ ganymede }: { ganymede: KernelGanymede }): void {
  ganymede.device = (options = {}) => connectDevice(ganymede.comm, { timeoutMs: options.timeout });
}
