/**
 * The keys above the on-screen keyboard while a cell (#209) or a text file
 * (ganymede#1624) is edited. An iPhone's keyboard has no Tab, Esc or
 * arrows, and its symbols are a layer or two away; the bar puts them a tap
 * away. What the bar types in is a `BarEditor`: a notebook's cell or a
 * file's editor.
 *
 * Tab and the arrows go to the editor as key presses, so they do what the
 * hardware keys do (Tab indents or completes, an arrow moves the cursor).
 * For a cell, Run and Esc run the notebook commands that Shift+Enter and Esc
 * run. A file has no Run, and its Esc is a key press (it closes
 * completions). A symbol is typed into the editor.
 *
 * The on-screen keyboard has no ⌘, ⌥ or ⌃ (#1378), so the bar has them,
 * after tab (ctrl and alt where there is no ⌘). A tap latches one; the next
 * key, from the bar or the on-screen keyboard, is sent as a keydown chord
 * with the latched modifiers, as a hardware keyboard would send it, and
 * the modifiers release. The chord is a constructed `keydown` on the
 * editor, so it takes the same path as a hardware one: the notebook's
 * Lumino bindings, the editor's keymap and the page's window keys.
 */
import type { Transaction } from '@codemirror/state';
import type { CommandRegistry } from '@lumino/commands';
import { EditorView } from '@codemirror/view';
import type { Notebook } from '@jupyterlab/notebook';
import { IS_APPLE } from './apple-keys';
import type { FileEditor } from './file-editor';

/** The bar's height: 36 px keys and 6 px above and below. */
export const BAR_HEIGHT = 48;

/** A modifier the bar can latch. `meta` is ⌘, which only a Mac-like platform has. */
export type Mod = 'ctrl' | 'alt' | 'meta';

export type BarKey =
  | { kind: 'command'; label: string; title: string; command: string; primary?: true }
  | { kind: 'key'; label: string; title: string; key: string; keyCode: number }
  | { kind: 'text'; label: string; text: string }
  | { kind: 'modifier'; label: string; title: string; mod: Mod };

const symbol = (text: string): BarKey => ({ kind: 'text', label: text, text });

const MODIFIERS_APPLE: readonly BarKey[] = [
  { kind: 'modifier', label: '⌃', title: 'Control', mod: 'ctrl' },
  { kind: 'modifier', label: '⌥', title: 'Option', mod: 'alt' },
  { kind: 'modifier', label: '⌘', title: 'Command', mod: 'meta' },
];

// No meta off a Mac: Lumino ignores `metaKey` there, so a latched one
// would do nothing.
const MODIFIERS_OTHER: readonly BarKey[] = [
  { kind: 'modifier', label: 'ctrl', title: 'Control', mod: 'ctrl' },
  { kind: 'modifier', label: 'alt', title: 'Alt', mod: 'alt' },
];

/**
 * The bar, in order. The modifiers depend on the platform: an Apple one
 * has ⌃ ⌥ ⌘, anywhere else has ctrl and alt.
 */
export function barKeys(mac: boolean = IS_APPLE): readonly BarKey[] {
  return [
    {
      kind: 'command',
      label: 'Run',
      title: 'Run the cell',
      command: 'run-and-advance',
      primary: true,
    },
    { kind: 'command', label: 'esc', title: 'Stop editing', command: 'command-mode' },
    { kind: 'key', label: 'tab', title: 'Tab', key: 'Tab', keyCode: 9 },
    ...(mac ? MODIFIERS_APPLE : MODIFIERS_OTHER),
    { kind: 'key', label: '←', title: 'Left', key: 'ArrowLeft', keyCode: 37 },
    { kind: 'key', label: '↑', title: 'Up', key: 'ArrowUp', keyCode: 38 },
    { kind: 'key', label: '↓', title: 'Down', key: 'ArrowDown', keyCode: 40 },
    { kind: 'key', label: '→', title: 'Right', key: 'ArrowRight', keyCode: 39 },
    ...[
      '(',
      ')',
      '[',
      ']',
      '{',
      '}',
      ':',
      '=',
      '.',
      ',',
      '"',
      "'",
      '_',
      '#',
      '+',
      '-',
      '*',
      '/',
    ].map(symbol),
  ];
}

