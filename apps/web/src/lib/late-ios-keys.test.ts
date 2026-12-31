// The extension against the real `@codemirror/view` as iOS, its own 50 ms
// timer and synthetic `keydown` included (#1567).
import '../test/notebook-env';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Extension } from '@codemirror/state';
import type { EditorView as View } from '@codemirror/view';

// CodeMirror measures text; jsdom has no layout.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
Element.prototype.scrollTo ??= () => {};
globalThis.requestIdleCallback ??= ((cb: () => void) =>
  setTimeout(cb, 0)) as unknown as typeof requestIdleCallback;

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15';
const APPLE = 'Apple Computer, Inc.';

/** On the object itself, so no restoring of mocks between tests undoes it. */
function browser(userAgent = IPHONE, vendor = APPLE, maxTouchPoints = 0) {
  Object.defineProperties(navigator, {
    userAgent: { configurable: true, value: userAgent },
    vendor: { configurable: true, value: vendor },
    maxTouchPoints: { configurable: true, value: maxTouchPoints },
  });
}

// CodeMirror reads the browser as it is imported.
let cm: typeof import('@codemirror/view');
let state: typeof import('@codemirror/state');
let commands: typeof import('@codemirror/commands');
let autocomplete: typeof import('@codemirror/autocomplete');
let ours: typeof import('./late-ios-keys');

beforeAll(async () => {
  browser();
  vi.resetModules();
  cm = await import('@codemirror/view');
  state = await import('@codemirror/state');
  commands = await import('@codemirror/commands');
  autocomplete = await import('@codemirror/autocomplete');
  ours = await import('./late-ios-keys');
});
afterAll(() => {
  for (const key of ['userAgent', 'vendor', 'maxTouchPoints']) {
    Reflect.deleteProperty(navigator, key);
  }
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach(f => f());
  document.body.innerHTML = '';
  vi.useRealTimers();
  browser();
});

/** Constructed events count as the person's. */
const guard = () => ours.lateIOSKeys({ trusted: () => true });

interface Setup {
  extension?: Extension;
  more?: Extension[];
  keys?: boolean;
  at?: number;
}

/**
 * An editor with the cursor at the end of `before` (or `at`), and a line `z`
 * below: CodeMirror reads no line break from an empty last line added by hand.
 */
function editor(before: string, { extension, more = [], keys = true, at }: Setup = {}): View {
  vi.useFakeTimers();
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new cm.EditorView({
    parent,
    doc: `${before}\nz`,
    selection: { anchor: at ?? before.length },
    extensions: [extension ?? guard(), ...more, keys ? cm.keymap.of(commands.defaultKeymap) : []],
  });
  cleanups.push(() => view.destroy());
  view.focus();
  return view;
}

const CODES = { Enter: 13, Backspace: 8, Delete: 46, h: 72 };
function keydown(view: View, key: keyof typeof CODES, mods: KeyboardEventInit = {}) {
  view.contentDOM.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      keyCode: CODES[key],
      bubbles: true,
      cancelable: true,
      ...mods,
    }),
  );
}

/** Has CodeMirror read what changed in the page. */
function flush(view: View) {
  (view as unknown as { observer: { forceFlush(): void } }).observer.forceFlush();
}

/**
 * WebKit's change for a key: the `beforeinput`, then, unless stopped, the DOM's.
 * With `unread`, CodeMirror is left to read it when it does by itself.
 */
function change(view: View, inputType: string, { unread = false } = {}): boolean {
  const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  if (!event.defaultPrevented) {
    webkit(view, inputType);
    if (!unread) flush(view);
  }
  return event.defaultPrevented;
}

/** What WebKit does to the page for a change at the cursor. */
function webkit(view: View, inputType: string) {
  if (inputType === 'insertReplacementText') return;
  const selection = document.getSelection()!;
  const focus = selection.focusNode!;
  const line = [...view.contentDOM.children].find(l => l.contains(focus))!;
  if (inputType === 'insertParagraph' || inputType === 'insertLineBreak') {
    const next = document.createElement('div');
    next.className = 'cm-line';
    next.append(document.createElement('br'));
    line.after(next);
    selection.collapse(next, 0);
    return;
  }
  const node = line.firstChild!;
  const length = node.textContent!.length;
  const offset = focus === node ? selection.focusOffset : selection.focusOffset && length;
  if (inputType.endsWith('Forward')) {
    (node as Text).deleteData(offset, 1);
    selection.collapse(node, offset);
  } else if (offset > 0) {
    (node as Text).deleteData(offset - 1, 1);
    selection.collapse(node, offset - 1);
  } else if (line.previousElementSibling) {
    // At a line's start: it joins the one above.
    const above = line.previousElementSibling;
    const end = above.textContent!.length;
    const text = document.createTextNode(above.textContent! + line.textContent!);
    above.replaceChildren(text);
    line.remove();
    selection.collapse(text, end);
  }
}

