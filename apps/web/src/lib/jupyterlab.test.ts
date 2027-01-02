import '../test/notebook-env';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type * as nbformat from '@jupyterlab/nbformat';
import type { Notebook } from '@jupyterlab/notebook';
import type { Contents } from '@jupyterlab/services';
import { Signal } from '@lumino/signaling';
import type { IDisposable } from '@lumino/disposable';

// JupyterLab's real Notebook, CodeMirror editors and commands in jsdom, with
// a fake kernel answering `complete_request` and `inspect_request`. What the
// popups look like, and the keyboard, are left to the end-to-end suite.

// ReactWidget (the find bar) waits for an idle callback after rendering.
globalThis.requestIdleCallback ??= ((cb: () => void) =>
  setTimeout(cb, 0)) as unknown as typeof requestIdleCallback;
// CodeMirror measures text; jsdom has no layout.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
Element.prototype.scrollTo ??= () => {};

const jupyterlab = await import('./jupyterlab');
const { attachEditing, createCommands, createNotebook, createRendermime } = jupyterlab;
const { NotebookModel } = await import('@jupyterlab/notebook');
const { Widget } = await import('@lumino/widgets');
const { CompletionProviderManager, ContextCompleterProvider } =
  await import('@jupyterlab/completer');
const { resetKeys, setKeys } = await import('./shortcuts');
const { lateIOSKeysPlugin } = await import('./late-ios-keys');

const CONTENT: nbformat.INotebookContent = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    {
      cell_type: 'code',
      id: 'a',
      source: 'moons = 4\nprint',
      metadata: {},
      outputs: [],
      execution_count: null,
    },
    { cell_type: 'markdown', id: 'b', source: 'Ganymede and Io', metadata: {} },
  ],
};

function fakeKernel() {
  return {
    requestComplete: vi.fn(async () => ({
      content: { status: 'ok', matches: ['moons'], cursor_start: 0, cursor_end: 2, metadata: {} },
    })),
    requestInspect: vi.fn(async () => ({
      content: { status: 'ok', found: true, data: { 'text/plain': 'print(*args)' }, metadata: {} },
    })),
  };
}

let notebook: Notebook;
let editing: IDisposable;
let kernel: ReturnType<typeof fakeKernel>;
let holder: HTMLDivElement;
let commands: ReturnType<typeof createCommands>;
let onCellMenu: ReturnType<typeof vi.fn<(cell: unknown, anchor: HTMLElement) => void>>;

beforeEach(() => {
  kernel = fakeKernel();
  const owner = {};
  const session = {
    session: { kernel },
    sessionChanged: new Signal(owner),
    kernelChanged: new Signal(owner),
  } as unknown as ISessionContext;
  const rendermime = createRendermime('', {} as Contents.IManager);
  notebook = createNotebook(rendermime);
  const model = new NotebookModel();
  model.fromJSON(CONTENT);
  notebook.model = model;
  holder = document.createElement('div');
  document.body.append(holder);
  Widget.attach(notebook, holder);
  notebook.activeCellIndex = 0;
  commands = createCommands(notebook, session);
  onCellMenu = vi.fn<(cell: unknown, anchor: HTMLElement) => void>();
  editing = attachEditing(notebook, session, rendermime, commands, { onCellMenu });
});

afterEach(() => {
  editing.dispose();
  const model = notebook.model;
  notebook.dispose();
  model?.dispose();
  holder.remove();
});

const binding = (command: string) => commands.keyBindings.filter(b => b.command === command);

it('gives code and Markdown cells the late iOS key guard (#1567)', () => {
  for (const cell of notebook.widgets) {
    notebook.activeCellIndex = notebook.widgets.indexOf(cell);
    const view = (cell.editor as CodeMirrorEditor).editor;
    expect(view.plugin(lateIOSKeysPlugin)).not.toBeNull();
  }
  expect(notebook.widgets).toHaveLength(2);
});