/** The bar on this platform. */
export const BAR_KEYS: readonly BarKey[] = barKeys();

/** The bar for a text file: no Run, and Esc is the key. */
export function fileBarKeys(mac: boolean = IS_APPLE): readonly BarKey[] {
  return barKeys(mac)
    .filter(key => !(key.kind === 'command' && key.primary))
    .map(key =>
      key.kind === 'command' && key.command === 'command-mode'
        ? { kind: 'key', label: 'esc', title: 'Escape', key: 'Escape', keyCode: 27 }
        : key,
    );
}

/** What the bar types in. */
export type BarEditor = {
  keys: readonly BarKey[];
  /** The focused element that takes the keys, while there is one. */
  target(): HTMLElement | undefined;
  /** Types `text` as a key would. */
  type(text: string): void;
  /** Runs the command of a `command` key. */
  run?(command: string): void;
  /** Told a named key the bar is about to send. */
  beforeKey?(key: string): void;
  /** Puts the keyboard away. */
  hide(): void;
  /** Calls `listener` when `target()` may have changed, besides on focus. */
  onUpdate(listener: () => void): () => void;
  /** Calls `listener` when latched modifiers no longer belong. */
  onRelease?(listener: () => void): () => void;
  /**
   * The box the bar scrolls to keep the caret above itself
   * (`keepCaretAbove`). Without one, whoever shows the bar makes room for it.
   */
  scroller?(): HTMLElement | undefined;
};

/** The cells of `notebook`, as what the bar types in. */
export function notebookEditor(notebook: Notebook, commands: CommandRegistry): BarEditor {
  return {
    keys: BAR_KEYS,
    target: () => editingTarget(notebook),
    type: text => typeText(notebook.activeCell?.editor, text),
    run: command => {
      commands.execute(command).catch(console.error);
    },
    // Leaving edit mode takes the focus out of the editor, and the keyboard
    // with it.
    hide: () => {
      commands.execute('command-mode').catch(console.error);
    },
    onUpdate(listener) {
      const on = () => listener();
      notebook.stateChanged.connect(on);
      return () => {
        notebook.stateChanged.disconnect(on);
      };
    },
    // Another cell, or no longer editing.
    onRelease(listener) {
      const onCell = () => listener();
      const onState = () => {
        if (notebook.mode !== 'edit') listener();
      };
      notebook.activeCellChanged.connect(onCell);
      notebook.stateChanged.connect(onState);
      return () => {
        notebook.activeCellChanged.disconnect(onCell);
        notebook.stateChanged.disconnect(onState);
      };
    },
    scroller: () => notebook.outerNode,
  };
}

/**
 * A text file's editor, as what the bar types in. `editor` is asked each
 * time, as it may be made later; `host` is the element it is made in.
 */
export function fileEditor(
  editor: () => FileEditor | undefined,
  host: () => HTMLElement | null,
): BarEditor {
  /** The text, while it has the focus and can be typed in: not the find fields. */
  const target = () => {
    const view = editor()?.view;
    if (!view || view.state.readOnly) return undefined;
    return document.activeElement === view.contentDOM ? view.contentDOM : undefined;
  };
  return {
    keys: fileBarKeys(),
    target,
    // Offered to the editor's input handlers first, as CodeMirror does with
    // what is typed: brackets and quotes close there.
    type: text => {
      const view = editor()?.view;
      if (!view || view.state.readOnly) return;
      const { from, to } = view.state.selection.main;
      let typed: Transaction | undefined;
      const insert = () =>
        (typed ??= view.state.update(view.state.replaceSelection(text), {
          scrollIntoView: true,
          userEvent: 'input.type',
        }));
      const handlers = view.state.facet(EditorView.inputHandler);
      if (!handlers.some(handle => handle(view, from, to, text, insert))) view.dispatch(insert());
    },
    // After Escape, CodeMirror leaves the next Tab to the browser for two
    // seconds, to move the focus: a tap on the bar's tab means indent.
    beforeKey: key => {
      if (key === 'Tab') editor()?.view.setTabFocusMode(false);
    },
    hide: () => editor()?.view.contentDOM.blur(),
    // Read-only, which comes and goes with the focus where it was.
    onUpdate(listener) {
      const parent = host();
      if (!parent) return () => {};
      const observer = new MutationObserver(listener);
      observer.observe(parent, { subtree: true, attributeFilter: ['contenteditable'] });
      return () => observer.disconnect();
    },
  };
}