/** WebKit types an `h` at the cursor. */
function letter(view: View) {
  const { focusNode, focusOffset } = document.getSelection()!;
  if (focusNode instanceof Text) focusNode.insertData(focusOffset, 'h');
  else focusNode!.insertBefore(document.createTextNode('h'), focusNode!.firstChild);
  flush(view);
}

const text = (view: View) => view.state.doc.toString();
const late = () => vi.advanceTimersByTimeAsync(60);
const frame = () => vi.advanceTimersByTimeAsync(20);

/** The same presses with the extension and without: what each editor holds. */
async function compare(before: string, run: (view: View) => Promise<void>, setup: Setup = {}) {
  const results: string[] = [];
  for (const extension of [guard(), [] as Extension]) {
    const view = editor(before, { ...setup, extension });
    await run(view);
    await vi.advanceTimersByTimeAsync(100);
    results.push(text(view));
  }
  return { with: results[0]!, without: results[1]! };
}

describe('one Return, late', () => {
  it('adds two lines without the extension, the premise', async () => {
    const view = editor('ab', { extension: [] });
    keydown(view, 'Enter');
    await late();
    expect(text(view)).toBe('ab\n\nz');
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it.each(['insertParagraph', 'insertLineBreak'])('adds one line for %s', async inputType => {
    const view = editor('ab');
    keydown(view, 'Enter');
    await late();
    expect(change(view, inputType)).toBe(true);
    expect(text(view)).toBe('ab\n\nz');
  });

  it.each(['deleteContentBackward', 'deleteWordBackward', 'deleteSoftLineBackward'])(
    'deletes once for Backspace and %s',
    async inputType => {
      const view = editor('abc');
      keydown(view, 'Backspace');
      await late();
      expect(change(view, inputType)).toBe(true);
      expect(text(view)).toBe('ab\nz');
    },
  );

  it.each(['deleteContentForward', 'deleteWordForward'])(
    'deletes once for Delete and %s',
    async inputType => {
      const view = editor('abc', { at: 0 });
      keydown(view, 'Delete');
      await late();
      expect(change(view, inputType)).toBe(true);
      expect(text(view)).toBe('bc\nz');
    },
  );

  it('is not undone by a letter typed before the timer', async () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    keydown(view, 'h');
    await late();
    expect(change(view, 'insertParagraph')).toBe(true);
  });

  it('is not undone by a ⌃ letter before it, which is not covered', async () => {
    const view = editor('ab');
    keydown(view, 'h', { ctrlKey: true });
    expect(change(view, 'deleteContentBackward')).toBe(false);
    expect(text(view)).toBe('a\nz');
    keydown(view, 'Enter');
    await late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('a\n\nz');
  });

  it.each([
    ['a letter', 'h', {}],
    ['⌃Return', 'Enter', { ctrlKey: true }],
    ['⌥Backspace', 'Backspace', { altKey: true }],
    ['⌘Backspace', 'Backspace', { metaKey: true }],
  ] as const)(
    'is not undone by %s after it, which CodeMirror does not hold',
    async (_, key, mods) => {
      const view = editor('ab');
      keydown(view, 'Enter');
      await late();
      keydown(view, key, mods);
      expect(change(view, 'insertParagraph')).toBe(true);
    },
  );

  it('lets through the change of a late ⌃H', async () => {
    const view = editor('abc');
    const failed = vi.fn();
    window.addEventListener('error', failed);
    cleanups.push(() => window.removeEventListener('error', failed));
    keydown(view, 'h', { ctrlKey: true });
    await late();
    expect(change(view, 'deleteContentBackward')).toBe(false);
    expect(failed).not.toHaveBeenCalled();
  });

  it('is not undone by a change before it that altered nothing', async () => {
    const enter = cm.keymap.of([{ key: 'Enter', run: commands.insertNewline }]);
    const view = editor('ab', { keys: false, more: [enter], at: 0 });
    keydown(view, 'Backspace');
    await late();
    expect(change(view, 'deleteContentBackward')).toBe(false);
    await frame();
    keydown(view, 'Enter');
    await late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('\nab\nz');
  });

  it('is not taken for an autocorrection', async () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    await late();
    expect(change(view, 'insertReplacementText')).toBe(false);
    expect(change(view, 'insertParagraph')).toBe(true);
  });
});

