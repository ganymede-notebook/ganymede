/**
 * ipywidgets, loaded only when a notebook opens (its own chunk).
 *
 * JupyterLab's widget plugin (`@jupyter-widgets/jupyterlab-manager/lib/plugin`)
 * needs the application, a notebook tracker and a document context. The app
 * has none of those, so this uses the same manager JupyterLab uses for
 * consoles, `KernelWidgetManager`, which needs only the kernel: one per
 * kernel. The widget-view renderer is registered once, always, and draws
 * from whichever manager there is (`widget-view.ts`), so a kernel that joins
 * redraws the outputs in place, with no edit to the document.
 *
 * Without a kernel, widgets render from the state saved in the notebook's
 * metadata, as nbviewer and VS Code show them: a manager with no kernel
 * builds the models from that state, with no comms, so the views work in
 * the page (a slider moves, `jslink` holds) but nothing reaches Python.
 * When a kernel starts, its manager takes over and loads the saved models
 * that the kernel doesn't have, as JupyterLab's notebook manager does.
 *
 * A kernel's widgets' state goes into the metadata a second after it
 * changes (models opened, changed or closed; not what the manager's first
 * restore loads, so opening a notebook doesn't edit it), or 30 seconds after
 * the first unwritten change if it hasn't rested by then; also when the page
 * hides or closes, before a save, and before a kernel change or restart. A
 * write that isn't allowed, or falls during a restore, stays pending (and is
 * lost if the kernel restarts or changes first). A room's server saves the
 * file by itself, without asking the page.
 *
 * The widget-view renderer is not safe (as in JupyterLab), so outputs of a
 * notebook nobody trusted show their text until it is trusted.
 */