/** The window's last height at each width while nothing took typing. */
const lastFree = new Map<number, number>();

/**
 * The window's height without the on-screen keyboard, at `width`. In
 * Safari the keyboard shrinks only the visual viewport; in the apps it can
 * shrink the web view itself, and with it `innerHeight`. So the height is
 * recorded only while no text field has the focus (`typing` false), when
 * no keyboard can be up, and a window made shorter, as in Stage Manager,
 * counts as shorter.
 */
export function heightWithoutKeyboard(width: number, height: number, typing: boolean): number {
  if (!typing) {
    lastFree.set(width, height);
    return height;
  }
  return Math.max(lastFree.get(width) ?? 0, height);
}

/** Inputs that bring up no keyboard. */
const NOT_TYPED = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/**
 * Whether `element` takes typing, and so may hold the on-screen keyboard:
 * a cell's editor, and also the sidebar's search or a kernel's `input()`,
 * and a select, whose picker on an iPhone shows where the keyboard does.
 */
export function takesText(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLTextAreaElement) return true;
  // On an iPhone a select's picker takes the keyboard's place.
  if (element instanceof HTMLSelectElement) return true;
  if (element instanceof HTMLInputElement) return !NOT_TYPED.has(element.type);
  return !!element.closest('[contenteditable]:not([contenteditable="false"])');
}

/** For tests: forget the heights seen. */
export function resetHeights(): void {
  lastFree.clear();
}

/**
 * Whether the on-screen keyboard is up: the visible area is more than 120
 * points shorter than the window without it, which is more than the
 * browser's own bars and less than any keyboard. A hardware keyboard shows
 * no on-screen one, so it gets no bar.
 */
export function keyboardUp(viewport: { height: number; scale: number }, fullHeight: number) {
  // A pinch zoom shrinks the visual viewport too.
  return !zoomed(viewport) && fullHeight - viewport.height > 120;
}

/** Whether the page is pinch zoomed, when the key row doesn't show. */
export function zoomed(viewport: { scale: number }) {
  return viewport.scale > 1.01;
}

/** The focused editor in `notebook`, if a cell is being edited. */
export function editingTarget(notebook: Notebook): HTMLElement | undefined {
  const focused = document.activeElement;
  const editor = notebook.activeCell?.editor;
  if (notebook.mode !== 'edit' || !editor || !(focused instanceof HTMLElement)) return undefined;
  return editor.host.contains(focused) ? focused : undefined;
}

/**
 * Where the caret shows; undefined when nothing is laid out to measure.
 * `editor` says the whole editor's rect stands in for it.
 */
function caretRect(target: HTMLElement): { rect: DOMRect; editor?: boolean } | undefined {
  const selection = document.getSelection();
  if (!selection?.rangeCount) return undefined;
  const range = selection.getRangeAt(0);
  // jsdom ranges have no rects.
  const rect = typeof range.getBoundingClientRect === 'function' && range.getBoundingClientRect();
  if (rect && rect.height) return { rect };
  // WebKit can give an empty line's caret no height: its line, then the
  // editor, stand in.
  const at = range.startContainer;
  const line = (at instanceof Element ? at : at?.parentElement)?.closest('.cm-line');
  const lineRect = line && target.contains(line) && line.getBoundingClientRect();
  if (lineRect && lineRect.height) return { rect: lineRect };
  const editorRect = (target.closest('.cm-editor') ?? target).getBoundingClientRect();
  return editorRect.height ? { rect: editorRect, editor: true } : undefined;
}

