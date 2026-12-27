/**
 * Makes the Pyodide kernel's messages read as a server kernel's do (#1096),
 * patched onto either Worker kernel's prototype by the two Worker shims.
 *
 * - Outgoing: `toJs()` makes an integer past 2^53 a BigInt, which
 *   `JSON.stringify` rejects, and `None` `undefined`, whose key JSON drops.
 *   Every message's dicts and lists (display data, results, comm messages,
 *   errors, stream) pass through `mapToObject` on their way out of the Worker,
 *   which gives a Number, as `JSON.parse` would, and `null`. A field the
 *   kernel leaves out of a message altogether is not in a dict or list, so it
 *   stays out, and binary buffers are not looked into.
 * - Incoming comm messages: `toPy()` makes JSON `null` Pyodide's `jsnull`,
 *   not `None`, so it is replaced, at any depth, before any comm target.
 * - `LiteDisplayPublisher` takes no hooks. It gets ipykernel's
 *   `register_hook`, which `ganymede.table` needs to keep a table's id across
 *   updates of its display.
 */
export const PYODIDE_MESSAGES_BOOTSTRAP = `
def _ganymede_setup_messages():
    import functools
    from pyodide.ffi import jsnull
    from pyodide_kernel import kernel_instance as kernel
    from pyodide_kernel.display import LiteDisplayPublisher

    def with_none(value):
        if value is jsnull:
            return None
        if isinstance(value, dict):
            return {key: with_none(item) for key, item in value.items()}
        if isinstance(value, list):
            return [with_none(item) for item in value]
        return value

    def reading_null(handle):
        @functools.wraps(handle)
        def handler(stream, ident, msg):
            return handle(stream, ident, with_none(msg))

        return handler

    manager = kernel.comm_manager
    for name in ("comm_open", "comm_msg", "comm_close"):
        setattr(manager, name, reading_null(getattr(manager, name)))

    # As ipykernel's ZMQDisplayPublisher: a hook gets the message about to go
    # out, and returns it, changed or not, or None to hold it back.
    hooks = []

    def register_hook(self, hook):
        hooks.append(hook)

    def unregister_hook(self, hook):
        if hook not in hooks:
            return False
        hooks.remove(hook)
        return True

    publish = LiteDisplayPublisher.publish

    def publish_through_hooks(
        self, data, metadata=None, source=None, *, transient=None, update=False, **kwargs
    ):
        if hooks:
            msg = {
                "header": {"msg_type": "update_display_data" if update else "display_data"},
                "content": {
                    "data": data,
                    "metadata": metadata or {},
                    "transient": transient or {},
                },
            }
            for hook in list(hooks):
                msg = hook(msg)
                if msg is None:
                    return
            content = msg["content"]
            data, metadata = content["data"], content["metadata"]
            transient = content["transient"]
        publish(self, data, metadata, source, transient=transient, update=update, **kwargs)

    LiteDisplayPublisher.register_hook = register_hook
    LiteDisplayPublisher.unregister_hook = unregister_hook
    LiteDisplayPublisher.publish = publish_through_hooks

_ganymede_setup_messages()
del _ganymede_setup_messages
`;

export interface MessagesPatchablePrototype {
  initGlobals(options: unknown): Promise<void>;
  /** Makes plain objects and arrays of what `toJs()` returned. */
  mapToObject(value: unknown): unknown;
}

interface MessagesKernelHost {
  _pyodide?: { runPython?(code: string): unknown };
  mapToObject(value: unknown): unknown;
}

/** Whether `toJs()` made `value` from a Python dict, list or tuple. */
function isContainer(value: unknown): value is object {
  if (Array.isArray(value) || value instanceof Map) return true;
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function attachPyodideMessages(proto: MessagesPatchablePrototype): void {
  proto.mapToObject = function (this: MessagesKernelHost, value: unknown) {
    const convert = (item: unknown): unknown => {
      if (isContainer(item)) return this.mapToObject(item);
      // `JSON.parse`'s value for what Python sent: see above.
      if (item === undefined) return null;
      return typeof item === 'bigint' ? Number(item) : item;
    };
    if (Array.isArray(value)) return value.map(convert);
    const entries =
      value instanceof Map
        ? [...(value as Map<string, unknown>)]
        : Object.entries(value as Record<string, unknown>);
    // Not by assignment, which a key named `__proto__` would not survive.
    return Object.fromEntries(entries.map(([key, item]) => [key, convert(item)]));
  };

  const baseInitGlobals = proto.initGlobals;
  proto.initGlobals = async function (this: MessagesKernelHost, options: unknown) {
    await baseInitGlobals.call(this, options);
    this._pyodide?.runPython?.(PYODIDE_MESSAGES_BOOTSTRAP);
  };
}