import type { ISessionContext } from '@jupyterlab/apputils';
import type { INotebookModel } from '@jupyterlab/notebook';
import type { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import type { Kernel } from '@jupyterlab/services';
import type { ISharedCodeCell } from '@jupyter/ydoc';
import { JSONExt, type ReadonlyPartialJSONValue } from '@lumino/coreutils';
import * as base from '@jupyter-widgets/base';
import type { ExportMap } from '@jupyter-widgets/base/lib/registry';
import { JUPYTER_CONTROLS_VERSION } from '@jupyter-widgets/controls/lib/version';
import {
  KernelWidgetManager,
  LabWidgetManager,
  WIDGET_STATE_MIMETYPE,
  WIDGET_VIEW_MIMETYPE,
} from '@jupyter-widgets/jupyterlab-manager/lib/manager';
import {
  OUTPUT_WIDGET_VERSION,
  OutputModel,
  OutputView,
} from '@jupyter-widgets/jupyterlab-manager/lib/output';
import type { IDisposable } from '@lumino/disposable';
import { ANYWIDGET_MODULE, ANYWIDGET_VERSION } from './anywidget-module';
import { parseJson } from './parse-json';
import { type CellRunner, ManagerHolder, WidgetViewRenderer } from './widget-view';

import '@jupyter-widgets/base/css/index.css';
import '@jupyter-widgets/controls/css/widgets-base.css';
// Icons on buttons and other controls (`icon='check'`), loaded with this
// chunk; see the stylesheet.
import '../styles/fontawesome.css';

/** `metadata.widgets[WIDGET_STATE_MIMETYPE]`, as nbformat saves it. */
type SavedState = Parameters<LabWidgetManager['set_state']>[0];

/** How long the widgets' state rests before it is written. */
export const WIDGET_STATE_DELAY_MS = 1_000;
/** The longest a change waits for it to rest. */
export const WIDGET_STATE_MAX_WAIT_MS = 30_000;

function savedState(model: INotebookModel): SavedState | undefined {
  const widgets = model.getMetadata('widgets') as Record<string, unknown> | undefined;
  const state = widgets?.[WIDGET_STATE_MIMETYPE] as SavedState | undefined;
  return state && typeof state.state === 'object' && Object.keys(state.state).length > 0
    ? state
    : undefined;
}

type LiveState = Record<string, ReadonlyPartialJSONValue> & {
  state: Record<string, ReadonlyPartialJSONValue>;
};

/** The live widgets' state, as a file holds it, so the two compare equal. */
function liveState(manager: LabWidgetManager): LiveState {
  const live = manager.get_state_sync({ drop_defaults: true }) as object;
  return parseJson(JSON.stringify({ state: {}, ...live })) as LiveState;
}

/**
 * A kernel's manager that also builds the notebook's saved models the kernel
 * doesn't have (without comms), as JupyterLab's notebook manager does: after
 * the kernel's own, and before `restored`, so a renderer waiting for a saved
 * model finds it. Runs again on each reconnect. `restored` is emitted also
 * when it fails, so renderers stop waiting.
 *
 * A restart marks every comm dead, which empties the live state, so what is
 * waiting to be written goes first (`beforeDisconnect`).
 */
class NotebookKernelWidgetManager extends KernelWidgetManager {
  // Set right after `super()`, whose `restoreWidgets` reads it only after
  // its first `await`.
  private saved!: () => SavedState | undefined;
  /** Called when a widget opens, changes or closes. */
  onChange?: () => void;
  /** Called while the live state is still whole, before a restart drops it. */
  beforeDisconnect?: () => void;
  /** The last restore failed. */
  failed?: boolean;
  /** It failed to load from the kernel: the file's state isn't overwritten. */
  keepFile?: boolean;
  /**
   * It failed on the file's own state, which the next write replaces, with
   * nothing carried over from it.
   */
  badState?: boolean;
  /** The kernel didn't say which comms it has. */
  private unanswered?: boolean;
  /** The first restore has ended, well or not: from then on, changes count. */
  private restoredOnce?: boolean;
  /**
   * The kernel's widgets were compared with the file's (`compareWith`). Once:
   * a later restore may leave the models this page has as they were, older
   * than the file, and those it brings up to date say that they changed.
   */
  private compared?: boolean;
  /** Models the kernel closed: their saved state isn't kept. */
  readonly closed = new Set<string>();
  /**
   * Models this page has newer state for than the file, since it last wrote.
   * For the others the file's entry stays: another window on the notebook may
   * have written it, and a kernel needn't tell this one.
   */
  readonly newer = new Set<string>();

  constructor(
    kernel: Kernel.IKernelConnection,
    rendermime: IRenderMimeRegistry,
    saved: () => SavedState | undefined,
  ) {
    super(kernel, rendermime);
    this.saved = saved;
  }

  get restoring(): boolean {
    return this._kernelRestoreInProgress;
  }

  private changed(id: string): void {
    this.newer.add(id);
    this.onChange?.();
  }

  /** Marks what the kernel holds and the file doesn't, or has otherwise. */
  private compareWith(saved: SavedState | undefined): void {
    this.compared = true;
    for (const [id, entry] of Object.entries(liveState(this).state)) {
      const before = saved?.state[id] as ReadonlyPartialJSONValue | undefined;
      if (before === undefined || !JSONExt.deepEqual(before, entry)) this.newer.add(id);
    }
  }

  disconnect(): void {
    // The kernel's signals still reach a manager that was disposed.
    if (!this.isDisposed) this.beforeDisconnect?.();
    super.disconnect();
  }

  async _get_comm_info() {
    try {
      return await super._get_comm_info();
    } catch (e) {
      this.unanswered = true;
      throw e;
    }
  }

  register_model(model_id: string, promise: Promise<base.WidgetModel>): void {
    super.register_model(model_id, promise);
    // What the first restore loads is not a change: opening a notebook must
    // not edit it. A later restore (a reconnect) brings what changed while
    // the page was away.
    const counts = this.restoredOnce;
    promise.then(
      model => {
        model.on('change', () => {
          if (this.restoredOnce) this.changed(model_id);
          // Not written by itself, but newer than the file.
          else this.newer.add(model_id);
        });
        model.once('comm:close', () => {
          this.closed.add(model_id);
          this.onChange?.();
        });
        if (counts) this.changed(model_id);
      },
      () => {
        // The manager that asked for the model reports why it isn't there.
      },
    );
  }

  // A widget the kernel opens counts even during the first restore: a first run's
  // widgets arrive before the restore, queued behind it, is answered.
  async handle_comm_open(
    ...args: Parameters<KernelWidgetManager['handle_comm_open']>
  ): Promise<base.WidgetModel> {
    const model = await super.handle_comm_open(...args);
    this.changed(args[0].comm_id);
    return model;
  }

  async restoreWidgets(): Promise<void> {
    try {
      this._kernelRestoreInProgress = true;
      this.failed = this.keepFile = this.badState = false;
      await this._loadFromKernel();
      const state = this.saved();
      // Not an edit by itself, but the next write takes it along.
      if (!this.compared) this.compareWith(state);
      if (state) {
        this.unanswered = false;
        try {
          await this.set_state(this.filterExistingModelState(state));
        } catch (e) {
          // `set_state` asks the kernel too: that failing isn't the file's.
          this.badState = !this.unanswered;
          throw e;
        }
      }
      this._restoredStatus = true;
    } catch (e) {
      // As KernelWidgetManager: a failed restore leaves the status unset.
      this.failed = true;
      this.keepFile = !this.badState;
      console.error('Restoring widgets:', e);
    } finally {
      this._kernelRestoreInProgress = false;
      this.restoredOnce = true;
    }
    this._restored.emit();
  }
}

/** Widgets from the notebook's saved state, for when there is no kernel. */
class SavedStateWidgetManager extends LabWidgetManager {
  failed?: boolean;

  get kernel(): Kernel.IKernelConnection | null {
    return null;
  }

  // No comms: `set_state` builds every model without one.
  async _get_comm_info(): Promise<object> {
    return {};
  }

  async _create_comm(): Promise<never> {
    throw new Error('There is no kernel for this widget to talk to.');
  }

  /** Build the models, then let renderers waiting for them try again. */
  async load(state: SavedState): Promise<void> {
    try {
      await this.set_state(state);
      this._restoredStatus = true;
    } catch (e) {
      this.failed = true;
      console.error('Saved widget state:', e);
    }
    this._restored.emit();
  }
}

function register<T extends LabWidgetManager>(manager: T): T {
  manager.register({
    name: '@jupyter-widgets/base',
    version: base.JUPYTER_WIDGETS_VERSION,
    exports: {
      WidgetModel: base.WidgetModel,
      WidgetView: base.WidgetView,
      DOMWidgetView: base.DOMWidgetView,
      DOMWidgetModel: base.DOMWidgetModel,
      LayoutModel: base.LayoutModel,
      LayoutView: base.LayoutView,
      StyleModel: base.StyleModel,
      StyleView: base.StyleView,
      ErrorWidgetView: base.ErrorWidgetView,
    },
  });
  // The controls are the bulk of ipywidgets; fetch them on first use. The
  // module also exports non-widget values (`version`, `default`), which the
  // manager ignores.
  manager.register({
    name: '@jupyter-widgets/controls',
    version: JUPYTER_CONTROLS_VERSION,
    exports: () => import('@jupyter-widgets/controls') as unknown as Promise<ExportMap>,
  });
  manager.register({
    name: '@jupyter-widgets/output',
    version: OUTPUT_WIDGET_VERSION,
    exports: { OutputModel, OutputView },
  });
  // anywidget, which cdp-kernel's `jupyter.widget` opens (#417): views run
  // in sandboxed frames, so the module is small; fetched on first use.
  manager.register({
    name: ANYWIDGET_MODULE,
    version: ANYWIDGET_VERSION,
    exports: () => import('./anywidget') as unknown as Promise<ExportMap>,
  });
  return manager;
}

function createKernelManager(
  kernel: Kernel.IKernelConnection,
  rendermime: IRenderMimeRegistry,
  model: INotebookModel,
) {
  return register(new NotebookKernelWidgetManager(kernel, rendermime, () => savedState(model)));
}

const report = (e: unknown) => console.error('Widgets:', e);

function createSavedStateManager(rendermime: IRenderMimeRegistry, state: SavedState) {
  const manager = register(new SavedStateWidgetManager(rendermime));
  manager.load(state).catch(report);
  return manager;
}

/** The widgets the notebook's outputs show, directly or through others. */
function referencedIds(model: INotebookModel, state: Record<string, unknown>): Set<string> {
  const queue: string[] = [];
  for (let i = 0; i < model.cells.length; i++) {
    const cell = model.cells.get(i).sharedModel;
    if (cell.cell_type !== 'code') continue;
    for (const output of (cell as ISharedCodeCell).getOutputs()) {
      const data = (output as { data?: Record<string, unknown> }).data;
      const view = data?.[WIDGET_VIEW_MIMETYPE] as { model_id?: string } | undefined;
      if (view?.model_id) queue.push(view.model_id);
    }
  }
  const found = new Set<string>();
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (found.has(id) || !(id in state)) continue;
    found.add(id);
    // References from one model's state to another (children, layout, style)
    // and the widgets an Output widget shows.
    const refs = JSON.stringify(state[id]).matchAll(/"(?:IPY_MODEL_|model_id":")([^"]+)"/g);
    for (const ref of refs) queue.push(ref[1]!);
  }
  return found;
}