/**
 * Scrolls the caret up out from under the bar, whose top is at `barTop`:
 * the browser keeps it above the keyboard, which the bar covers the top of.
 * `margin` is the room left below the caret, as far as the scroller has it
 * above; `bringDown` also shows a caret that is above what can be seen of
 * the scroller, under its padding (where a browser's toolbar lies over it)
 * and within the visual viewport.
 */
export function keepCaretAbove(
  barTop: number,
  target: HTMLElement,
  { margin = 8, bringDown = false }: { margin?: number; bringDown?: boolean } = {},
) {
  const found = caretRect(target);
  if (!found) return;
  const caret = found.rect;
  // From outside the editor: its `.cm-scroller` scrolls sideways, but can be
  // a few pixels taller than its box and would take the scroll.
  const outside = (target.closest('.cm-editor') ?? target).parentElement;
  for (let node = outside; node; node = node.parentElement) {
    const { overflowY, paddingTop } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      const visibleTop = Math.max(
        node.getBoundingClientRect().top + (parseFloat(paddingTop) || 0),
        window.visualViewport?.offsetTop ?? 0,
      );
      // The end of an editor too tall to fit says nothing about the caret.
      if (found.editor && caret.height > barTop - visibleTop) return;
      // How far the caret can go up and stay below that.
      const room = caret.top - visibleTop - 8;
      const clear = caret.bottom + 8 - barTop;
      if (bringDown && room < 0) {
        // Down, but not under the bar.
        node.scrollTop += Math.max(room, clear);
        return;
      }
      // Clear of the bar comes first, then the margin.
      const by = Math.max(clear, Math.min(caret.bottom + margin - barTop, room));
      if (by > 0) node.scrollTop += by;
      return;
    }
  }
}

/** What a constructed keydown needs: the event's init, and its `keyCode`. */
export type Chord = { init: KeyboardEventInit; keyCode: number };

/** The keys of a US layout that have no letter or digit: character, key code. */
const PUNCTUATION: Record<string, [string, number]> = {
  ';': ['Semicolon', 186],
  '=': ['Equal', 187],
  ',': ['Comma', 188],
  '-': ['Minus', 189],
  '.': ['Period', 190],
  '/': ['Slash', 191],
  '`': ['Backquote', 192],
  '[': ['BracketLeft', 219],
  '\\': ['Backslash', 220],
  ']': ['BracketRight', 221],
  "'": ['Quote', 222],
};

/** What Shift types on those keys, and on the digits, as the base key. */
const SHIFTED = '!@#$%^&*()';
const SHIFTED_PUNCTUATION: Record<string, string> = {
  ':': ';',
  '+': '=',
  '<': ',',
  _: '-',
  '>': '.',
  '?': '/',
  '~': '`',
  '{': '[',
  '|': '\\',
  '}': ']',
  '"': "'",
};

/**
 * The named keys the bar can send, and so the on-screen keyboard's too:
 * key (also its `code`), key code. The one table for `namedChord`.
 */
const NAMED: Record<string, number> = {
  Enter: 13,
  Backspace: 8,
  Delete: 46,
  Tab: 9,
  Escape: 27,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
};

/** The keydown for the named key `key` with `mods` held, or undefined if the bar can't send it. */
export function namedChord(
  key: string,
  mods: ReadonlySet<Mod> | readonly Mod[] = [],
): Chord | undefined {
  if (!Object.hasOwn(NAMED, key)) return undefined;
  const held = new Set(mods);
  return {
    init: {
      key,
      code: key,
      ctrlKey: held.has('ctrl'),
      altKey: held.has('alt'),
      metaKey: held.has('meta'),
      bubbles: true,
      cancelable: true,
    },
    keyCode: NAMED[key],
  };
}