describe('attachEditing', () => {
  it('binds JupyterLab’s keys to completion, inspection and find', () => {
    const id = notebook.id;
    expect(binding('completer:invoke')).toMatchObject([
      {
        keys: ['Tab'],
        selector: `#${id}.jp-mod-editMode .jp-mod-completer-enabled:not(.jp-mod-at-line-beginning)`,
      },
    ]);
    expect(binding('completer:select')).toMatchObject([
      { keys: ['Enter'], selector: `#${id} .jp-mod-completer-active` },
    ]);
    expect(binding('tooltip:launch')[0]!.keys).toEqual(['Shift Tab']);
    expect(binding('tooltip:launch')[0]!.selector).toContain(':not(.jp-mod-completer-active)');
    expect(binding('find').map(b => b.selector)).toEqual([`#${id}`, `#${id}-search`]);
    expect(binding('find-close')).toMatchObject([{ keys: ['Escape'], selector: `#${id}-search` }]);
  });

  it('asks the kernel for completions at the cursor', async () => {
    const editor = notebook.activeCell!.editor!;
    editor.setCursorPosition({ line: 1, column: 2 });
    await vi.waitFor(() => expect(commands.hasCommand('completer:invoke')).toBe(true));
    // The completer is wired to the active cell asynchronously.
    await vi.waitFor(async () => {
      await commands.execute('completer:invoke');
      expect(kernel.requestComplete).toHaveBeenCalled();
    });
    expect(kernel.requestComplete).toHaveBeenLastCalledWith({
      code: 'moons = 4\nprint',
      cursor_pos: 12,
    });
  });

  it('shows the kernel’s inspection in a tooltip, and dismisses it', async () => {
    notebook.activeCell!.editor!.setCursorPosition({ line: 1, column: 5 });
    await commands.execute('tooltip:launch');
    expect(kernel.requestInspect).toHaveBeenCalledWith({
      code: 'moons = 4\nprint',
      cursor_pos: 15,
      detail_level: 0,
    });
    const tooltip = document.querySelector('.jp-Tooltip');
    expect(tooltip).not.toBeNull();
    expect(tooltip!.textContent).toContain('print(*args)');
    await commands.execute('tooltip:dismiss');
    expect(document.querySelector('.jp-Tooltip')).toBeNull();
  });

  it('shows no tooltip when the kernel finds nothing', async () => {
    kernel.requestInspect.mockResolvedValueOnce({
      content: { status: 'ok', found: false, data: {}, metadata: {} },
    } as never);
    await commands.execute('tooltip:launch');
    expect(document.querySelector('.jp-Tooltip')).toBeNull();
  });

  it('opens the find bar next to the notebook, and closes it', async () => {
    await commands.execute('find');
    const bar = holder.querySelector(':scope > .jp-DocumentSearch-overlay');
    expect(bar).not.toBeNull();
    expect(bar!.id).toBe(`${notebook.id}-search`);
    // Rendered by React, a moment later.
    await vi.waitFor(() => expect(bar!.querySelector('textarea, input')).not.toBeNull());
    await commands.execute('find-close');
    expect(holder.querySelector('.jp-DocumentSearch-overlay')).toBeNull();
  });

  it('puts the cell toolbar on the active cell', async () => {
    await vi.waitFor(() =>
      expect(notebook.activeCell!.node.querySelector('.jp-cell-toolbar')).not.toBeNull(),
    );
    const titles = () =>
      [...notebook.activeCell!.node.querySelectorAll('.jp-cell-toolbar [title]')].map(b =>
        b.getAttribute('title'),
      );
    await vi.waitFor(() => expect(titles()).toHaveLength(4));
    expect(titles()).toEqual([
      'Move cell up (Ctrl+Shift+Up)',
      'Move cell down (Ctrl+Shift+Down)',
      'Duplicate cell',
      'Cell actions',
    ]);
    const names = () =>
      [...notebook.activeCell!.node.querySelectorAll('.jp-cell-toolbar [title]')].map(b =>
        b.getAttribute('aria-label'),
      );
    const plain = ['Move cell up', 'Move cell down', 'Duplicate cell', 'Cell actions'];
    expect(names()).toEqual(plain);
    try {
      setKeys('move-up', [['Alt U']]);
      await vi.waitFor(() => expect(titles()[0]).toBe('Move cell up (Alt+U)'));
      setKeys('move-up', []);
      await vi.waitFor(() => expect(titles()[0]).toBe('Move cell up'));
      expect(names()).toEqual(plain);
    } finally {
      resetKeys();
    }
  });

  it('stops following the move keys once disposed', async () => {
    const button = () =>
      notebook.activeCell!.node.querySelector('.jp-cell-toolbar [title^="Move"]');
    await vi.waitFor(() => expect(button()).not.toBeNull());
    editing.dispose();
    // A listener left behind would redraw its disposed button.
    const update = vi.spyOn(Widget.prototype, 'update');
    try {
      setKeys('move-up', [['Alt U']]);
      expect(update).not.toHaveBeenCalled();
    } finally {
      update.mockRestore();
      resetKeys();
    }
  });

  it('opens the cell menu from the capsule’s ⋯ (#852)', async () => {
    const findMore = () =>
      notebook.activeCell!.node.querySelector<HTMLButtonElement>(
        '.jp-cell-toolbar [title="Cell actions"]',
      );
    await vi.waitFor(() => expect(findMore()).not.toBeNull());
    const more = findMore()!;
    await vi.waitFor(() => expect(more.disabled).toBe(false));
    more.click();
    expect(onCellMenu).toHaveBeenCalledTimes(1);
    expect(onCellMenu.mock.calls[0]![0]).toBe(notebook.activeCell);
    expect(onCellMenu.mock.calls[0]![1]).toBeInstanceOf(HTMLElement);
  });

  it('ignores mutating cell toolbar buttons when canEdit is false (#839)', async () => {
    editing.dispose();
    const session = {
      session: { kernel },
      sessionChanged: new Signal({}),
      kernelChanged: new Signal({}),
    } as unknown as ISessionContext;
    let editable = false;
    editing = attachEditing(
      notebook,
      session,
      notebook.rendermime,
      createCommands(notebook, session),
      {
        onCellMenu,
        canEdit: () => editable,
      },
    );
    const findDup = () =>
      notebook.activeCell!.node.querySelector<HTMLButtonElement>(
        '.jp-cell-toolbar [title="Duplicate cell"]',
      );
    await vi.waitFor(() => expect(findDup()).not.toBeNull());
    const dup = findDup()!;
    await vi.waitFor(() => expect(dup.disabled).toBe(false));
    const before = notebook.model!.cells.length;
    dup.click();
    expect(notebook.model!.cells.length).toBe(before);
    editable = true;
    dup.click();
    expect(notebook.model!.cells.length).toBe(before + 1);
  });
});

