// The extension against the real `@codemirror/view` as iOS, its own 50 ms
// timer and synthetic `keydown` included (#1567).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Extension } from '@codemirror/state';
import type { EditorView as View } from '@codemirror/view';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

// CodeMirror reads the browser as it is imported.
let cm: typeof import('@codemirror/view');
let commands: typeof import('@codemirror/commands');
let autocomplete: typeof import('@codemirror/autocomplete');
let ours: typeof import('./late-ios-keys');

beforeAll(async () => {
  // On the object itself, so no restoring of mocks between tests undoes it.
  Object.defineProperties(navigator, {
    vendor: { configurable: true, value: 'Apple Computer, Inc.' },
    userAgent: {
      configurable: true,
      value:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    },
  });
  vi.resetModules();
  cm = await import('@codemirror/view');
  commands = await import('@codemirror/commands');
  autocomplete = await import('@codemirror/autocomplete');
  ours = await import('./late-ios-keys');
});
afterAll(() => {
  Reflect.deleteProperty(navigator, 'vendor');
  Reflect.deleteProperty(navigator, 'userAgent');
});

const views: View[] = [];
afterEach(() => {
  views.splice(0).forEach(v => v.destroy());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

/**
 * An editor with the cursor at the end of `before`, and a line `z` below it:
 * CodeMirror reads no line break from an empty last line added by hand.
 * Constructed events count as the person's.
 */
function editor(
  before: string,
  {
    extension = ours.lateIOSKeys({ trusted: () => true }),
    more = [],
    keys = true,
  }: { extension?: Extension; more?: Extension[]; keys?: boolean } = {},
): View {
  vi.useFakeTimers();
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new cm.EditorView({
    parent,
    doc: `${before}\nz`,
    selection: { anchor: before.length },
    extensions: [extension, ...more, keys ? cm.keymap.of(commands.defaultKeymap) : []],
  });
  views.push(view);
  view.focus();
  return view;
}

const CODES = { Enter: 13, Backspace: 8, Delete: 46 };
function keydown(view: View, key: keyof typeof CODES): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    keyCode: CODES[key],
    bubbles: true,
    cancelable: true,
  });
  view.contentDOM.dispatchEvent(event);
  return event;
}

/** Has CodeMirror read what changed in the page. */
function flush(view: View) {
  (view as unknown as { observer: { forceFlush(): void } }).observer.forceFlush();
}

/** WebKit's change for a key: the `beforeinput`, then, unless stopped, the DOM's. */
function change(view: View, inputType: string, apply?: () => void): boolean {
  const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  if (!event.defaultPrevented) {
    (apply ?? (() => webkit(view, inputType)))();
    flush(view);
  }
  return event.defaultPrevented;
}

/** What WebKit does to the page for a change at the cursor. */
function webkit(view: View, inputType: string) {
  const selection = document.getSelection()!;
  const at = selection.focusNode!;
  const lines = [...view.contentDOM.children];
  const line = lines.find(l => l.contains(at))!;
  if (inputType === 'insertParagraph' || inputType === 'insertLineBreak') {
    const next = document.createElement('div');
    next.className = 'cm-line';
    next.append(document.createElement('br'));
    line.after(next);
    selection.collapse(next, 0);
  } else if (inputType === 'deleteContentBackward') {
    const node = line.firstChild as Text;
    node.deleteData(node.length - 1, 1);
    selection.collapse(node, node.length);
  }
}

const text = (view: View) => view.state.doc.toString();
const late = () => vi.advanceTimersByTime(60);

