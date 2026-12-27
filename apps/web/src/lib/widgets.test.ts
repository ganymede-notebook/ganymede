import '../test/notebook-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { YNotebook } from '@jupyter/ydoc';
import { MimeModel, RenderMimeRegistry } from '@jupyterlab/rendermime';
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';
import { Signal } from '@lumino/signaling';
import { Widget } from '@lumino/widgets';

// ipywidgets' managers need a live kernel or real widget modules; fakes
// stand in, so this tests the wiring: one manager per kernel or for the
// saved state, the renderer that draws from it, and what goes into the
// notebook's metadata, and when. e2e/widget-reopen.spec.ts runs the real
// ones.
interface FakeModel {
  state: Record<string, unknown>;
  on(event: string, f: () => void): void;
  once(event: string, f: () => void): void;
  emit(event: string): void;
}
interface FakeView {
  luminoWidget: Widget;
  remove: ReturnType<typeof vi.fn>;
}
interface FakeManager {
  kernel: unknown;
  state: unknown;
  loaded: unknown[];
  models: Map<string, Promise<FakeModel>>;
  views: FakeView[];
  /** `create_view` waits for this, when set. */
  gate?: Promise<void>;
  restoredStatus: boolean;
  dispose: ReturnType<typeof vi.fn>;
  register_model(id: string, model: Promise<FakeModel>): void;
  handle_comm_open(model: { id: string }): Promise<unknown>;
  /** Ends the restore from the kernel. */
  finishLoad(): void;
  failLoad(e: Error): void;
}
const fakes = vi.hoisted(() => ({
  managers: [] as FakeManager[],
  model: () => {
    const listeners: Record<string, (() => void)[]> = {};
    const on = (event: string, f: () => void) => void (listeners[event] ??= []).push(f);
    return {
      state: {},
      on,
      once: on,
      emit: (event: string) => listeners[event]?.forEach(f => f()),
    };
  },
}));

vi.mock('@jupyter-widgets/jupyterlab-manager/lib/manager', () => {
  class LabWidgetManager {
    state: unknown = { version_major: 2, version_minor: 0, state: {} };
    loaded: unknown[] = [];
    models = new Map<string, Promise<unknown>>();
    views: unknown[] = [];
    gate?: Promise<void>;
    register = vi.fn();
    dispose = vi.fn();
    _restoredStatus = false;
    _kernelRestoreInProgress = false;
    private listeners: ((sender: unknown) => void)[] = [];
    _restored = {
      connect: (f: (sender: unknown) => void) => this.listeners.push(f),
      emit: () => this.listeners.forEach(f => f(this)),
    };
    constructor() {
      fakes.managers.push(this as unknown as FakeManager);
    }
    get restored() {
      return this._restored;
    }
    get restoredStatus() {
      return this._restoredStatus;
    }
    finishLoad = () => {};
    failLoad: (e: Error) => void = () => {};
    get_state_sync() {
      return this.state;
    }
    async set_state(state: { state: Record<string, unknown> }) {
      this.loaded.push(state);
      for (const id of Object.keys(state.state)) {
        if (!this.models.has(id)) this.register_model(id, Promise.resolve(fakes.model()));
      }
    }
    filterExistingModelState(state: unknown) {
      return state;
    }
    register_model(id: string, model: Promise<unknown>) {
      this.models.set(id, model);
    }
    async handle_comm_open({ id }: { id: string }) {
      const model = Promise.resolve(fakes.model());
      this.register_model(id, model);
      return model;
    }
    async get_model(id: string) {
      const model = this.models.get(id);
      if (!model) throw new Error('widget model not found');
      return model;
    }
    async create_view() {
      await this.gate;
      const luminoWidget = new Widget();
      luminoWidget.addClass('fake-view');
      const view = { luminoWidget, remove: vi.fn(() => luminoWidget.dispose()) };
      const dispose = luminoWidget.dispose.bind(luminoWidget);
      // As JupyterLuminoWidget: disposing it removes the view.
      luminoWidget.dispose = () => {
        if (luminoWidget.isDisposed) return;
        dispose();
        view.remove();
      };
      this.views.push(view);
      return view;
    }
    _loadFromKernel() {
      return new Promise<void>((resolve, reject) => {
        this.finishLoad = resolve;
        this.failLoad = reject;
      });
    }
  }
  class KernelWidgetManager extends LabWidgetManager {
    constructor(readonly kernel: unknown) {
      super();
      // As the real one: restore from the kernel straight away.
      void (this as unknown as { restoreWidgets(): Promise<void> }).restoreWidgets();
    }
  }
  return {
    WIDGET_VIEW_MIMETYPE: 'application/vnd.jupyter.widget-view+json',
    WIDGET_STATE_MIMETYPE: 'application/vnd.jupyter.widget-state+json',
    LabWidgetManager,
    KernelWidgetManager,
  };
});
vi.mock('@jupyter-widgets/jupyterlab-manager/lib/output', () => ({
  OUTPUT_WIDGET_VERSION: '1.0.0',
  OutputModel: class {},
  OutputView: class {},
}));
vi.mock('@jupyter-widgets/base', () => {
  const names = ['WidgetModel', 'WidgetView', 'DOMWidgetView', 'DOMWidgetModel', 'LayoutModel'];
  names.push('LayoutView', 'StyleModel', 'StyleView', 'ErrorWidgetView');
  return {
    JUPYTER_WIDGETS_VERSION: '2.0.0',
    ...Object.fromEntries(names.map(n => [n, class {}])),
  };
});
vi.mock('@jupyter-widgets/controls/lib/version', () => ({ JUPYTER_CONTROLS_VERSION: '2.0.0' }));

