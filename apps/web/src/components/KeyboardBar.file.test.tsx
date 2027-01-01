// The key row over a text file's editor (ganymede#1624): the real
// `createFileEditor`, in jsdom, with a stand-in for the visual viewport.
import '../test/notebook-env';
import { acceptCompletion, autocompletion, completionStatus } from '@codemirror/autocomplete';
import { StateEffect } from '@codemirror/state';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileEditor, type FileEditor } from '../lib/file-editor';
import { fileEditor, resetHeights } from '../lib/keyboard-bar';
import { resetAppKeyboardForTests, setAppKeyboardUp } from '../lib/on-screen-keyboard';
import { TOUCH_QUERY } from '../lib/useNarrow';
import { KeyRow } from './KeyboardBar';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

// jsdom can't make a trusted event, so the events a test marks stand in.
const trusted = vi.hoisted(() => new WeakSet<object>());
vi.mock('../lib/keyboard-bar', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/keyboard-bar')>();
  return {
    ...actual,
    interceptTyped: (event: Parameters<typeof actual.interceptTyped>[0], mods: never) =>
      actual.interceptTyped(event, mods, e => trusted.has(e)),
  };
});

class FakeViewport extends EventTarget {
  height = 800;
  offsetTop = 0;
  scale = 1;
}

let viewport: FakeViewport;
let coarse = true;
let editor: FileEditor | undefined;
let host: HTMLElement;