describe('a change that comes after CodeMirror has run the key', () => {
  it('adds two lines without the extension, the premise', () => {
    const view = editor('ab', { extension: [] });
    keydown(view, 'Enter');
    late();
    expect(text(view)).toBe('ab\n\nz');
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it.each(['insertParagraph', 'insertLineBreak'])('adds one line for %s', inputType => {
    const view = editor('ab');
    keydown(view, 'Enter');
    late();
    expect(change(view, inputType)).toBe(true);
    expect(text(view)).toBe('ab\n\nz');
  });

  it('deletes once for Backspace', () => {
    const view = editor('abc');
    keydown(view, 'Backspace');
    late();
    expect(change(view, 'deleteContentBackward')).toBe(true);
    expect(text(view)).toBe('ab\nz');
  });

  it('deletes once for Delete', () => {
    const view = editor('abc');
    view.dispatch({ selection: { anchor: 0 } });
    keydown(view, 'Delete');
    late();
    expect(change(view, 'deleteContentForward')).toBe(true);
    expect(text(view)).toBe('bc\nz');
  });

  it('adds two lines for two quick Returns, both late', () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    late();
    keydown(view, 'Enter');
    late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it('counts a held key once a press', () => {
    const view = editor('ab');
    // CodeMirror holds one key at a time: its timer runs the last press only.
    keydown(view, 'Enter');
    keydown(view, 'Enter');
    late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it('adds no line after a completion Return accepted', async () => {
    const view = editor('ab', {
      more: [
        autocomplete.autocompletion({
          interactionDelay: 0,
          override: [() => ({ from: 0, options: [{ label: 'abacus' }] })],
        }),
      ],
    });
    autocomplete.startCompletion(view);
    await vi.advanceTimersByTimeAsync(500);
    expect(autocomplete.completionStatus(view.state)).toBe('active');
    keydown(view, 'Enter');
    late();
    expect(text(view)).toBe('abacus\nz');
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('abacus\nz');
  });
});

describe('what is let through', () => {
  it('a change that comes in time, which CodeMirror reads as the key', () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    expect(change(view, 'insertParagraph')).toBe(false);
    late();
    expect(text(view)).toBe('ab\n\nz');
    // Nothing of it is left to stop the next one, late.
    keydown(view, 'Enter');
    late();
    expect(change(view, 'insertParagraph')).toBe(true);
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it('a second press made before the first change, both in time', () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    keydown(view, 'Enter');
    expect(change(view, 'insertParagraph')).toBe(false);
    expect(change(view, 'insertParagraph')).toBe(false);
    late();
    expect(text(view)).toBe('ab\n\n\nz');
  });

  it('an autocorrection before Return', () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    late();
    expect(change(view, 'insertReplacementText', () => {})).toBe(false);
    expect(change(view, 'insertParagraph')).toBe(true);
  });

  it('a change long after a press that got none: dictation, say', () => {
    const view = editor('ab');
    keydown(view, 'Enter');
    vi.advanceTimersByTime(2100);
    expect(change(view, 'insertParagraph')).toBe(false);
  });

  it('the change for a key no handler took', () => {
    const view = editor('ab', { keys: false });
    keydown(view, 'Backspace');
    late();
    expect(change(view, 'deleteContentBackward')).toBe(false);
    expect(text(view)).toBe('a\nz');
  });

  it('a change after a key another listener prevented', () => {
    const view = editor('ab');
    view.contentDOM.addEventListener('keydown', e => e.preventDefault(), { once: true });
    keydown(view, 'Enter');
    late();
    expect(change(view, 'insertParagraph')).toBe(false);
  });

  it("a change after a constructed keydown, as the keyboard bar's", () => {
    const view = editor('ab', { extension: ours.lateIOSKeys() });
    keydown(view, 'Enter');
    late();
    expect(change(view, 'insertParagraph')).toBe(false);
  });

  it('everything, when not iOS', () => {
    const view = editor('ab', { extension: ours.lateIOSKeys({ ios: false, trusted: () => true }) });
    keydown(view, 'Enter');
    late();
    expect(change(view, 'insertParagraph')).toBe(false);
  });
});

it("a press whose change never comes still leaves the next one's line single", () => {
  const view = editor('ab');
  keydown(view, 'Enter');
  late();
  keydown(view, 'Enter');
  // The first press's place is taken: this change is stopped, and the timer runs the key.
  expect(change(view, 'insertParagraph')).toBe(true);
  late();
  expect(text(view)).toBe('ab\n\n\nz');
});

it('stops listening when the editor goes', () => {
  const view = editor('ab');
  const content = view.contentDOM;
  const removed = vi.spyOn(content, 'removeEventListener');
  view.destroy();
  expect(removed).toHaveBeenCalledWith('beforeinput', expect.any(Function), true);
  expect(removed).toHaveBeenCalledWith('keydown', expect.any(Function), true);
});