/**
 * The keydown a hardware keyboard sends for `char` with `mods` held (a US
 * layout), or undefined for a character with no key of its own there, such
 * as `é`. A name longer than a character (`Enter`) is a named key: see
 * `namedChord`. Lumino matches a key by `keyCode` through its `EN_US` layout, so
 * the code is the key's, not the character's; a shifted character is its
 * base key with Shift, and `key` stays the character, as a hardware press
 * reports it.
 */
export function chordFor(
  char: string,
  mods: ReadonlySet<Mod> | readonly Mod[] = [],
): Chord | undefined {
  const held = new Set(mods);
  let code: string;
  let keyCode: number;
  let shiftKey = false;
  let base = char;
  if (char.length !== 1) return namedChord(char, held);
  if (SHIFTED.includes(char)) {
    base = String((SHIFTED.indexOf(char) + 1) % 10);
    shiftKey = true;
  } else if (char in SHIFTED_PUNCTUATION) {
    base = SHIFTED_PUNCTUATION[char];
    shiftKey = true;
  } else if (/[A-Z]/.test(char)) {
    base = char.toLowerCase();
    shiftKey = true;
  }
  if (/[a-z]/.test(base)) {
    code = `Key${base.toUpperCase()}`;
    keyCode = base.toUpperCase().charCodeAt(0);
  } else if (/[0-9]/.test(base)) {
    code = `Digit${base}`;
    keyCode = base.charCodeAt(0);
  } else if (base === ' ') {
    code = 'Space';
    keyCode = 32;
  } else if (base in PUNCTUATION) {
    [code, keyCode] = PUNCTUATION[base];
  } else {
    return undefined;
  }
  return {
    init: {
      key: char,
      code,
      shiftKey,
      ctrlKey: held.has('ctrl'),
      altKey: held.has('alt'),
      metaKey: held.has('meta'),
      bubbles: true,
      cancelable: true,
    },
    keyCode,
  };
}

/** Sends a keydown for `chord` to `target`, as a hardware key does. */
function dispatchChord(target: HTMLElement, chord: Chord) {
  // Lumino matches keys by `keyCode`, which a constructed event doesn't set.
  const event = new KeyboardEvent('keydown', chord.init);
  Object.defineProperty(event, 'keyCode', { get: () => chord.keyCode });
  Object.defineProperty(event, 'which', { get: () => chord.keyCode });
  target.dispatchEvent(event);
}

/**
 * Sends `key`, a character or a named key (`Enter`), with `mods` to the
 * editor as a chord; false if it has no key or nothing is edited.
 */
export function sendChord(editor: BarEditor, key: string, mods: ReadonlySet<Mod>): boolean {
  const chord = chordFor(key, mods);
  const target = editor.target();
  if (!chord || !target) return false;
  dispatchChord(target, chord);
  return true;
}

/** Keys that change a modifier or lock and type nothing. */
const MODIFIER_KEYS = new Set(['Shift', 'Meta', 'Control', 'Alt', 'CapsLock']);

/** What a beforeinput that deletes or breaks a line is, as a key. */
const INPUT_KEYS: Record<string, string> = {
  insertParagraph: 'Enter',
  insertLineBreak: 'Enter',
  deleteContentBackward: 'Backspace',
  deleteContentForward: 'Delete',
};

/** Whether `event` came from the person; a test can stand in for it. */
const isTrustedEvent = (event: { isTrusted: boolean }) => event.isTrusted;

