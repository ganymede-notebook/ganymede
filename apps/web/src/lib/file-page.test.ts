// What the apps' text editor page tells the app and takes from it
// (ganymede#1502); e2e/file-page.spec.ts runs the built page.
import '../test/notebook-env';
import { EditorView } from '@codemirror/view';
import { SearchQuery, searchPanelOpen, setSearchQuery } from '@codemirror/search';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFilePage, TEXT_DELAY_MS, type FileMessage, type FilePage } from './file-page';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

let page: FilePage;
let posted: FileMessage[];
let parent: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  parent = document.createElement('div');
  document.body.append(parent);
  posted = [];
  page = createFilePage(parent, m => posted.push(m));
});

afterEach(() => {
  page.dispose();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const open = (text = 'io\n', generation = 1) =>
  page.set({ text, name: 'moons.txt', readOnly: false, generation });
const view = () => EditorView.findFromDOM(parent)!;
const type = (insert: string) =>
  view().dispatch({
    changes: { from: view().state.doc.length, insert },
    userEvent: 'input.type',
  });
const of = (kind: FileMessage['type']) => posted.filter(m => m.type === kind);

describe('the file page', () => {
  it('has no text or commands before the first set', () => {
    expect(page.text()).toBeNull();
    expect(page.command('undo')).toBe(false);
  });

  it('tells of the first edit at once, and sends the text once after it', () => {
    open();
    type('a');
    expect(of('edited')).toEqual([{ type: 'edited', generation: 1, revision: 1 }]);
    type('b');
    expect(of('edited')).toHaveLength(1);
    expect(of('text')).toEqual([]);
    vi.advanceTimersByTime(TEXT_DELAY_MS);
    expect(of('text')).toEqual([{ type: 'text', generation: 1, revision: 2, text: 'io\nab' }]);
    type('c');
    expect(of('edited').at(-1)).toEqual({ type: 'edited', generation: 1, revision: 3 });
  });

  it('sends the text while typing goes on without a pause', () => {
    open();
    for (let i = 0; i < 5; i++) {
      type('x');
      vi.advanceTimersByTime(TEXT_DELAY_MS / 2);
    }
    expect(of('text').length).toBeGreaterThanOrEqual(2);
  });

  it('tells of the next edit at once after the app took the text', () => {
    open();
    type('a');
    expect(page.text()).toEqual({ generation: 1, revision: 1, text: 'io\na' });
    type('b');
    expect(of('edited')).toHaveLength(2);
  });

  it('keeps line endings, a byte order mark and a missing last newline', () => {
    for (const text of ['\uFEFFa\r\nb', 'a\nb\r\nc\n', 'a\rb']) {
      open(text);
      expect(page.text()!.text).toBe(text);
    }
  });

  it('takes a new text, counts from 0 again and drops what was due', () => {
    open();
    type('a');
    expect(open('europa\n', 2)).toEqual({ accepted: true, revision: 0 });
    vi.advanceTimersByTime(TEXT_DELAY_MS);
    expect(of('text')).toEqual([]);
    expect(page.text()).toEqual({ generation: 2, revision: 0, text: 'europa\n' });
  });

  it('tells of an edit at once after a new text, though it told of one just before', () => {
    open();
    type('a');
    open('europa\n', 2);
    type('b');
    expect(of('edited').at(-1)).toEqual({ type: 'edited', generation: 2, revision: 1 });
  });

  it('takes the name and read-only with a text, first and later', () => {
    const content = { text: 'a', name: 'io.py', readOnly: true, generation: 1 };
    page.set(content);
    expect(view().state.readOnly).toBe(true);
    page.set({ ...content, name: 'europa.md', readOnly: false, generation: 2 });
    expect(view().state.readOnly).toBe(false);
    expect(view().contentDOM.getAttribute('aria-label')).toBe('europa.md');
  });

  it('finds the next and the previous', () => {
    open('io a io b io');
    page.command('find');
    view().dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'io' })) });
    const at = () => view().state.selection.main.from;
    view().dispatch({ selection: { anchor: 0 } });
    page.command('find-next');
    page.command('find-next');
    expect(at()).toBe(5);
    page.command('find-previous');
    expect(at()).toBe(0);
  });

  it('leaves undo to the find field while it has the focus', () => {
    const native = vi.fn(() => true);
    document.execCommand = native;
    open();
    page.command('find');
    const field = parent.querySelector<HTMLInputElement>('.cm-search input[name=search]')!;
    field.focus();
    expect(of('history').at(-1)).toEqual({ type: 'history', canUndo: true, canRedo: true });
    type('a');
    page.command('undo');
    page.command('redo');
    expect(native.mock.calls).toEqual([['undo'], ['redo']]);
    expect(page.text()!.text).toBe('io\na');
    page.command('focus');
    expect(document.activeElement).toBe(view().contentDOM);
    expect(of('history').at(-1)).toEqual({ type: 'history', canUndo: true, canRedo: false });
    page.command('undo');
    expect(page.text()!.text).toBe('io\n');
  });

  it('says what there is to undo only when that changes', () => {
    open();
    type('a');
    type('b');
    expect(of('history')).toHaveLength(1);
  });

  it('refuses a text from disk over edits newer than the app knows', () => {
    open();
    type('mine');
    const refused = page.set({
      text: 'theirs',
      name: 'moons.txt',
      readOnly: false,
      generation: 2,
      unlessEditedAfter: 0,
    });
    expect(refused).toEqual({ accepted: false, revision: 1 });
    expect(page.text()).toEqual({ generation: 1, revision: 1, text: 'io\nmine' });
    // With nothing newer than the app knows, it is taken.
    const taken = page.set({
      text: 'theirs',
      name: 'moons.txt',
      readOnly: false,
      generation: 3,
      unlessEditedAfter: 1,
    });
    expect(taken.accepted).toBe(true);
    expect(page.text()!.text).toBe('theirs');
  });

  it('keeps the old text’s number when the editor fails to show a new one', () => {
    open('one\n', 4);
    type('mine');
    vi.spyOn(page.editor()!, 'setText').mockImplementation(() => {
      throw new RangeError('outside of document');
    });
    expect(() => open('theirs\n', 5)).toThrow(RangeError);
    expect(page.text()).toEqual({ generation: 4, revision: 1, text: 'one\nmine' });
  });

  it('takes a name and read-only', () => {
    open();
    page.setName('europa.py');
    expect(view().contentDOM.getAttribute('aria-label')).toBe('europa.py');
    page.setReadOnly(true);
    expect(view().state.readOnly).toBe(true);
  });

  it('runs undo, redo and find, and says what there is to undo', () => {
    open();
    type('a');
    expect(of('history').at(-1)).toEqual({ type: 'history', canUndo: true, canRedo: false });
    expect(page.command('undo')).toBe(true);
    expect(page.text()!.text).toBe('io\n');
    expect(of('history').at(-1)).toEqual({ type: 'history', canUndo: false, canRedo: true });
    page.command('redo');
    expect(page.text()!.text).toBe('io\na');
    page.command('find');
    expect(searchPanelOpen(view().state)).toBe(true);
    expect(page.command('toString')).toBe(false);
    // A new text has nothing to undo.
    open('b', 2);
    expect(of('history').at(-1)).toEqual({ type: 'history', canUndo: false, canRedo: false });
  });
});