describe('a change in time', () => {
  it('is let through, and CodeMirror reads it as the key', async () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    expect(change(view, 'insertParagraph')).toBe(false);
    await late();
    expect(text(view)).toBe('ab\n\nz');
    // Nothing is owed for it: a change with no key passes.
    expect(change(view, 'insertParagraph')).toBe(false);
  });

  it('leaves the next, late Backspace deleting once', async () => {
    const view = editor('abcd');
    keydown(view, 'Backspace');
    expect(change(view, 'deleteContentBackward')).toBe(false);
    keydown(view, 'Backspace');
    await late();
    expect(change(view, 'deleteContentBackward')).toBe(true);
    expect(text(view)).toBe('ab\nz');
  });

  it('with no key, as dictation, leaves the next, late Return single', async () => {
    const view = editor('ab');
    expect(change(view, 'insertParagraph')).toBe(false);
    keydown(view, 'Enter');
    await late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('ab\n\n\nz');
  });
});

describe('a Backspace at the start, its change in time', () => {
  // iOS sends some deletions with no `keydown` to tell them by.
  it.each([
    ['', false, 'abc\nz'],
    [' and one more Backspace', true, 'ab\nz'],
  ])('leaves the next deletion with no key%s', async (_, more, expected) => {
    const result = await compare(
      'abcd',
      async view => {
        keydown(view, 'Backspace');
        change(view, 'deleteContentBackward');
        await late();
        view.dispatch({ selection: { anchor: 4 } });
        if (more) {
          keydown(view, 'Backspace');
          change(view, 'deleteContentBackward');
          await vi.advanceTimersByTimeAsync(1900);
        }
        change(view, 'deleteContentBackward');
      },
      { at: 0 },
    );
    expect(result).toEqual({ with: expected, without: expected });
  });
});

describe('a second press before CodeMirror has read the first change', () => {
  it.each([
    ['Return', 'ab', undefined, 'Enter', 'insertParagraph', 'ab\n\n\nz'],
    ['Delete', 'abc', 0, 'Delete', 'deleteContentForward', 'c\nz'],
  ] as const)('%s twice does both', async (_, before, at, key, inputType, expected) => {
    const result = await compare(
      before,
      async view => {
        keydown(view, key);
        change(view, inputType, { unread: true });
        keydown(view, key);
        await frame();
        change(view, inputType);
      },
      { at },
    );
    expect(result).toEqual({ with: expected, without: expected });
  });

  // As a press can fall between a frame and the timer it set.
  it('does both when the frame of an earlier change ends in between', async () => {
    const result = await compare('ab', async view => {
      change(view, 'insertParagraph');
      requestAnimationFrame(() => {
        keydown(view, 'Enter');
        change(view, 'insertParagraph', { unread: true });
        keydown(view, 'Enter');
      });
      vi.advanceTimersByTime(16);
      await frame();
      change(view, 'insertParagraph');
    });
    expect(result).toEqual({ with: 'ab\n\n\n\nz', without: 'ab\n\n\n\nz' });
  });

  it('does both after a key no handler took', async () => {
    const enter = cm.keymap.of([{ key: 'Enter', run: commands.insertNewline }]);
    const view = editor('ab', { keys: false, more: [enter] });
    keydown(view, 'Backspace');
    await late();
    expect(change(view, 'deleteContentBackward', { unread: true })).toBe(false);
    keydown(view, 'Enter');
    await frame();
    expect(change(view, 'insertParagraph')).toBe(false);
  });

  it('does both when the extension was added to a live editor', async () => {
    const later = new state.Compartment();
    const view = editor('ab', { extension: later.of([]) });
    view.dispatch({ effects: later.reconfigure(guard()) });
    keydown(view, 'Enter');
    change(view, 'insertParagraph', { unread: true });
    keydown(view, 'Enter');
    await frame();
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(text(view)).toBe('ab\n\n\nz');
  });
});