describe('Tab and Shift+Tab with no kernel', () => {
  const owner = {};
  let started: { kernel: unknown } | null;
  let session: ISessionContext;
  let ensureKernel: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let finish: (ok?: boolean) => void;
  let editable: boolean;
  let invoke: MockInstance;
  let update: MockInstance;

  /** A kernel as it boots: `info` answers at once unless a test holds it. */
  const booting = (info: Promise<unknown> = Promise.resolve({})) => ({
    ...fakeKernel(),
    info,
    status: 'starting',
    statusChanged: new Signal<object, string>(owner),
    isDisposed: false,
    disposed: new Signal<object, void>(owner),
  });
  let next: ReturnType<typeof booting>;

  beforeEach(async () => {
    editing.dispose();
    started = null;
    editable = true;
    next = booting();
    session = {
      get session() {
        return started;
      },
      sessionChanged: new Signal(owner),
      kernelChanged: new Signal(owner),
    } as unknown as ISessionContext;
    // One start, shared by every press, as NotebookPane's is.
    let pending: Promise<boolean> | undefined;
    ensureKernel = vi.fn(
      () =>
        (pending ??= new Promise<boolean>(resolve => {
          finish = (ok = true) => {
            if (ok) started = { kernel: next };
            resolve(ok);
          };
        })),
    );
    update = vi.spyOn(CompletionProviderManager.prototype, 'updateCompleter');
    commands = createCommands(notebook, session);
    editing = attachEditing(notebook, session, notebook.rendermime, commands, {
      canEdit: () => editable,
      ensureKernel,
    });
    notebook.activeCell!.editor!.setCursorPosition({ line: 1, column: 5 });
    // The completer is wired to the active cell asynchronously.
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    await update.mock.results[0]!.value;
    invoke = vi.spyOn(CompletionProviderManager.prototype, 'invoke');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const tab = () => commands.execute('completer:invoke');
  const shiftTab = () => commands.execute('tooltip:launch');
  const tooltip = () => document.querySelector('.jp-Tooltip');

  it('starts the kernel, waits for it to answer, then completes from it', async () => {
    let answer!: () => void;
    next = booting(new Promise<void>(r => (answer = r)));
    const pressed = tab();
    expect(ensureKernel).toHaveBeenCalledTimes(1);
    finish();
    await new Promise(r => setTimeout(r, 0));
    expect(invoke).not.toHaveBeenCalled();
    answer();
    await pressed;
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(next.requestComplete).toHaveBeenCalled());
  });

  it('starts the kernel for the tooltip too', async () => {
    const pressed = shiftTab();
    finish();
    await pressed;
    expect(next.requestInspect).toHaveBeenCalled();
    expect(tooltip()).not.toBeNull();
  });

  const changes: [string, () => void][] = [
    [
      'only the text',
      () => {
        notebook.activeCell!.model.sharedModel.setSource('moons = 5\nprint');
        notebook.activeCell!.editor!.setCursorPosition({ line: 1, column: 5 });
      },
    ],
    [
      'only the cursor’s line',
      () => notebook.activeCell!.editor!.setCursorPosition({ line: 0, column: 5 }),
    ],
    [
      'only the cursor’s column',
      () => notebook.activeCell!.editor!.setCursorPosition({ line: 1, column: 3 }),
    ],
    ['the cell', () => (notebook.activeCellIndex = 1)],
    ['the mode', () => (notebook.mode = 'edit')],
  ];
  it.each(changes)('does nothing if %s changed while the kernel started', async (_, change) => {
    for (const press of [tab, shiftTab]) {
      notebook.activeCellIndex = 0;
      notebook.mode = 'command';
      notebook.activeCell!.model.sharedModel.setSource('moons = 4\nprint');
      notebook.activeCell!.editor!.setCursorPosition({ line: 1, column: 5 });
      started = null;
      let release!: () => void;
      ensureKernel.mockImplementationOnce(
        () =>
          new Promise<boolean>(r => {
            release = () => {
              started = { kernel: next };
              r(true);
            };
          }),
      );
      const pressed = press();
      change();
      release();
      await pressed;
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(next.requestInspect).not.toHaveBeenCalled();
    expect(tooltip()).toBeNull();
  });

  it('does nothing if the editor lost the focus while the kernel started', async () => {
    notebook.activeCell!.editor!.focus();
    expect(notebook.activeCell!.editor!.hasFocus()).toBe(true);
    const mode = notebook.mode;
    const pressed = tab();
    (document.activeElement as HTMLElement).blur();
    // Only the focus, not the mode, differs.
    notebook.mode = mode;
    finish();
    await pressed;
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does nothing if the cell changed while the completer was updated', async () => {
    const pressed = tab();
    update.mockImplementationOnce(async () => {
      notebook.activeCellIndex = 1;
    });
    finish();
    await pressed;
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does nothing if the notebook closed while the kernel started', async () => {
    const pressed = tab();
    const updates = update.mock.calls.length;
    notebook.dispose();
    finish();
    await pressed;
    expect(update.mock.calls.length).toBe(updates);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps plain Tab, and no other key, from completing at a line’s start', () => {
    const selectors = () =>
      Object.fromEntries(binding('completer:invoke').map(b => [b.keys.join(), b.selector]));
    const enabled = `#${notebook.id}.jp-mod-editMode .jp-mod-completer-enabled`;
    const notAtStart = `${enabled}:not(.jp-mod-at-line-beginning)`;
    expect(selectors()).toEqual({ Tab: notAtStart });
    setKeys('completer:invoke', [['Ctrl Space']]);
    expect(selectors()).toEqual({ 'Ctrl Space': enabled });
    setKeys('completer:invoke', [['Ctrl Space'], ['Tab']]);
    expect(selectors()).toEqual({ 'Ctrl Space': enabled, Tab: notAtStart });
    resetKeys('completer:invoke');
    expect(selectors()).toEqual({ Tab: notAtStart });
  });

  it.each([
    ['is swapped', () => next.disposed.emit()],
    ['was already disposed', () => {}],
  ])('lets Tab work at once after a booting kernel %s', async (name, swap) => {
    next = booting(new Promise(() => {}));
    next.isDisposed = name === 'was already disposed';
    const pressed = tab();
    finish();
    await new Promise(r => setTimeout(r, 0));
    started = { kernel: booting() };
    swap();
    await pressed;
    invoke.mockClear();
    const again = tab();
    expect(invoke).toHaveBeenCalledTimes(1);
    await again;
    notebook.activeCellIndex = 1;
    const inMarkdown = tab();
    expect(invoke).toHaveBeenCalledTimes(2);
    await inMarkdown;
  });

  it.each([
    ['had died', () => (next.status = 'dead')],
    ['rejects its info', () => (next = booting(Promise.reject(new Error('no reply'))))],
    [
      'dies while booting',
      () =>
        setTimeout(() => {
          next.status = 'dead';
          next.statusChanged.emit('dead');
        }),
    ],
  ])('shows no tooltip when the kernel %s', async (_, die) => {
    next = booting(new Promise(() => {}));
    die();
    const pressed = shiftTab();
    finish();
    await pressed;
    expect(next.requestInspect).not.toHaveBeenCalled();
    expect(tooltip()).toBeNull();
  });

  it('starts nothing in a Markdown cell or a notebook that may not be edited', async () => {
    notebook.activeCellIndex = 1;
    await tab();
    await shiftTab();
    notebook.activeCellIndex = 0;
    editable = false;
    await tab();
    await shiftTab();
    expect(ensureKernel).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('still completes, with no tooltip, when no kernel could be started', async () => {
    const completed = tab();
    finish(false);
    await completed;
    expect(invoke).toHaveBeenCalledTimes(1);
    ensureKernel.mockResolvedValueOnce(false);
    await shiftTab();
    expect(tooltip()).toBeNull();
  });

  it.each([
    ['rejects its info', () => booting(Promise.reject(new Error('no reply'))), () => {}],
    [
      'dies while booting',
      () => booting(new Promise(() => {})),
      () => {
        next.status = 'dead';
        next.statusChanged.emit('dead');
      },
    ],
  ])('still completes when the kernel %s', async (_, make, die) => {
    next = make();
    const pressed = tab();
    finish();
    await new Promise(r => setTimeout(r, 0));
    die();
    await pressed;
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('opens one popup for several presses, also while the kernel boots', async () => {
    let answer!: () => void;
    next = booting(new Promise<void>(r => (answer = r)));
    const first = tab();
    const second = tab();
    finish();
    await new Promise(r => setTimeout(r, 0));
    // The kernel is there but hasn't answered: still not ready.
    const third = tab();
    await new Promise(r => setTimeout(r, 0));
    expect(invoke).not.toHaveBeenCalled();
    answer();
    await Promise.all([first, second, third]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('asks a running kernel at once', async () => {
    started = { kernel: next };
    const pressed = tab();
    expect(invoke).toHaveBeenCalledTimes(1);
    await pressed;
    await shiftTab();
    expect(ensureKernel).not.toHaveBeenCalled();
    expect(tooltip()).not.toBeNull();
  });
});

describe('recheckToolbarOverlap', () => {
  it('re-checks the toolbar when the active Markdown cell changes size', async () => {
    const { recheckToolbarOverlap } = jupyterlab;
    const observed = new Set<Element>();
    let resized: (entries: { contentRect: { width: number; height: number } }[]) => void = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: typeof resized) {
          resized = callback;
        }
        observe(node: Element) {
          observed.add(node);
        }
        unobserve(node: Element) {
          observed.delete(node);
        }
        disconnect() {
          observed.clear();
        }
      },
    );
    const sized = [{ contentRect: { width: 600, height: 40 } }];
    const recheck = recheckToolbarOverlap(notebook);
    // A code cell is active: nothing to watch.
    expect(observed.size).toBe(0);

    notebook.activeCellIndex = 1;
    const markdown = notebook.activeCell!;
    expect([...observed]).toEqual([markdown.inputArea!.node]);
    const changed = vi.fn();
    markdown.displayChanged.connect(changed);
    resized(sized);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));

    // Parked (hidden): no size, no check.
    resized([{ contentRect: { width: 0, height: 0 } }]);
    await new Promise(r => setTimeout(r, 20));
    expect(changed).toHaveBeenCalledTimes(1);

    notebook.activeCellIndex = 0;
    expect(observed.size).toBe(0);
    resized(sized);
    await new Promise(r => setTimeout(r, 20));
    expect(changed).toHaveBeenCalledTimes(1);

    notebook.activeCellIndex = 1;
    recheck.dispose();
    expect(observed.size).toBe(0);
  });
});

describe('createCommands', () => {
  it('asks before each run, for the selected cells or all, and reports a failure', async () => {
    const session = { session: { kernel } } as unknown as ISessionContext;
    const beforeRun = vi.fn(async () => {
      throw new Error('Kernel failed to start');
    });
    const onError = vi.fn();
    const run = createCommands(notebook, session, beforeRun, onError);

    await run.execute('run-and-advance');
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(beforeRun).toHaveBeenLastCalledWith(false);
    expect(onError).toHaveBeenCalledWith(new Error('Kernel failed to start'));

    await run.execute('run-all');
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(beforeRun).toHaveBeenLastCalledWith(true);
  });

  it('changes and runs nothing while it may not edit, whatever keys are bound', async () => {
    const session = { session: { kernel } } as unknown as ISessionContext;
    const beforeRun = vi.fn(async () => true);
    let allowed = true;
    const guarded = createCommands(notebook, session, beforeRun, undefined, () => allowed);
    const snapshot = () =>
      JSON.stringify([notebook.model!.toJSON(), notebook.widgets.map(c => c.inputHidden)]);
    const select = (i: number) => {
      notebook.activeCellIndex = i;
      notebook.deselectAll();
    };

    // Each command, from a state in which it would change something.
    const prepare: Record<string, () => Promise<void> | void> = {
      'insert-above': () => {},
      'insert-below': () => {},
      delete: () => {},
      cut: () => {},
      'to-markdown': () => select(0),
      'to-raw': () => select(0),
      'to-code': () => select(1),
      'move-up': () => select(1),
      'move-down': () => select(0),
      'collapse-code': () => select(0),
      'collapse-all-code': () => {},
      'expand-code': () => {
        select(0);
        notebook.widgets[0]!.inputHidden = true;
      },
      'expand-all-code': () => {
        notebook.widgets[0]!.inputHidden = true;
      },
      paste: async () => {
        select(0);
        await guarded.execute('copy');
      },
      undo: () => guarded.execute('insert-below'),
      redo: async () => {
        await guarded.execute('insert-below');
        await guarded.execute('undo');
        expect(notebook.widgets.length).toBe(2);
      },
    };
    notebook.model!.sharedModel.clearUndoHistory();
    for (const [id, setUp] of Object.entries(prepare)) {
      allowed = true;
      select(0);
      await setUp();
      const before = snapshot();
      allowed = false;
      await guarded.execute(id);
      expect(snapshot(), id).toBe(before);
      // The same command, allowed, does change it (the state is a real one).
      allowed = true;
      await guarded.execute(id);
      expect(snapshot(), `${id} when allowed`).not.toBe(before);
      // Back to the start for the next.
      notebook.model!.fromJSON(CONTENT);
      await new Promise(r => setTimeout(r, 0));
      for (const c of notebook.widgets) c.inputHidden = false;
      notebook.model!.sharedModel.clearUndoHistory();
    }

    allowed = false;
    for (const id of ['run-cell', 'run-and-advance', 'run-and-insert', 'run-all']) {
      await guarded.execute(id);
    }
    expect(beforeRun).not.toHaveBeenCalled();
    notebook.mode = 'command';
    await guarded.execute('edit-mode');
    expect(notebook.mode).toBe('command');
    // Reading still works.
    select(0);
    await guarded.execute('select-below');
    expect(notebook.activeCellIndex).toBe(1);
  });

  it('opens the shortcuts overlay on H and ? in command mode, and types them in a cell (#1170)', async () => {
    const session = { session: { kernel } } as unknown as ISessionContext;
    const run = createCommands(notebook, session);
    const onKey = (e: KeyboardEvent) => run.processKeydownEvent(e);
    document.addEventListener('keydown', onKey, true);
    const shown = vi.fn();
    window.addEventListener('ganymede:show-shortcuts', shown);
    // Lumino names "?" as Shift and the / key, and H by its key code.
    const keys = {
      '?': { key: '?', code: 'Slash', keyCode: 191, shiftKey: true },
      H: { key: 'h', code: 'KeyH', keyCode: 72 },
    };
    const send = (target: Element, which: keyof typeof keys) => {
      const event = new KeyboardEvent('keydown', {
        ...keys[which],
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event;
    };
    try {
      notebook.mode = 'command';
      notebook.activeCellIndex = 0;
      // The binding applies to the focused element of a notebook in command mode.
      const focused = document.createElement('div');
      focused.tabIndex = 0;
      notebook.node.append(focused);
      focused.focus();
      expect(document.activeElement).toBe(focused);
      for (const which of ['H', '?'] as const) {
        shown.mockClear();
        expect(send(focused, which).defaultPrevented, which).toBe(true);
        expect(shown, which).toHaveBeenCalledOnce();
      }

      // In edit mode the key belongs to the cell.
      // jsdom has no focus change to flip the notebook's classes, so do it as it does.
      notebook.node.classList.replace('jp-mod-commandMode', 'jp-mod-editMode');
      const content = notebook.activeCell!.editor!.host.querySelector('.cm-content') as HTMLElement;
      content.focus();
      shown.mockClear();
      expect(send(content, '?').defaultPrevented).toBe(false);
      expect(shown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('ganymede:show-shortcuts', shown);
      document.removeEventListener('keydown', onKey, true);
    }
  });

  it('leaves Shift+Cmd+Enter unhandled so the Mac menu bar handles Fill Window (#885)', async () => {
    const { CommandRegistry } = await import('@lumino/commands');
    const { Platform } = await import('@lumino/domutils');
    const wasMac = Platform.IS_MAC;
    Reflect.set(Platform, 'IS_MAC', true);

    const session = { session: { kernel } } as unknown as ISessionContext;
    const beforeRun = vi.fn(async () => true);
    const run = createCommands(notebook, session, beforeRun);
    const onKey = (e: KeyboardEvent) => run.processKeydownEvent(e);
    document.addEventListener('keydown', onKey, true);

    try {
      const macNormalizedBindings = run.keyBindings.flatMap(b =>
        b.keys.map(k => k.replace(/\bAccel\b/g, 'Cmd')),
      );
      expect(macNormalizedBindings).not.toContain('Shift Cmd Enter');

      const dispatchCmdShiftEnter = (target: Element) => {
        const event = new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          shiftKey: true,
          metaKey: true,
          bubbles: true,
          cancelable: true,
        });
        expect(CommandRegistry.keystrokeForKeydownEvent(event)).toBe('Shift Cmd Enter');
        target.dispatchEvent(event);
        return event;
      };

      // Command mode (notebook focused).
      notebook.mode = 'command';
      const commandEvent = dispatchCmdShiftEnter(notebook.node);
      expect(commandEvent.defaultPrevented).toBe(false);

      // Edit mode (CodeMirror editor content focused).
      notebook.activeCellIndex = 0;
      notebook.mode = 'edit';
      const editor = notebook.activeCell!.editor!;
      const beforeText = editor.model.sharedModel.getSource();
      const cmContent = editor.host.querySelector('.cm-content');
      expect(cmContent).not.toBeNull();
      const editEvent = dispatchCmdShiftEnter(cmContent!);
      expect(editEvent.defaultPrevented).toBe(false);
      expect(editor.model.sharedModel.getSource()).toBe(beforeText);

      await new Promise(r => setTimeout(r, 0));
      expect(beforeRun).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', onKey, true);
      Reflect.set(Platform, 'IS_MAC', wasMac);
    }
  });
});

describe('UrlResolver (#704)', () => {
  // Only `driveName` is read, by `isLocal`.
  const contents = { driveName: () => '' } as unknown as Contents.IManager;
  const { UrlResolver } = jupyterlab;
  const resolve = (path: string, url: string) =>
    new UrlResolver({ path, contents }).resolveUrl(url);

  const LOCAL: [string, string, string][] = [
    ['a/b/nb.ipynb', 'x', 'a/b/x'],
    ['a/b/nb.ipynb', './img/x.png', 'a/b/img/x.png'],
    ['a/b/nb.ipynb', '../x', 'a/x'],
    ['a/b/nb.ipynb', '../../../x', 'x'],
    ['nb.ipynb', 'x', 'x'],
    ['my dir/nb.ipynb', 'x', 'my%20dir/x'],
    ['a/b/nb.ipynb', 'dir/', 'a/b/dir'],
    ['a/b/nb.ipynb', './', 'a/b'],
    ['nb.ipynb', './', ''],
  ];
  const OTHER = ['https://example.com/x.png', 'data:image/png;base64,AAAA', '/abs/x'];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves relative URLs without reading process.cwd()', async () => {
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('no cwd in the browser');
    });
    for (const [path, url, want] of LOCAL) expect(await resolve(path, url)).toBe(want);
  });

  it('leaves URLs that are not local unchanged', async () => {
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('no cwd in the browser');
    });
    for (const url of OTHER) expect(await resolve('a/b/nb.ipynb', url)).toBe(url);
  });

  it("matches JupyterLab's resolver when the working directory is '/'", async () => {
    vi.spyOn(process, 'cwd').mockReturnValue('/');
    const { RenderMimeRegistry } = await import('@jupyterlab/rendermime');
    for (const [path, url] of [...LOCAL, ...OTHER.map(u => ['a/b/nb.ipynb', u] as const)]) {
      const upstream = new RenderMimeRegistry.UrlResolver({ path, contents });
      expect(await resolve(path, url)).toBe(await upstream.resolveUrl(url));
    }
  });
});