export interface NotebookWidgets extends IDisposable {
  /**
   * Put the state of the live widgets into the notebook's metadata
   * (`metadata.widgets["application/vnd.jupyter.widget-state+json"]`), for
   * renderers that show widgets without a kernel, keeping the saved state of
   * widgets the outputs still show and the kernel no longer has (unless that
   * state couldn't be loaded). Does nothing without a kernel, while the
   * widgets are being restored, over saved state after a failure to load
   * from the kernel, or in a notebook that has no widgets and no saved state.
   */
  saveState(model: INotebookModel): void;
  /** Write now what is waiting to be written. */
  flush(): void;
  /**
   * The session's join has ended, well or not: stop saying a widget is
   * loading when there is no kernel to load it from.
   */
  joined(): void;
  /**
   * Whether the notebook can be edited or run has changed: update the
   * outputs' Run buttons, and try a write that was refused.
   */
  refresh(): void;
}

export interface WidgetsOptions {
  /** Whether the notebook may be edited now; a refused write stays pending. */
  canWrite?: () => boolean;
  /** Runs the cell holding a node (`CellRunner`). */
  runner?: CellRunner;
}

/**
 * Render ipywidgets in this notebook, following its session's kernel, and
 * from the notebook's saved widget state while there is none. Call it before
 * the notebook widget gets `model`, so saved outputs render with it, and
 * `joined()` once the session's join ends.
 */