const { attachWidgets, WIDGET_STATE_DELAY_MS } = await import('./widgets');
const { NotebookModel } = await import('@jupyterlab/notebook');

const VIEW = 'application/vnd.jupyter.widget-view+json';
const STATE_KEY = 'application/vnd.jupyter.widget-state+json';
const NEEDS_KERNEL = 'This widget needs its kernel. Run the cell to show it again.';

const state = (models: Record<string, unknown>) => ({
  version_major: 2,
  version_minor: 0,
  state: models,
});
const SAVED = state({ s1: { model_name: 'IntSliderModel', state: { value: 4 } } });

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

interface Setup {
  kernel?: unknown;
  saved?: unknown;
  /** Whether the session has rejoined (or found no kernel). */
  joined?: boolean;
  canWrite?: () => boolean;
  runner?: (node: HTMLElement) => (() => void) | undefined;
}

async function setup({
  kernel = { id: 'k1' },
  saved,
  joined = true,
  canWrite,
  runner,
}: Setup = {}) {
  let join = () => {};
  const session = {
    session: { kernel } as { kernel: unknown },
    kernelChanged: new Signal({}),
    ready: new Promise<void>(resolve => (join = resolve)),
  };
  const rendermime = new RenderMimeRegistry({
    initialFactories: ['text/html', 'text/plain'].map(type => ({
      safe: type === 'text/plain',
      mimeTypes: [type],
      createRenderer: () => {
        const w = new Widget() as Widget & IRenderMime.IRenderer;
        w.renderModel = async m => {
          w.node.textContent = String(m.data[type]);
        };
        return w;
      },
    })),
  });
  const model = new NotebookModel();
  if (saved) model.setMetadata('widgets', { [STATE_KEY]: saved });
  fakes.managers.length = 0;
  const widgets = attachWidgets(session as unknown as ISessionContext, rendermime, model, {
    canWrite,
    runner,
  });
  if (joined) {
    join();
    await tick();
  }
  const setKernel = (next: unknown) => {
    session.session.kernel = next;
    session.kernelChanged.emit(undefined);
  };
  /** A renderer for a widget output, drawn once and attached to the page. */
  const render = async (id: string, data: Record<string, unknown> = {}, trusted = true) => {
    const bundle = { [VIEW]: { model_id: id }, 'text/plain': `Widget(${id})`, ...data };
    const mime = rendermime.preferredMimeType(bundle, trusted ? 'any' : 'ensure')!;
    const renderer = rendermime.createRenderer(mime) as Widget & IRenderMime.IRenderer;
    const mimeModel = new MimeModel({ data: bundle as never, trusted });
    Widget.attach(renderer, document.body);
    void renderer.renderModel(mimeModel);
    await tick();
    return { renderer, mimeModel };
  };
  return { session, rendermime, model, widgets, setKernel, join, render };
}

