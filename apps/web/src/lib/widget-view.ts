/**
 * The widget-view renderer: upstream's `WidgetRenderer`
 * (`@jupyter-widgets/jupyterlab-manager/lib/renderer`), except that it draws
 * from whichever manager the notebook has now ({@link ManagerHolder}), so a
 * kernel that joins later redraws it in place, without touching the document.
 * With no model to draw it shows the output's next richest type, or says the
 * widget needs its kernel.
 */
import type { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';
import {
  WIDGET_VIEW_MIMETYPE,
  type LabWidgetManager,
} from '@jupyter-widgets/jupyterlab-manager/lib/manager';
import { Signal } from '@lumino/signaling';
import { Panel, Widget } from '@lumino/widgets';

/**
 * How to run the cell holding `node`: undefined when there is no cell there
 * (the journal view), null when it can't be run now.
 */
export type CellRunner = (node: HTMLElement) => (() => void) | null | undefined;

/** The manager the notebook's widget views draw from, shared by its renderers. */
export class ManagerHolder {
  /** Undefined with no kernel and no saved widget state. */
  manager: LabWidgetManager | undefined;
  /** The session has rejoined its kernel, or found none. */
  settled = false;
  /**
   * The manager, or what it knows, changed. `upgraded`: from no kernel
   * (none, or saved state) to a kernel's manager.
   */
  readonly changed = new Signal<ManagerHolder, { upgraded: boolean }>(this);
}

export interface WidgetViewOptions {
  holder: ManagerHolder;
  rendermime: IRenderMimeRegistry;
  runner?: CellRunner;
  /** Whether `manager` may still find a model it doesn't have now. */
  waiting: (manager: LabWidgetManager) => boolean;
}

export class WidgetViewRenderer extends Panel implements IRenderMime.IRenderer {
  private model?: IRenderMime.IMimeModel;
  /** The live view. */
  private view?: Widget;
  /** What stands in for it: a loading line, the fallback or an error. */
  private stand?: Widget;
  /** The manager whose lack of the model the fallback shows. */
  private fallback?: { manager: LabWidgetManager | undefined; message?: Widget };
  /** A draw is waiting for something the manager doesn't have yet. */
  private pending = false;
  /** Bumped by every draw and by dispose: older async work is dropped. */
  private generation = 0;

  constructor(private readonly options: WidgetViewOptions) {
    super();
    options.holder.changed.connect(this.onManagerChanged, this);
  }

  renderModel(model: IRenderMime.IMimeModel): Promise<void> {
    const previous = this.model && this.source().model_id;
    this.model = model;
    const same = previous === this.source().model_id;
    // Rendered again with the same widget: the view there is is it.
    if (this.view && !this.pending && same) return Promise.resolve();
    // Another widget's view, or a fallback from the old data: not this one's.
    if (!same) this.removeView();
    this.clearStand();
    return this.draw();
  }

  /** Show or drop the fallback's button again: what may run has changed. */
  refresh(): void {
    // Only the message has the button, not a richer type shown instead.
    const node = this.fallback?.message?.node;
    if (!node) return;
    const button = node.querySelector('button');
    const run = this.options.runner?.(this.node);
    node.querySelector('p')!.textContent =
      run === undefined
        ? 'This widget needs its kernel. Run its cell in the notebook to show it again.'
        : 'This widget needs its kernel. Run the cell to show it again.';
    if (run && !button) {
      const next = document.createElement('button');
      next.type = 'button';
      next.className = 'gn-widget-run';
      next.textContent = 'Run cell';
      next.addEventListener('click', () => this.options.runner?.(this.node)?.());
      node.append(next);
    } else if (!run) {
      button?.remove();
    }
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.generation++;
    this.options.holder.changed.disconnect(this.onManagerChanged, this);
    // Before `super.dispose`, which would dispose the view with its "closed"
    // handler still connected: that hides the output and blanks its id.
    this.removeView();
    super.dispose();
  }

  protected onAfterAttach(): void {
    // Now in its cell, which the button needs.
    this.refresh();
  }

  private source(): { model_id: string } {
    return this.model!.data[WIDGET_VIEW_MIMETYPE] as { model_id: string };
  }

  private onManagerChanged(_: ManagerHolder, { upgraded }: { upgraded: boolean }): void {
    // A view stays as it is when the kernel changes or goes; a kernel that
    // joins after none redraws it.
    if (this.model && (upgraded || this.pending || !this.view)) {
      this.draw().catch(e => console.error(e));
    }
  }

  private async draw(): Promise<void> {
    const generation = ++this.generation;
    const stale = () => this.isDisposed || generation !== this.generation;
    const { holder, waiting } = this.options;
    const id = this.source().model_id;
    // The view was removed.
    if (id === '') {
      this.pending = false;
      this.removeView();
      this.hide();
      return;
    }
    // Hidden after the kernel closed an earlier view.
    this.show();
    const manager = holder.manager;
    this.pending = true;
    // Until it is known that there is no model to draw.
    if (!this.view && !(this.fallback && this.fallback.manager === manager)) this.loading();
    if (!manager) {
      if (holder.settled) await this.showFallback(manager, stale);
      return;
    }
    let widgetModel;
    try {
      widgetModel = await manager.get_model(id);
    } catch {
      if (stale() || waiting(manager)) return;
      await this.showFallback(manager, stale);
      return;
    }
    if (stale()) return;
    let widget: Widget;
    try {
      const view = (await manager.create_view(widgetModel)) as unknown as {
        luminoWidget?: Widget;
        pWidget?: Widget;
        remove(): void;
      };
      if (stale()) {
        view.remove();
        return;
      }
      widget = (view.luminoWidget ?? view.pWidget)!;
    } catch (e) {
      if (stale()) return;
      console.error(e);
      this.pending = false;
      if (!this.view) this.setStand(text('Error displaying widget'));
      return;
    }
    this.pending = false;
    this.removeView();
    this.clearStand();
    this.view = widget;
    this.addWidget(widget);
    widget.disposed.connect(this.onViewClosed, this);
  }

  /** The kernel closed the view: hide, and say so in the output's data. */
  private onViewClosed(): void {
    this.view = undefined;
    this.hide();
    this.source().model_id = '';
  }

  private removeView(): void {
    const view = this.view;
    if (!view) return;
    this.view = undefined;
    view.disposed.disconnect(this.onViewClosed, this);
    view.dispose();
  }

  private clearStand(): void {
    this.fallback = undefined;
    this.stand?.dispose();
    this.stand = undefined;
  }

  private setStand(next: Widget): void {
    this.clearStand();
    this.stand = next;
    this.addWidget(next);
  }

  private loading(): void {
    this.setStand(text('Loading widget…'));
  }

  private async showFallback(
    manager: LabWidgetManager | undefined,
    stale: () => boolean,
  ): Promise<void> {
    this.pending = false;
    // A view still there (from the saved state, say) beats a message.
    if (this.view || (this.fallback && this.fallback.manager === manager)) return;
    const { rendermime } = this.options;
    const model = this.model!;
    const others = Object.fromEntries(
      Object.entries(model.data).filter(
        ([type]) => type !== WIDGET_VIEW_MIMETYPE && type !== 'text/plain',
      ),
    );
    const type = rendermime.preferredMimeType(others as never, model.trusted ? 'any' : 'ensure');
    if (type) {
      const renderer = rendermime.createRenderer(type);
      this.setStand(renderer);
      this.fallback = { manager };
      try {
        await renderer.renderModel(model);
      } catch (e) {
        if (!stale()) console.error(e);
      }
      return;
    }
    // `refresh` words it.
    const message = text('');
    message.addClass('gn-widget-fallback');
    // Enter and Space press the button, not the notebook's shortcuts.
    message.node.dataset.lmSuppressShortcuts = 'true';
    this.setStand(message);
    this.fallback = { manager, message };
    this.refresh();
  }
}

function text(value: string): Widget {
  const widget = new Widget();
  const p = document.createElement('p');
  p.textContent = value;
  widget.node.append(p);
  return widget;
}