export function attachWidgets(
  session: ISessionContext,
  rendermime: IRenderMimeRegistry,
  model: INotebookModel,
  { canWrite = () => true, runner }: WidgetsOptions = {},
): NotebookWidgets {
  const holder = new ManagerHolder();
  const renderers = new Set<WidgetViewRenderer>();
  let manager: NotebookKernelWidgetManager | SavedStateWidgetManager | undefined;
  let disposed = false;
  let pending = false;
  // The write once the state rests, and the one if it doesn't.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    clearTimeout(latest);
    latest = undefined;
  };

  const saveState = (target: INotebookModel) => {
    // Without a kernel the saved state is what there is: leave it. While
    // restoring, the manager has only part of it.
    if (!(manager instanceof NotebookKernelWidgetManager) || manager.restoring) return;
    const before = target.getMetadata('widgets') as ReadonlyPartialJSONValue | undefined;
    // After a failure to load from the kernel too.
    if (manager.keepFile && before !== undefined) return;
    const live = liveState(manager);
    const state: Record<string, ReadonlyPartialJSONValue> = { ...live.state };
    const saved = manager.badState
      ? undefined
      : (savedState(target)?.state as Record<string, ReadonlyPartialJSONValue> | undefined);
    if (saved) {
      for (const id of Object.keys(state)) {
        const before = saved[id];
        if (before !== undefined && !manager.newer.has(id)) state[id] = before;
      }
      for (const id of referencedIds(target, saved)) {
        if (!(id in state) && !manager.closed.has(id)) state[id] = saved[id]!;
      }
    }
    pending = false;
    cancel();
    if (Object.keys(state).length === 0 && before === undefined) return;
    const next = { [WIDGET_STATE_MIMETYPE]: { ...live, state } };
    if (before === undefined || !JSONExt.deepEqual(before, next)) {
      target.setMetadata('widgets', next);
    }
    // Replaced: what it holds now can be carried over.
    manager.badState = false;
    manager.newer.clear();
  };
  const flush = () => {
    cancel();
    if (pending && !model.isDisposed && canWrite()) saveState(model);
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(flush, WIDGET_STATE_DELAY_MS);
    latest ??= setTimeout(flush, WIDGET_STATE_MAX_WAIT_MS);
  };
  const changed = () => {
    pending = true;
    schedule();
  };
  const onRestored = () => {
    if (disposed) return;
    // A write held back by the restore.
    if (pending) schedule();
    holder.changed.emit({ upgraded: false });
  };

  const update = () => {
    const kernel = session.session?.kernel ?? null;
    if (manager && manager.kernel === kernel) return;
    const wasLive = manager instanceof NotebookKernelWidgetManager;
    // The old kernel's widgets, while its manager still has them.
    flush();
    manager?.dispose();
    const state = kernel ? undefined : savedState(model);
    manager = kernel
      ? createKernelManager(kernel, rendermime, model)
      : state
        ? createSavedStateManager(rendermime, state)
        : undefined;
    manager?.restored.connect(onRestored);
    if (manager instanceof NotebookKernelWidgetManager) {
      manager.onChange = changed;
      manager.beforeDisconnect = flush;
    }
    holder.manager = manager;
    holder.changed.emit({ upgraded: !wasLive && !!kernel });
  };

  rendermime.addFactory(
    {
      safe: false,
      mimeTypes: [WIDGET_VIEW_MIMETYPE],
      createRenderer: () => {
        const renderer = new WidgetViewRenderer({
          holder,
          rendermime,
          runner,
          waiting: m =>
            (!holder.settled && !(m instanceof NotebookKernelWidgetManager)) ||
            (!m.restoredStatus && !(m as { failed?: boolean }).failed),
        });
        renderers.add(renderer);
        renderer.disposed.connect(() => renderers.delete(renderer));
        return renderer;
      },
    },
    -10,
  );
  update();
  session.kernelChanged.connect(update);
  return {
    get isDisposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancel();
      session.kernelChanged.disconnect(update);
      rendermime.removeMimeType(WIDGET_VIEW_MIMETYPE);
      manager?.dispose();
    },
    saveState,
    flush,
    joined() {
      if (disposed) return;
      holder.settled = true;
      holder.changed.emit({ upgraded: false });
    },
    refresh() {
      renderers.forEach(r => r.refresh());
      if (pending) schedule();
    },
  };
}