/** The restore of the latest kernel manager ends. */
async function restored(manager = fakes.managers.at(-1)!) {
  manager.finishLoad();
  await tick();
}

const views = (renderer: Widget) => renderer.node.querySelectorAll('.fake-view').length;
const metadata = (model: InstanceType<typeof NotebookModel>) =>
  (model.getMetadata('widgets') as Record<string, unknown> | undefined)?.[STATE_KEY];

/** A code cell showing widget `id`. */
function addOutput(model: InstanceType<typeof NotebookModel>, id: string) {
  model.sharedModel.insertCell(model.cells.length, {
    cell_type: 'code',
    source: 'w',
    metadata: { trusted: true },
    outputs: [{ output_type: 'display_data', metadata: {}, data: { [VIEW]: { model_id: id } } }],
  });
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('attachWidgets', () => {
  it('has one manager per kernel, and one renderer factory for good', async () => {
    const { session, rendermime, widgets, setKernel } = await setup();
    const factory = rendermime.getFactory(VIEW);
    expect(factory?.safe).toBe(false);
    expect(fakes.managers[0]!.kernel).toBe(session.session.kernel);
    setKernel({ id: 'k2' });
    expect(fakes.managers).toHaveLength(2);
    expect(fakes.managers[0]!.dispose).toHaveBeenCalled();
    setKernel(null);
    expect(rendermime.getFactory(VIEW)).toBe(factory);
    widgets.dispose();
    expect(widgets.isDisposed).toBe(true);
    expect(rendermime.getFactory(VIEW)).toBeUndefined();
  });

  it('loads saved widgets without a kernel, and into the kernel’s manager after its own', async () => {
    const { setKernel } = await setup({ kernel: null, saved: SAVED });
    expect(fakes.managers[0]!.kernel).toBeNull();
    expect(fakes.managers[0]!.loaded).toEqual([SAVED]);
    setKernel({ id: 'k1' });
    const live = fakes.managers[1]!;
    expect(live.loaded).toEqual([]);
    await restored();
    expect(live.loaded).toEqual([SAVED]);
  });
});

describe('the widget-view renderer', () => {
  it('redraws when a kernel joins a notebook with no widget state', async () => {
    const { setKernel, render } = await setup({ kernel: null });
    const { renderer } = await render('w1');
    expect(renderer.node).toHaveTextContent(NEEDS_KERNEL);
    setKernel({ id: 'k1' });
    expect(renderer.node).toHaveTextContent('Loading widget…');
    fakes.managers[0]!.register_model('w1', Promise.resolve(fakes.model()));
    await restored();
    expect(views(renderer)).toBe(1);
    expect(renderer.node).not.toHaveTextContent('Loading');
  });

  it('redraws from the saved state when a kernel joins, without editing the document', async () => {
    const { model, setKernel, render } = await setup({ kernel: null, saved: SAVED });
    addOutput(model, 's1');
    model.dirty = false;
    const updates = vi.fn();
    (model.sharedModel as YNotebook).ydoc.on('update', updates);
    const { renderer } = await render('s1');
    const saved = fakes.managers[0]!.views[0]!;
    setKernel({ id: 'k1' });
    // The old view stays until the new one is there.
    expect(views(renderer)).toBe(1);
    await restored();
    expect(fakes.managers[1]!.views).toHaveLength(1);
    expect(saved.remove).toHaveBeenCalled();
    expect(views(renderer)).toBe(1);
    expect(renderer.isHidden).toBe(false);
    expect(updates).not.toHaveBeenCalled();
    expect(model.dirty).toBe(false);
  });

  it('keeps a drawn view when the kernel changes or goes', async () => {
    const { setKernel, render } = await setup();
    fakes.managers[0]!.register_model('w1', Promise.resolve(fakes.model()));
    await restored();
    const { renderer, mimeModel } = await render('w1');
    const view = fakes.managers[0]!.views[0]!;
    setKernel({ id: 'k2' });
    await restored();
    setKernel(null);
    await tick();
    expect(view.remove).not.toHaveBeenCalled();
    expect(fakes.managers[1]!.views).toHaveLength(0);
    expect(views(renderer)).toBe(1);
    expect(mimeModel.data[VIEW]).toEqual({ model_id: 'w1' });
  });

  it('lets a kernel that joins during a draw from saved state win', async () => {
    let release = () => {};
    const { setKernel, render } = await setup({ kernel: null, saved: SAVED });
    fakes.managers[0]!.gate = new Promise<void>(resolve => (release = resolve));
    const { renderer } = await render('s1');
    expect(views(renderer)).toBe(0);
    setKernel({ id: 'k1' });
    await restored();
    expect(views(renderer)).toBe(1);
    release();
    await tick();
    // The late view is thrown away.
    expect(fakes.managers[0]!.views[0]!.remove).toHaveBeenCalled();
    expect(fakes.managers[1]!.views[0]!.remove).not.toHaveBeenCalled();
    expect(views(renderer)).toBe(1);
    expect(renderer.isHidden).toBe(false);
  });

  it('does nothing once disposed, mid-draw or after', async () => {
    let release = () => {};
    const { setKernel, render } = await setup({ kernel: null, saved: SAVED });
    fakes.managers[0]!.gate = new Promise<void>(resolve => (release = resolve));
    const early = await render('s1');
    early.renderer.dispose();
    release();
    await tick();
    expect(fakes.managers[0]!.views[0]!.remove).toHaveBeenCalled();

    fakes.managers[0]!.gate = undefined;
    const late = await render('s1');
    late.renderer.dispose();
    // Disposing is not the kernel closing the view.
    expect(late.mimeModel.data[VIEW]).toEqual({ model_id: 's1' });
    setKernel({ id: 'k1' });
    await restored();
    expect(fakes.managers[1]!.views).toHaveLength(0);
  });

  it('hides for a removed view, and when the kernel closes it', async () => {
    const { render } = await setup();
    expect((await render('')).renderer.isHidden).toBe(true);
    fakes.managers[0]!.register_model('w1', Promise.resolve(fakes.model()));
    await restored();
    const { renderer, mimeModel } = await render('w1');
    fakes.managers[0]!.views[0]!.luminoWidget.dispose();
    expect(renderer.isHidden).toBe(true);
    expect(mimeModel.data[VIEW]).toEqual({ model_id: '' });
  });

  it('says it is loading until the session has joined, then that it needs a kernel', async () => {
    const { join, render } = await setup({ kernel: null, joined: false });
    const { renderer } = await render('w1');
    expect(renderer.node).toHaveTextContent('Loading widget…');
    join();
    await tick();
    expect(renderer.node).toHaveTextContent(NEEDS_KERNEL);
  });

  it('waits for the join when the saved state lacks the model', async () => {
    const { join, render } = await setup({ kernel: null, saved: SAVED, joined: false });
    const { renderer } = await render('other');
    expect(renderer.node).toHaveTextContent('Loading widget…');
    join();
    await tick();
    expect(renderer.node).toHaveTextContent(NEEDS_KERNEL);
  });

  it('shows the fallback for a model the restored kernel lacks', async () => {
    const { render } = await setup();
    const { renderer } = await render('w1');
    expect(renderer.node).toHaveTextContent('Loading widget…');
    await restored();
    expect(renderer.node).toHaveTextContent(NEEDS_KERNEL);
  });

  it('shows the fallback when the restore fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { render } = await setup();
    const { renderer } = await render('w1');
    fakes.managers[0]!.failLoad(new Error('no comms'));
    await tick();
    expect(renderer.node).toHaveTextContent(NEEDS_KERNEL);
    expect(error).toHaveBeenCalledWith('Restoring widgets:', expect.any(Error));
    error.mockRestore();
  });

  it('shows a richer type from the bundle instead of the message', async () => {
    const { render } = await setup({ kernel: null });
    const { renderer } = await render('w1', { 'text/html': 'a chart' });
    expect(renderer.node).toHaveTextContent('a chart');
    expect(renderer.node).not.toHaveTextContent(NEEDS_KERNEL);
  });

  it('gives a richer type no Run button, and draws new data on the same renderer', async () => {
    const { widgets, render } = await setup({ kernel: null, runner: () => () => {} });
    const { renderer } = await render('w1', { 'text/html': '<button>sort</button>' });
    widgets.refresh();
    expect(renderer.node.querySelectorAll('button')).toHaveLength(0);
    await renderer.renderModel(
      new MimeModel({ data: { [VIEW]: { model_id: 'w1' }, 'text/html': 'next' }, trusted: true }),
    );
    expect(renderer.node).toHaveTextContent('next');
  });

  it('drops the old view when it is given another widget', async () => {
    const { render } = await setup();
    fakes.managers[0]!.register_model('w1', Promise.resolve(fakes.model()));
    await restored();
    const { renderer } = await render('w1');
    await renderer.renderModel(new MimeModel({ data: { [VIEW]: { model_id: 'w2' } } }));
    expect(views(renderer)).toBe(0);
    expect(renderer.node).toHaveTextContent(NEEDS_KERNEL);
  });

  it('leaves an untrusted output to its text', async () => {
    const { render } = await setup({ kernel: null });
    const { renderer } = await render('w1', {}, false);
    expect(renderer.node).toHaveTextContent('Widget(w1)');
  });

  it('has a Run button only where there is a cell to run', async () => {
    const run = vi.fn();
    let may = false;
    const { widgets, render } = await setup({
      kernel: null,
      runner: () => (may ? run : undefined),
    });
    const { renderer } = await render('w1');
    const button = () => renderer.node.querySelector('button');
    expect(button()).toBeNull();
    may = true;
    widgets.refresh();
    expect(button()).toHaveAttribute('type', 'button');
    expect(button()).toHaveTextContent('Run cell');
    expect(button()!.closest('[data-lm-suppress-shortcuts]')).not.toBeNull();
    button()!.click();
    expect(run).toHaveBeenCalledTimes(1);
    may = false;
    widgets.refresh();
    expect(button()).toBeNull();
  });
});