/**
 * What to do with a key typed on the on-screen keyboard while a modifier
 * is latched (#1378): `chord` to send `key` (a character, or a named key
 * such as `Enter`) as a chord, `release` to let it through and release the
 * modifiers (it has no key of its own, or it is text the keyboard
 * composed), or `ignore` for an event that is not typed or is our own.
 *
 * `keydown` and `beforeinput` are both read because iOS sometimes sends a
 * keydown with keyCode 229 and no useful `key`, so only `beforeinput` says
 * what was typed. Return, delete and the like arrive as named keys on a
 * keydown, or as `insertParagraph` or `deleteContentBackward`. Our own
 * constructed events (not trusted) are ignored, or a chord would be
 * intercepted again; a keydown that already has ctrl, alt or meta is a
 * hardware chord and goes through. `isTrusted` is a parameter for tests,
 * which can't make a trusted event.
 */
export function interceptTyped(
  event: {
    type: string;
    isTrusted: boolean;
    key?: string;
    keyCode?: number;
    inputType?: string;
    data?: string | null;
    ctrlKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
  },
  mods: ReadonlySet<Mod>,
  isTrusted: (event: { isTrusted: boolean }) => boolean = isTrustedEvent,
): { action: 'chord'; key: string } | { action: 'release' } | { action: 'ignore' } {
  if (!isTrusted(event) || mods.size === 0) return { action: 'ignore' };
  const release = { action: 'release' } as const;
  const ignore = { action: 'ignore' } as const;
  if (event.type === 'keydown') {
    const key = event.key;
    if (event.ctrlKey || event.altKey || event.metaKey) return ignore;
    if (!key || MODIFIER_KEYS.has(key)) return ignore;
    // A composing keyboard: the beforeinput that follows has the text.
    if (key === 'Unidentified' || key === 'Process' || event.keyCode === 229) return ignore;
    return chordFor(key) ? { action: 'chord', key } : release;
  }
  if (event.type === 'beforeinput') {
    const type = event.inputType;
    if (type === 'insertText') {
      if (!event.data) return ignore;
      return chordFor(event.data) ? { action: 'chord', key: event.data } : release;
    }
    if (type && Object.hasOwn(INPUT_KEYS, type)) return { action: 'chord', key: INPUT_KEYS[type] };
    // A replacement, a composition, a paste: not ours to turn into a key.
    return release;
  }
  return ignore;
}

/**
 * Do what `key` does, in the editor; nothing when none is edited. With
 * `mods` latched, a key or a character goes as a chord with them; the
 * caller releases them after any key but a modifier.
 */
export function pressBarKey(editor: BarEditor, key: BarKey, mods: ReadonlySet<Mod> = new Set()) {
  const target = editor.target();
  if (!target) return;
  if (key.kind === 'command') {
    editor.run?.(key.command);
  } else if (key.kind === 'key') {
    editor.beforeKey?.(key.key);
    // Through the document's listeners first, as a hardware key goes:
    // Tab offers completions there.
    dispatchChord(target, {
      init: {
        key: key.key,
        code: key.key,
        ctrlKey: mods.has('ctrl'),
        altKey: mods.has('alt'),
        metaKey: mods.has('meta'),
        bubbles: true,
        cancelable: true,
      },
      keyCode: key.keyCode,
    });
  } else if (key.kind === 'text') {
    // A character with no key of its own (none on the bar) types.
    if (mods.size === 0 || !sendChord(editor, key.text, mods)) editor.type(key.text);
  }
}

/** A CodeMirror view, as much of it as typing needs. */
type View = {
  state: {
    readOnly: boolean;
    replaceSelection(text: string): object;
  };
  dispatch(spec: object): void;
};

/**
 * Types `text` as a key would: into each selection, as user input, and
 * not into a read-only cell. JupyterLab's `replaceSelection` writes to the
 * model at the first cursor only, and ignores read-only.
 */
export function typeText(
  editor: { replaceSelection?(text: string): void; editor?: unknown } | null | undefined,
  text: string,
) {
  const view = editor?.editor as View | undefined;
  if (view?.state && typeof view.dispatch === 'function') {
    if (view.state.readOnly) return;
    view.dispatch({
      ...view.state.replaceSelection(text),
      scrollIntoView: true,
      userEvent: 'input.type',
    });
  } else {
    editor?.replaceSelection?.(text);
  }
}
