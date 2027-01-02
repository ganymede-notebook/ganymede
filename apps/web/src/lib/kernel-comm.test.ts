import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ISessionContext } from '@jupyterlab/apputils';
import { Signal } from '@lumino/signaling';
import { fakeLanguageKernel } from '../test/language-kernel';
import { attachKernelComm, type KernelComm } from './kernel-comm';

const TARGET = 'test.target';

/** A kernel with subshells whose every comm's subshell starts only when the test says. */
function slowSubshellKernel() {
  const k = fakeLanguageKernel(TARGET, { subshells: true });
  const make = k.kernel.createComm.bind(k.kernel);
  const gates: (() => void)[] = [];
  k.kernel.createComm = (name: string) => {
    const comm = make(name);
    (comm as { subshellStarted?: Promise<void> }).subshellStarted = new Promise<void>(res =>
      gates.push(res),
    );
    return comm;
  };
  return { ...k, gates };
}

let link: KernelComm | undefined;
const settle = () => vi.advanceTimersByTimeAsync(0);

/** Give the session last attached another kernel. */
let changeKernel: (next: ReturnType<typeof fakeLanguageKernel>) => void;

function attach(
  k: ReturnType<typeof fakeLanguageKernel>,
  onRan?: () => void,
  enabled?: () => boolean,
) {
  const owner = {};
  const session = {
    session: { kernel: k.kernel },
    kernelChanged: new Signal(owner),
    sessionChanged: new Signal(owner),
  } as unknown as ISessionContext;
  changeKernel = next => {
    (session as unknown as { session: unknown }).session = { kernel: next.kernel };
    (session.kernelChanged as unknown as Signal<object, unknown>).emit({});
  };
  link = attachKernelComm(session, { target: TARGET, onMessage: () => {}, onRan, enabled });
  return link;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  link?.dispose();
  link = undefined;
  vi.useRealTimers();
});

describe('a request before the comm’s open has gone', () => {
  it('is refused while the subshell starts, and goes once the open has', async () => {
    const k = slowSubshellKernel();
    const l = attach(k);
    await settle();
    expect(k.comms).toHaveLength(1);
    expect(l.isOpen).toBe(false);
    expect(l.send({ op: 'early' })).toBe(false);
    expect(k.comms[0]!.sent).toEqual([]);
    k.gates[0]!();
    await settle();
    expect(k.comms[0]!.opened).toBe(true);
    expect(l.send({ op: 'now' })).toBe(true);
    expect(k.comms[0]!.sent).toEqual([{ op: 'now' }]);
  });

  it('is refused after a restart too, while the new comm’s subshell starts', async () => {
    const k = slowSubshellKernel();
    const l = attach(k);
    await settle();
    k.gates[0]!();
    await settle();
    expect(l.isOpen).toBe(true);
    k.setStatus('restarting');
    expect(l.isOpen).toBe(false);
    k.setStatus('idle');
    await settle();
    // The new comm exists, its subshell not started: the old open doesn't count.
    expect(k.comms).toHaveLength(2);
    expect(l.isOpen).toBe(false);
    expect(l.send({ op: 'early' })).toBe(false);
    expect(k.comms[1]!.sent).toEqual([]);
    k.gates[1]!();
    await settle();
    expect(l.isOpen).toBe(true);
    expect(l.send({ op: 'now' })).toBe(true);
    expect(k.comms[1]!.sent).toEqual([{ op: 'now' }]);
  });
});

describe('onRan (#1675)', () => {
  const idle = { execution_state: 'idle' };

  it('fires once at the idle of a request that published execute_input', () => {
    const k = fakeLanguageKernel(TARGET);
    const ran = vi.fn();
    attach(k, ran);
    k.iopub('execute_input', 'a');
    k.iopub('status', 'a', { execution_state: 'busy' });
    expect(ran).not.toHaveBeenCalled();
    k.iopub('status', 'a', idle);
    expect(ran).toHaveBeenCalledTimes(1);
    k.iopub('status', 'a', idle);
    // A silent request, or a comm message: no execute_input.
    k.iopub('status', 'b', idle);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('forgets what was running at a restart', () => {
    const k = fakeLanguageKernel(TARGET);
    const ran = vi.fn();
    attach(k, ran);
    k.iopub('execute_input', 'a');
    k.setStatus('restarting');
    k.iopub('status', 'a', idle);
    expect(ran).not.toHaveBeenCalled();
  });

  it('stops listening when disposed, when the kernel is, and when it changes', () => {
    for (const end of ['link', 'kernel', 'change']) {
      const k = fakeLanguageKernel(TARGET);
      const disconnect = vi.spyOn(k.kernel.iopubMessage, 'disconnect');
      const ran = vi.fn();
      const l = attach(k, ran);
      expect(disconnect).not.toHaveBeenCalled();
      if (end === 'link') l.dispose();
      else if (end === 'kernel') k.kernel.disposed.emit();
      else changeKernel(fakeLanguageKernel(TARGET));
      expect(disconnect, end).toHaveBeenCalledTimes(1);
      expect(disconnect, end).toHaveReturnedWith(true);
      k.iopub('execute_input', 'a');
      k.iopub('status', 'a', idle);
      expect(ran).not.toHaveBeenCalled();
      l.dispose();
    }
  });

  it('does not listen to iopub when nobody asks', () => {
    const k = fakeLanguageKernel(TARGET);
    const connect = vi.spyOn(k.kernel.iopubMessage, 'connect');
    attach(k);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('isOpening', () => {
  it('is true until the comm opens, and again after a restart', async () => {
    const k = slowSubshellKernel();
    const l = attach(k);
    await settle();
    expect([l.isOpen, l.isOpening]).toEqual([false, true]);
    k.gates[0]!();
    await settle();
    expect([l.isOpen, l.isOpening]).toEqual([true, false]);
    k.setStatus('restarting');
    expect([l.isOpen, l.isOpening]).toEqual([false, true]);
  });

  it('is false for a dead kernel, a refused comm, another language, switched off, and once disposed', async () => {
    const dead = fakeLanguageKernel(TARGET);
    dead.kernel.status = 'dead';
    expect(attach(dead).isOpening).toBe(false);
    link!.dispose();
    const refused = attach(fakeLanguageKernel(TARGET, { refuse: true }));
    await settle();
    expect([refused.isOpen, refused.isOpening]).toEqual([false, false]);
    link!.dispose();
    const other = attach(fakeLanguageKernel(TARGET, { language: 'python' }));
    await settle();
    expect(other.isOpening).toBe(false);
    link!.dispose();
    const off = attach(fakeLanguageKernel(TARGET), undefined, () => false);
    await settle();
    expect(off.isOpening).toBe(false);
    link!.dispose();
    const gone = attach(slowSubshellKernel());
    gone.dispose();
    expect(gone.isOpening).toBe(false);
  });
});