describe('writing the widget state', () => {
  const LIVE = state({ a: { model_name: 'M', state: { value: 1 } } });

  /** A restored kernel manager with one widget, and fake timers. */
  async function live(options: Setup = {}) {
    const made = await setup(options);
    await restored();
    vi.useFakeTimers();
    const manager = fakes.managers[0]!;
    manager.state = structuredClone(LIVE);
    const widget = fakes.model();
    manager.register_model('a', Promise.resolve(widget));
    await vi.advanceTimersByTimeAsync(0);
    const writes = vi.spyOn(made.model, 'setMetadata');
    const change = (value: number) => {
      manager.state = state({ a: { model_name: 'M', state: { value } } });
      widget.emit('change');
    };
    return { ...made, manager, widget, writes, change };
  }

  it('writes once, a second after the last change, and not what is there', async () => {
    const { model, writes, change } = await live();
    await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS);
    expect(metadata(model)).toEqual(LIVE);
    expect(writes).toHaveBeenCalledTimes(1);
    for (const value of [2, 3, 4]) {
      change(value);
      await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS - 1);
    }
    expect(writes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(metadata(model)).toEqual(state({ a: { model_name: 'M', state: { value: 4 } } }));
    change(4);
    await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it('writes when a widget closes, without it', async () => {
    const { model, manager, widget } = await live();
    addOutput(model, 'a');
    await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS);
    manager.state = state({});
    widget.emit('comm:close');
    await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS);
    expect(metadata(model)).toEqual(state({}));
  });

  it('doesn’t count what a restore does, but does a widget opened during one', async () => {
    const { model, setKernel } = await setup({ kernel: null, saved: SAVED });
    addOutput(model, 's1');
    vi.useFakeTimers();
    const writes = vi.spyOn(model, 'setMetadata');
    setKernel({ id: 'k1' });
    const manager = fakes.managers[1]!;
    const restoredModel = fakes.model();
    manager.register_model('r', Promise.resolve(restoredModel));
    await vi.advanceTimersByTimeAsync(0);
    restoredModel.emit('change');
    manager.finishLoad();
    await vi.advanceTimersByTimeAsync(5 * WIDGET_STATE_DELAY_MS);
    expect(writes).not.toHaveBeenCalled();

    // The first run's widget, opened while the restore is still going.
    setKernel({ id: 'k2' });
    const next = fakes.managers[2]!;
    next.state = LIVE;
    await next.handle_comm_open({ id: 'a' });
    await vi.advanceTimersByTimeAsync(2 * WIDGET_STATE_DELAY_MS);
    expect(writes).not.toHaveBeenCalled();
    next.finishLoad();
    await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('flushes a pending write, and nothing otherwise', async () => {
    const { model, widgets, writes, change } = await live();
    widgets.flush();
    expect(writes).toHaveBeenCalledTimes(1);
    widgets.flush();
    await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS);
    expect(writes).toHaveBeenCalledTimes(1);
    change(9);
    expect(metadata(model)).toEqual(LIVE);
    widgets.flush();
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it('keeps a refused write for later', async () => {
    let editable = false;
    const { widgets, writes } = await live({ canWrite: () => editable });
    await vi.advanceTimersByTimeAsync(WIDGET_STATE_DELAY_MS);
    widgets.flush();
    expect(writes).not.toHaveBeenCalled();
    editable = true;
    widgets.flush();
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('writes what is pending before the kernel’s manager goes', async () => {
    const { model, manager, setKernel } = await live();
    manager.dispose.mockImplementation(() => (manager.state = state({})));
    setKernel(null);
    expect(metadata(model)).toEqual(LIVE);
  });

  it('keeps the saved state of widgets the outputs show and the kernel lacks', async () => {
    const saved = state({
      box: { state: { children: ['IPY_MODEL_child'] } },
      child: { state: {} },
      unused: { state: {} },
    });
    const { model, widgets } = await setup({ saved });
    addOutput(model, 'box');
    await restored();
    fakes.managers[0]!.state = LIVE;
    widgets.saveState(model);
    expect(Object.keys((metadata(model) as typeof saved).state).sort()).toEqual([
      'a',
      'box',
      'child',
    ]);
  });

  it('saves nothing while restoring, or over the file’s state after a failed restore', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { model, widgets } = await setup({ saved: SAVED });
    fakes.managers[0]!.state = LIVE;
    widgets.saveState(model);
    expect(metadata(model)).toEqual(SAVED);
    fakes.managers[0]!.failLoad(new Error('no comms'));
    await tick();
    widgets.saveState(model);
    expect(metadata(model)).toEqual(SAVED);
    error.mockRestore();
  });

  it('leaves a notebook without widgets alone, and clears stale state', async () => {
    const { model, widgets } = await setup();
    await restored();
    widgets.saveState(model);
    expect(model.getMetadata('widgets')).toBeUndefined();
    model.setMetadata('widgets', { [STATE_KEY]: state({ old: {} }) });
    widgets.saveState(model);
    expect(metadata(model)).toEqual(state({}));
  });

  it('saves nothing without a kernel', async () => {
    const { model, widgets } = await setup({ kernel: null, saved: SAVED });
    widgets.saveState(model);
    expect(metadata(model)).toEqual(SAVED);
  });
});

beforeEach(() => {
  fakes.managers.length = 0;
});