describe('Tab while the kernel loads TypeScript', () => {
  let loaded: (ready: boolean) => void;
  let languageLoaded: ReturnType<typeof vi.fn<(wanted: () => boolean) => Promise<boolean>>>;
  let update: MockInstance;

  const reply = (...matches: string[]) => ({
    content: { status: 'ok', matches, cursor_start: 2, cursor_end: 2, metadata: {} },
  });
  const names = () => reply('alpha', 'beta');
  const tick = () => new Promise(r => setTimeout(r, 20));

  /** Attach with `languageLoaded`, the cursor after `x.`, once the completer is wired. */
  async function attach(source = 'x.', options = true, canEdit?: () => boolean) {
    editing.dispose();
    languageLoaded = vi.fn(() => new Promise<boolean>(resolve => (loaded = resolve)));
    const session = {
      session: { kernel },
      sessionChanged: new Signal({}),
      kernelChanged: new Signal({}),
    } as unknown as ISessionContext;
    update = vi.spyOn(CompletionProviderManager.prototype, 'updateCompleter');
    notebook.activeCell!.model.sharedModel.setSource(source);
    commands = createCommands(notebook, session);
    editing = attachEditing(
      notebook,
      session,
      notebook.rendermime,
      commands,
      options ? { languageLoaded, canEdit } : {},
    );
    const lines = source.split('\n');
    notebook.activeCell!.editor!.setCursorPosition({
      line: lines.length - 1,
      column: lines.at(-1)!.length,
    });
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    await update.mock.results[0]!.value;
  }

  beforeEach(() => {
    kernel.requestComplete.mockReset().mockImplementation(async () => names());
    // The first request starts the worker, and gets nothing.
    kernel.requestComplete.mockImplementationOnce(async () => reply());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const tab = () => commands.execute('completer:invoke');
  const asked = () => kernel.requestComplete.mock.calls.length;
  const listed = () =>
    [...document.querySelectorAll('.jp-Completer:not(.lm-mod-hidden) .jp-Completer-item')].map(
      item => item.querySelector('.jp-Completer-match')?.textContent,
    );
  const waiting = () => vi.waitFor(() => expect(languageLoaded).toHaveBeenCalled());

  it('asks once more when it has loaded, and lists the names', async () => {
    await attach();
    await tab();
    await waiting();
    expect(listed()).toEqual([]);
    loaded(true);
    await vi.waitFor(() => expect(listed()).toContain('alpha'));
    expect(asked()).toBe(2);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['fails', () => Promise.reject(new Error('Canceled'))],
    ['is an error', async () => ({ content: { status: 'error' } })],
  ])('asks once more when the first request %s', async (_, first) => {
    kernel.requestComplete.mockReset().mockImplementation(async () => names());
    kernel.requestComplete.mockImplementationOnce(first as () => Promise<ReturnType<typeof reply>>);
    await attach();
    await tab();
    await waiting();
    loaded(true);
    await vi.waitFor(() => expect(listed()).toContain('alpha'));
    expect(asked()).toBe(2);
  });

  it('asks once when the kernel had names', async () => {
    kernel.requestComplete.mockReset().mockImplementation(async () => names());
    await attach();
    await tab();
    await vi.waitFor(() => expect(listed()).toContain('alpha'));
    expect(languageLoaded).not.toHaveBeenCalled();
    expect(asked()).toBe(1);
  });

  it('does not bring back a list that was shown and dismissed', async () => {
    // The notebook's own words list while the kernel has nothing.
    vi.spyOn(ContextCompleterProvider.prototype, 'fetch').mockResolvedValue({
      start: 2,
      end: 2,
      items: [{ label: 'gamma' }, { label: 'gum' }],
    });
    await attach();
    await tab();
    await waiting();
    await vi.waitFor(() => expect(listed().length).toBeGreaterThan(0));
    const wanted = languageLoaded.mock.calls[0]![0];
    expect(wanted()).toBe(false);
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }),
    );
    await vi.waitFor(() => expect(listed()).toEqual([]));
    loaded(true);
    await tick();
    expect(asked()).toBe(1);
  });

  it.each<[string, () => unknown]>([
    ['an edit', () => notebook.activeCell!.model.sharedModel.setSource('y.')],
    ['a cursor move', () => notebook.activeCell!.editor!.setCursorPosition({ line: 0, column: 1 })],
    ['another cell', () => (notebook.activeCellIndex = 1)],
    ['another mode', () => (notebook.mode = 'edit')],
    ['Shift+Tab', () => commands.execute('tooltip:launch')],
  ])('is over after %s', async (_, change) => {
    await attach();
    await tab();
    await waiting();
    await change();
    expect(languageLoaded.mock.calls[0]![0]()).toBe(false);
    loaded(true);
    await tick();
    expect(asked()).toBe(1);
  });

  it('is over for the first Tab after a second', async () => {
    kernel.requestComplete.mockReset().mockImplementation(async () => reply());
    await attach();
    await tab();
    await waiting();
    const first = loaded;
    await tab();
    await vi.waitFor(() => expect(languageLoaded).toHaveBeenCalledTimes(2));
    first(true);
    await tick();
    expect(asked()).toBe(2);
    loaded(true);
    await vi.waitFor(() => expect(asked()).toBe(3));
  });

  it('is over after a second Tab once the notebook can’t be edited', async () => {
    let first!: () => void;
    kernel.requestComplete.mockReset().mockImplementation(async () => names());
    kernel.requestComplete.mockImplementationOnce(
      () => new Promise(resolve => (first = () => resolve(reply()))),
    );
    let editable = true;
    await attach('x.', true, () => editable);
    await tab();
    await vi.waitFor(() => expect(asked()).toBe(1));
    editable = false;
    await tab();
    first();
    await tick();
    expect(languageLoaded).not.toHaveBeenCalled();
  });

  it('asks no more when there is no language service', async () => {
    await attach();
    await tab();
    await waiting();
    loaded(false);
    await tick();
    expect(asked()).toBe(1);
  });

  it('asks no third time when the second reply is empty too', async () => {
    kernel.requestComplete.mockReset().mockImplementation(async () => reply());
    await attach();
    await tab();
    await waiting();
    loaded(true);
    await vi.waitFor(() => expect(asked()).toBe(2));
    await tick();
    expect(languageLoaded).toHaveBeenCalledTimes(1);
  });

  it('asks again for names that came after the completer stopped waiting', async () => {
    kernel.requestComplete.mockReset().mockImplementation(async () => names());
    kernel.requestComplete.mockImplementationOnce(
      () => new Promise(resolve => setTimeout(() => resolve(names()), 1100)),
    );
    await attach();
    await tab();
    await vi.waitFor(() => expect(languageLoaded).toHaveBeenCalled(), { timeout: 3000 });
    expect(listed()).toEqual([]);
    loaded(true);
    await vi.waitFor(() => expect(listed()).toContain('alpha'));
  });

  it('asks once without `languageLoaded`', async () => {
    await attach('x.', false);
    await tab();
    await tick();
    expect(asked()).toBe(1);
  });
});