describe('two late Returns', () => {
  it('one after the other are both stopped', async () => {
    const view = editor('ab');
    for (let i = 0; i < 2; i++) {
      keydown(view, 'Enter');
      await late();
      expect(change(view, 'insertParagraph')).toBe(true);
    }
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it('within 50 ms add two lines: CodeMirror runs one', async () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    keydown(view, 'Enter');
    await late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it('60 ms apart add two lines: CodeMirror runs both', async () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    await late();
    keydown(view, 'Enter');
    await late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('ab\n\n\nz');
  });
});

describe('a late change while CodeMirror holds the next press', () => {
  it.each([
    ['the same key', 'Enter', 'insertParagraph', 'abc\n\n\nz'],
    ['another key', 'Backspace', 'deleteContentBackward', 'abc\nz'],
  ] as const)('runs each once: %s', async (_, key, inputType, expected) => {
    const view = editor('abc');
    keydown(view, 'Enter');
    await late();
    keydown(view, key);
    await frame();
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(text(view)).toBe(expected);
    expect(change(view, inputType)).toBe(true);
    await late();
    expect(text(view)).toBe(expected);
  });
});

describe('two different keys within 50 ms, both late: no worse than without', () => {
  it.each([
    ['Backspace', 'deleteContentBackward', 'Enter', 'insertParagraph'],
    ['Enter', 'insertParagraph', 'Backspace', 'deleteContentBackward'],
  ] as const)('%s first', async (first, firstType, second, secondType) => {
    const result = await compare('abc', async view => {
      keydown(view, first);
      keydown(view, second);
      await late();
      expect(change(view, firstType)).toBe(false);
      expect(change(view, secondType)).toBe(false);
    });
    expect(result.with).toBe(result.without);
  });

  it('owes nothing for a change that was out of order', async () => {
    const view = editor('abcd');
    keydown(view, 'Enter');
    await late();
    // Return's change never comes.
    keydown(view, 'Backspace');
    expect(change(view, 'deleteContentBackward')).toBe(false);
    await late();
    expect(change(view, 'deleteContentBackward')).toBe(false);
  });

  it('forgets every run once a change is out of order', async () => {
    const view = editor('abc');
    keydown(view, 'Backspace');
    await late();
    keydown(view, 'Enter');
    await late();
    // Backspace's change never comes.
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(change(view, 'insertParagraph')).toBe(false);
  });
});

describe('a run whose change never comes', () => {
  it.each([
    ['late', 60, true],
    ['in time', 0, false],
  ])('leaves the next press, its change %s, one line', async (_, wait, stopped) => {
    const view = editor('ab');
    keydown(view, 'Enter');
    await late();
    keydown(view, 'Enter');
    await vi.advanceTimersByTimeAsync(wait);
    expect(change(view, 'insertParagraph')).toBe(stopped);
    await late();
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it.each([
    ['Return', 'Enter', 'insertParagraph', {}, 'ab\n\nh\nz'],
    ['Backspace', 'Backspace', 'deleteContentBackward', {}, 'abh\nz'],
    ['⌃H', 'h', 'deleteContentBackward', { ctrlKey: true }, 'abh\nz'],
  ] as const)(
    'keeps a letter typed right after a %s',
    async (_, key, inputType, mods, expected) => {
      const result = await compare('ab', async view => {
        keydown(view, 'Enter');
        await late();
        keydown(view, key, mods);
        change(view, inputType);
        await frame();
        letter(view);
      });
      expect(result).toEqual({ with: expected, without: expected });
    },
  );

  // Counted from the run, 50 ms after the press.
  it.each([
    [2000, true],
    [2001, false],
  ])('is looked for %i ms after it: %s', async (after, stopped) => {
    const view = editor('ab');
    keydown(view, 'Enter');
    vi.advanceTimersByTime(50 + after);
    expect(change(view, 'insertParagraph')).toBe(stopped);
  });
});

describe('Return accepting a completion', () => {
  async function completing(view: View) {
    autocomplete.startCompletion(view);
    await vi.advanceTimersByTimeAsync(500);
    expect(autocomplete.completionStatus(view.state)).toBe('active');
  }
  const completion = () =>
    autocomplete.autocompletion({
      interactionDelay: 0,
      override: [() => ({ from: 0, options: [{ label: 'abacus' }] })],
    });

  it('adds no line when late', async () => {
    const view = editor('ab', { more: [completion()] });
    await completing(view);
    keydown(view, 'Enter');
    await late();
    expect(text(view)).toBe('abacus\nz');
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('abacus\nz');
  });

  it('adds no line in time', async () => {
    const view = editor('ab', { more: [completion()] });
    await completing(view);
    keydown(view, 'Enter');
    expect(change(view, 'insertParagraph')).toBe(false);
    await late();
    expect(text(view)).toBe('abacus\nz');
  });
});

/**
 * Has jsdom mark constructed events as the person's, which no API can: for the
 * extension as the app makes it.
 */
function trustEvents() {
  const { implForWrapper } = createRequire(import.meta.url)('jsdom/lib/generated/idl/utils.js') as {
    implForWrapper(wrapper: Event): { isTrusted: boolean };
  };
  const trust = (event: Event & { synthetic?: boolean }) => {
    if (!event.synthetic) implForWrapper(event).isTrusted = true;
  };
  window.addEventListener('keydown', trust, true);
  cleanups.push(() => window.removeEventListener('keydown', trust, true));
}

/** Whether a late Return's change is stopped. */
async function stops(view: View) {
  keydown(view, 'Enter');
  await late();
  return change(view, 'insertParagraph');
}

describe('as the app makes it', () => {
  it.each([
    ['an iPhone', IPHONE, APPLE, 0, true],
    ['an iPad asking for desktop pages', MAC, APPLE, 5, true],
    ['a Mac', MAC, APPLE, 0, false],
    ['a Mac with a two-point touch screen', MAC, APPLE, 2, false],
    ['another vendor’s phone', IPHONE, 'Google Inc.', 5, false],
  ])('stops the late change on %s: %s', async (_, userAgent, vendor, touches, stopped) => {
    trustEvents();
    browser(userAgent, vendor, touches);
    expect(await stops(editor('ab', { extension: ours.lateIOSKeys() }))).toBe(stopped);
  });

  it("lets through the change after a constructed keydown, as the keyboard bar's", async () => {
    expect(await stops(editor('ab', { extension: ours.lateIOSKeys() }))).toBe(false);
  });

  it('lets through the change for a key no handler took', async () => {
    const view = editor('ab', { keys: false });
    keydown(view, 'Backspace');
    await late();
    expect(change(view, 'deleteContentBackward')).toBe(false);
    expect(text(view)).toBe('a\nz');
  });

  it('gives one new line in a text file', async () => {
    trustEvents();
    const { createFileEditor } = await import('./file-editor');
    const parent = document.createElement('div');
    document.body.append(parent);
    vi.useFakeTimers();
    const file = createFileEditor(parent, {
      text: 'ab\nz',
      name: 'a.txt',
      onEdit: () => {},
      onSave: () => {},
    });
    cleanups.push(() => file.dispose());
    const view = cm.EditorView.findFromDOM(parent)!;
    view.focus();
    view.dispatch({ selection: { anchor: 2 } });
    await stops(view);
    expect(text(view)).toBe('ab\n\nz');
  });

  it('gives one new line in a cell', async () => {
    trustEvents();
    const { createNotebook, createRendermime } = await import('./jupyterlab');
    const { NotebookModel } = await import('@jupyterlab/notebook');
    const { Widget } = await import('@lumino/widgets');
    const notebook = createNotebook(createRendermime('', {} as never));
    const model = new NotebookModel();
    model.fromJSON({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: 'code',
          id: 'a',
          source: 'ab\nz',
          metadata: {},
          outputs: [],
          execution_count: null,
        },
      ],
    });
    notebook.model = model;
    Widget.attach(notebook, document.body);
    cleanups.push(() => {
      notebook.dispose();
      model.dispose();
    });
    notebook.activeCellIndex = 0;
    const view = (notebook.widgets[0]!.editor as unknown as { editor: View }).editor;
    // The notebook attaches its cells in its own time.
    await vi.waitFor(() => expect(view.dom.isConnected).toBe(true));
    vi.useFakeTimers();
    view.focus();
    view.dispatch({ selection: { anchor: 2 } });
    await stops(view);
    expect(text(view)).toBe('ab\n\nz');
  });
});

it('stops listening when the editor goes', () => {
  const view = editor('ab');
  const content = view.contentDOM;
  const removed = vi.spyOn(content, 'removeEventListener');
  view.destroy();
  expect(removed).toHaveBeenCalledWith('beforeinput', expect.any(Function));
  expect(removed).toHaveBeenCalledWith('keydown', expect.any(Function));
});