beforeEach(() => {
  viewport = new FakeViewport();
  coarse = true;
  vi.stubGlobal('visualViewport', viewport);
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === TOUCH_QUERY && coarse,
    // CodeMirror listens for printing.
    addListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(f, 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(() => {
  cleanup();
  editor?.dispose();
  editor = undefined;
  resetHeights();
  resetAppKeyboardForTests();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const settle = () => act(() => new Promise(r => setTimeout(r, 5)));
const bar = () => screen.queryByRole('toolbar', { name: 'Keys' });
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));
const text = () => editor!.text();
const cursor = () => editor!.view.state.selection.main.head;

async function keyboard(height = 450) {
  await act(async () => {
    viewport.height = height;
    viewport.dispatchEvent(new Event('resize'));
  });
  await settle();
}

async function focus() {
  await act(async () => editor!.view.focus());
  await settle();
}

/** The row over an editor of `content`, made before or after it, focused, keyboard up. */
async function open(content = 'one\ntwo\n', { late = false, readOnly = false } = {}) {
  const make = () => (editor = createFileEditor(host, { text: content, name: 'a.txt', readOnly }));
  if (!late) make();
  const onEditingChange = vi.fn();
  const onTop = vi.fn();
  const keys = fileEditor(
    () => editor,
    () => host,
  );
  const view = render(<KeyRow editor={keys} onEditingChange={onEditingChange} onTop={onTop} />);
  await settle();
  if (late) make();
  await focus();
  await keyboard();
  return { view, onEditingChange, onTop };
}

describe('the key row over a text file', () => {
  it('shows the keys of a cell without Run, and says where its top is', async () => {
    const { onEditingChange, onTop } = await open();
    expect(bar()).toHaveStyle({ top: '450px' });
    expect(screen.queryByRole('button', { name: 'Run the cell' })).toBeNull();
    for (const name of ['Escape', 'Tab', 'Control', 'Left', 'Down', '(', '/', 'Hide keyboard']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(onTop).toHaveBeenLastCalledWith(402);
    expect(onEditingChange.mock.calls).toEqual([[true]]);
  });

  it('comes for an editor made after it', async () => {
    await open('one\n', { late: true });
    expect(bar()).not.toBeNull();
  });

  it('indents with tab, moves with the arrows and types a symbol', async () => {
    await open();
    await press('Tab');
    expect(text()).toBe('    one\ntwo\n');
    const line = () => editor!.view.state.doc.lineAt(cursor()).number;
    // jsdom lays nothing out, so how far Down and Up go says nothing.
    await press('Down');
    expect(line()).toBeGreaterThan(1);
    const below = line();
    await press('Right');
    const before = cursor();
    await press('Left');
    expect(cursor()).toBe(before - 1);
    await press('Up');
    expect(line()).toBeLessThan(below);
    const at = cursor();
    await press('#');
    expect(text().indexOf('#')).toBe(at);
    expect(editor!.view.contentDOM).toHaveFocus();
  });

  it('types a symbol as user input, which can be undone', async () => {
    await open('one\n');
    await press('(');
    expect(text()).toBe('(one\n');
    await press('Control');
    await press('(');
    // A chord types nothing.
    expect(text()).toBe('(one\n');
    act(() => editor!.undo());
    expect(text()).toBe('one\n');
  });

  it('sends a latched ctrl with a typed key, as undo', async () => {
    await open('one\n');
    await press('(');
    await press('Control');
    const typed = new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true });
    trusted.add(typed);
    act(() => void editor!.view.contentDOM.dispatchEvent(typed));
    expect(typed.defaultPrevented).toBe(true);
    expect(text()).toBe('one\n');
    expect(screen.getByRole('button', { name: 'Control' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('types over the bracket that ( closed', async () => {
    await open('');
    await press('(');
    expect(text()).toBe('()');
    await press(')');
    expect(text()).toBe('()');
    expect(cursor()).toBe(2);
  });

  it('wraps a selection in a bracket', async () => {
    await open('one');
    act(() => editor!.view.dispatch({ selection: { anchor: 0, head: 3 } }));
    await press('(');
    expect(text()).toBe('(one)');
    expect(editor!.view.state.selection.main).toMatchObject({ from: 1, to: 4 });
  });

  it('closes a quote, and types a plain symbol as it is', async () => {
    await open('');
    await press('"');
    expect(text()).toBe('""');
    expect(cursor()).toBe(1);
    await press('=');
    expect(text()).toBe('"="');
  });

  it('indents with tab straight after esc', async () => {
    await open('one');
    await press('Escape');
    await press('Tab');
    expect(text()).toBe('    one');
  });

  it('closes completions with esc, and tab still indents after it', async () => {
    await open('');
    act(() =>
      editor!.view.dispatch({
        effects: StateEffect.appendConfig.of(
          autocompletion({
            override: [context => ({ from: context.pos, options: [{ label: 'moons' }] })],
            interactionDelay: 0,
          }),
        ),
      }),
    );
    act(() =>
      editor!.view.dispatch({
        changes: { from: 0, insert: 'm' },
        selection: { anchor: 1 },
        userEvent: 'input.type',
      }),
    );
    await act(() => vi.waitFor(() => expect(completionStatus(editor!.view.state)).toBe('active')));
    await press('Escape');
    expect(completionStatus(editor!.view.state)).toBeNull();
    expect(acceptCompletion(editor!.view)).toBe(false);
    await press('Tab');
    expect(text()).toBe('    m');
  });

  it('puts the keyboard away with Hide keyboard', async () => {
    const { onTop, onEditingChange } = await open();
    await press('Control');
    await press('Hide keyboard');
    await settle();
    expect(editor!.view.contentDOM).not.toHaveFocus();
    expect(bar()).toBeNull();
    expect(onTop).toHaveBeenLastCalledWith(undefined);
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
    await focus();
    expect(screen.getByRole('button', { name: 'Control' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('stays away in the find field, which takes what is typed', async () => {
    const { onEditingChange } = await open();
    await press('Control');
    act(() => {
      editor!.find();
      host.querySelector<HTMLInputElement>('.cm-search input[name=search]')!.focus();
    });
    await settle();
    expect(document.activeElement).toBeInstanceOf(HTMLInputElement);
    expect(bar()).toBeNull();
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
    await focus();
    expect(screen.getByRole('button', { name: 'Control' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('stays away from a read-only file, and follows as it is locked', async () => {
    const { onEditingChange } = await open('one\n', { readOnly: true });
    expect(editor!.view.contentDOM).toHaveFocus();
    expect(bar()).toBeNull();
    expect(onEditingChange).not.toHaveBeenCalled();
    act(() => editor!.setReadOnly(false));
    await settle();
    expect(bar()).not.toBeNull();
    // Locked with the focus where it was, as while a rename is written.
    act(() => editor!.setReadOnly(true));
    await settle();
    expect(bar()).toBeNull();
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
  });

  it('stays away with a hardware keyboard, and with a mouse or trackpad', async () => {
    await open();
    await keyboard(800);
    expect(bar()).toBeNull();
    coarse = false;
    await keyboard();
    expect(bar()).toBeNull();
  });

  it('goes by what the iPhone app says of the keyboard', async () => {
    await open();
    act(() => setAppKeyboardUp(false));
    await settle();
    expect(bar()).toBeNull();
    act(() => setAppKeyboardUp(true));
    await settle();
    expect(bar()).not.toBeNull();
  });
});
