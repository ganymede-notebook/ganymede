/**
 * Module worker shim for non-cross-origin-isolated Pyodide kernels (#1119).
 *
 * `@jupyterlite/pyodide-kernel`'s prebuilt `comlink.worker.js` instantiates
 * `PyodideComlinkKernel` and exposes it with Comlink at module load. Patching
 * `PyodideComlinkKernel.prototype.initGlobals` synchronously here installs the
 * read-only `_ganymede_inspector` module before the first `initialize` message
 * arrives, and answers `{ _ganymedeDebugRequest }` messages out of band without
 * colliding with Comlink's RPC envelope.
 */
import { PyodideComlinkKernel } from '@jupyterlite/pyodide-kernel/lib/comlink.worker';
import { attachPyodideMessages, type MessagesPatchablePrototype } from './pyodide-messages.worker';
import { attachPyodideCellHooks } from './pyodide-cell-hooks.worker';
import { attachPyodideInspector } from './pyodide-inspector';
import { pyodideTerminateCheckBuffer } from './pyodide-interrupt-buffer';
import {
  attachPyodideSubshells,
  type SubshellPatchablePrototype,
} from './pyodide-subshells.worker';

const proto = PyodideComlinkKernel.prototype as unknown as {
  initGlobals(options: unknown): Promise<void>;
};

interface KernelHost {
  _pyodide?: { setInterruptBuffer?(buffer: Int32Array): void };
}

attachPyodideInspector(proto);
// Comm messages beside a running cell keep its output its own (#1277). This
// Worker gets no `SIGINT`: an interrupt terminates it.
attachPyodideSubshells(proto as unknown as SubshellPatchablePrototype);
// JSON's numbers and nulls in both directions, and display hooks (#1096).
attachPyodideMessages(proto as unknown as MessagesPatchablePrototype);
attachPyodideCellHooks(proto); // `post_execute` after an `await` cell (#1340).

// Last, as in the coincident worker: after the library's `initGlobals` and the
// patches above. Without it WebKit can't terminate a looping cell (#1375).
const baseInitGlobals = proto.initGlobals;
proto.initGlobals = async function (this: KernelHost, options: unknown) {
  await baseInitGlobals.call(this, options);
  this._pyodide?.setInterruptBuffer?.(pyodideTerminateCheckBuffer());
};
