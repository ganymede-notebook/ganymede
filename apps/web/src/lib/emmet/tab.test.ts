// Emmet's Tab in a text file's editor (#1526): its order among Tab's other
// uses, fields, undo, the switch and the library not loading.
import '../../test/notebook-env';
import { autocompletion, startCompletion, completionStatus } from '@codemirror/autocomplete';
import { undo } from '@codemirror/commands';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { marked } from '../../test/emmet';
import { createFileEditor, type FileEditor } from '../file-editor';
import { resetEmmetTabForTests, setEmmetTabEnabled } from './settings';
import {
  emmetTab,
  expandAbbreviationIn,
  loadEmmet,
  LOAD_WAIT_MS,
  NOTHING,
  resetEmmetForTests,
  wrapWithAbbreviationIn,
} from './tab';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const made: FileEditor[] = [];
/** A file with `|` at the cursor, its language loaded. */
async function open(name: string, text: string) {
  const parent = document.createElement('div');
  document.body.append(parent);
  const at = text.indexOf('|');
  const file = createFileEditor(parent, { text: text.slice(0, at) + text.slice(at + 1), name });
  made.push(file);
  const view = EditorView.findFromDOM(parent)!;
  view.dispatch({ selection: { anchor: at } });
  await vi.waitFor(() => expect(ensureSyntaxTree(view.state, at)!.type.name).not.toBe(''));
  return view;
}

const press = (view: EditorView, key = 'Tab', shiftKey = false) =>
  view.contentDOM.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      code: key,
      keyCode: key === 'Tab' ? 9 : 27,
      shiftKey,
      bubbles: true,
      cancelable: true,
    }),
  );
const type = (view: EditorView, text: string) =>
  view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' });

beforeEach(async () => {
  resetEmmetForTests();
  await loadEmmet();
});

afterEach(() => {
  made.splice(0).forEach(e => e.dispose());
  document.body.innerHTML = '';
  resetEmmetTabForTests();
  vi.useRealTimers();
});

describe('Tab in a file', () => {
  it('expands, goes from field to field, then indents again', async () => {
    const view = await open('a.html', 'ul>li*3|');
    press(view);
    expect(marked(view.state)).toBe('<ul>\n  <li>|</li>\n  <li></li>\n  <li></li>\n</ul>');
    type(view, 'Io');
    press(view);
    expect(marked(view.state)).toContain('<li>Io</li>\n  <li>|</li>');
    press(view, 'Tab', true);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe('Io');
    press(view);
    press(view);
    // Past the last field, after nothing to expand, Tab indents the line.
    press(view);
    expect(view.state.doc.line(4).text).toBe('    <li></li>');
  });

  it('leaves the fields on Escape', async () => {
    const view = await open('a.html', 'ul>li*3|');
    press(view);
    press(view, 'Escape');
    press(view);
    expect(view.state.doc.line(2).text).toBe('    <li></li>');
    expect(view.state.doc.line(3).text).toBe('  <li></li>');
  });

  it('takes one undo back to the abbreviation', async () => {
    const view = await open('a.html', '|');
    type(view, 'ul>li*2');
    press(view);
    undo(view);
    expect(view.state.doc.toString()).toBe('ul>li*2');
  });

  it.each([
    ['a.html', 'hello|', '  hello'],
    ['a.ts', 'const x = a.b|;', '    const x = a.b;'],
    ['a.css', '.a { margin: m10| }', '    .a { margin: m10 }'],
  ])('indents as before in %s: %j', async (name, text, indented) => {
    const view = await open(name, text);
    press(view);
    expect(view.state.doc.toString().replace(/^ +/, '  ')).toBe(indented.replace(/^ +/, '  '));
    expect(view.state.doc.toString()).toMatch(/^ {2}/);
  });

  it('gives way to the open completion list', async () => {
    const view = await open('a.html', '<p>ul|</p>');
    view.dispatch({
      effects: StateEffect.appendConfig.of(
        autocompletion({
          override: [c => ({ from: c.pos - 2, options: [{ label: 'ulna' }] })],
          interactionDelay: 0,
        }),
      ),
    });
    startCompletion(view);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe('active'));
    press(view);
    expect(view.state.doc.toString()).not.toContain('<ul>');
  });

  it.each([
    ['several cursors', [EditorSelection.cursor(2), EditorSelection.cursor(5)]],
    ['a selection', [EditorSelection.range(0, 2)]],
  ])('leaves %s to indent', async (_, ranges) => {
    const view = await open('a.html', 'ul\nol|');
    view.dispatch({ selection: EditorSelection.create(ranges) });
    press(view);
    expect(view.state.doc.toString()).not.toContain('<');
  });

  it('goes to the next field before expanding what was typed in one', async () => {
    const view = await open('a.html', 'ul>li*2|');
    press(view);
    type(view, 'em');
    press(view);
    expect(marked(view.state)).toContain('<li>em</li>\n  <li>|</li>');
  });

  it('leaves what is typed after an expansion its own undo step', async () => {
    const view = await open('a.html', '|');
    type(view, 'ul>li*2');
    press(view);
    type(view, 'Io');
    undo(view);
    expect(view.state.doc.toString()).toContain('<li></li>');
  });

  it('leaves JSX’s code alone, where only the command expands', async () => {
    const view = await open('a.tsx', 'return (\n  div.a|\n)');
    press(view);
    expect(view.state.doc.toString()).not.toContain('<');
  });

  it('does nothing of Emmet’s with the switch off', async () => {
    setEmmetTabEnabled(false);
    const view = await open('a.html', 'ul|');
    press(view);
    expect(view.state.doc.toString()).toBe('  ul');
    setEmmetTabEnabled(true);
    view.dispatch({ changes: { from: 0, to: 2 }, selection: { anchor: 2 } });
    press(view);
    expect(marked(view.state)).toBe('<ul>|</ul>');
  });

  it('indents a read-only file’s nothing: the key does not edit', async () => {
    const view = await open('a.html', 'ul|');
    made[made.length - 1]!.setReadOnly(true);
    press(view);
    expect(view.state.doc.toString()).toBe('ul');
  });
});

describe('the library', () => {
  it('isn’t fetched with the switch off', async () => {
    setEmmetTabEnabled(false);
    const load = vi.fn(() => import('./expand'));
    resetEmmetForTests(load);
    const view = await open('a.html', '|');
    type(view, 'ul');
    press(view);
    expect(load).not.toHaveBeenCalled();
  });

  it('is fetched once the cursor is somewhere to expand', async () => {
    const load = vi.fn(() => import('./expand'));
    resetEmmetForTests(load);
    const code = await open('a.ts', 'const x = 1|');
    type(code, '2');
    expect(load).not.toHaveBeenCalled();
    const html = await open('a.html', '|');
    type(html, 'ul');
    expect(load).toHaveBeenCalledOnce();
  });

  it('holds no Tab after a space, even before it is there', async () => {
    resetEmmetForTests(() => new Promise(() => {}));
    const view = await open('a.html', 'ul |');
    press(view);
    expect(view.state.doc.toString()).toBe('  ul ');
  });

  it('expands when it arrives after the first Tab', async () => {
    resetEmmetForTests(() => new Promise(r => setTimeout(() => r(import('./expand')), 20)));
    const view = await open('a.html', 'ul|');
    press(view);
    expect(view.state.doc.toString()).toBe('ul');
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('<ul></ul>'));
  });

  it('indents when what arrives finds no abbreviation', async () => {
    resetEmmetForTests(() => new Promise(r => setTimeout(() => r(import('./expand')), 20)));
    const view = await open('a.html', 'hello|');
    press(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('  hello'));
  });

  it('drops the Tab when the text changed meanwhile', async () => {
    let arrive!: () => void;
    const arrived = new Promise<void>(r => (arrive = r));
    resetEmmetForTests(() => arrived.then(() => import('./expand')));
    const view = await open('a.html', 'ul|');
    press(view);
    type(view, 'x');
    arrive();
    await loadEmmet();
    await new Promise(r => setTimeout(r, 0));
    expect(view.state.doc.toString()).toBe('ulx');
  });

  it('does what Tab did when the library takes too long', async () => {
    resetEmmetForTests(() => new Promise(() => {}));
    const view = await open('a.html', 'ul|');
    vi.useFakeTimers();
    press(view);
    await vi.advanceTimersByTimeAsync(LOAD_WAIT_MS - 1);
    expect(view.state.doc.toString()).toBe('ul');
    await vi.advanceTimersByTimeAsync(1);
    expect(view.state.doc.toString()).toBe('  ul');
  });

  it('drops the Tab when the cursor moved meanwhile', async () => {
    let arrive!: () => void;
    const arrived = new Promise<void>(r => (arrive = r));
    resetEmmetForTests(() => arrived.then(() => import('./expand')));
    const view = await open('a.html', 'ul|');
    press(view);
    view.dispatch({ selection: { anchor: 0 } });
    arrive();
    await loadEmmet();
    await new Promise(r => setTimeout(r, 0));
    expect(view.state.doc.toString()).toBe('ul');
  });

  it('indents when it can’t be loaded, and asks again the next time', async () => {
    const load = vi
      .fn<() => Promise<typeof import('./expand')>>()
      .mockRejectedValueOnce(new Error('gone'))
      .mockImplementation(() => import('./expand'));
    resetEmmetForTests(load);
    const view = await open('a.html', 'ul|');
    press(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('  ul'));
    press(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain('<ul>'));
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('a document that can’t be edited any more after a wait', () => {
  type Edit = (view: EditorView, notify: () => void, canEdit?: () => boolean) => unknown;
  const edits: [string, string, Edit][] = [
    ['Tab', 'ul|', (view, _, canEdit) => emmetTab(view, () => type(view, 'x'), canEdit)],
    ['Expand', 'ul|', (view, notify, canEdit) => expandAbbreviationIn(view, notify, canEdit)],
    [
      'Wrap',
      '<p>x|</p>',
      (view, notify, canEdit) =>
        wrapWithAbbreviationIn(
          view,
          notify,
          canEdit ? { given: 'div', canEdit } : { given: 'div' },
        ),
    ],
  ];

  it.each(
    edits.flatMap(([name, text, edit]) =>
      ['read-only', 'refused by its owner'].map(why => [name, why, text, edit] as const),
    ),
  )('is left alone by %s: %s', async (_, why, text, edit) => {
    let arrive!: () => void;
    const arrived = new Promise<void>(r => (arrive = r));
    resetEmmetForTests(() => arrived.then(() => import('./expand')));
    const view = await open('a.html', text);
    const before = view.state.doc.toString();
    let canEdit = true;
    const done = edit(view, vi.fn(), why === 'read-only' ? undefined : () => canEdit);
    if (why === 'read-only') made[made.length - 1]!.setReadOnly(true);
    else canEdit = false;
    arrive();
    await loadEmmet();
    await done;
    await new Promise(r => setTimeout(r, 0));
    expect(view.state.doc.toString()).toBe(before);
  });
});

describe('the commands', () => {
  it('wraps whole lines selected, their indentation and last newline aside', async () => {
    const view = await open('a.html', '<div>\n|  <p>a</p>\n  <p>b</p>\n</div>');
    view.dispatch({ selection: { anchor: 6, head: view.state.doc.line(4).from } });
    expect(await wrapWithAbbreviationIn(view, vi.fn(), { given: 'section' })).toBe(true);
    expect(view.state.doc.toString()).toBe(
      '<div>\n  <section>\n    <p>a</p>\n    <p>b</p>\n  </section>\n</div>',
    );
  });

  it('expands where JSX could be written, which Tab leaves alone', async () => {
    const view = await open('a.tsx', 'return (\n  div.a|\n)');
    const notify = vi.fn();
    expect(await expandAbbreviationIn(view, notify)).toBe(true);
    expect(view.state.doc.toString()).toBe('return (\n  <div className="a"></div>\n)');
    expect(notify).not.toHaveBeenCalled();
  });

  it('says when there is nothing to expand', async () => {
    const view = await open('a.ts', 'const x = a.b|');
    const notify = vi.fn();
    expect(await expandAbbreviationIn(view, notify)).toBe(false);
    expect(notify).toHaveBeenCalledWith(NOTHING);
  });

  it('wraps the line, asking for the abbreviation', async () => {
    const view = await open('a.html', '  <p>x|</p>\n');
    const done = wrapWithAbbreviationIn(view, vi.fn());
    const input = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('.rename-prompt input');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(document.querySelector('.rename-prompt label')!.textContent).toBe('Abbreviation');
    input.value = 'div.a';
    input.form!.requestSubmit();
    expect(await done).toBe(true);
    expect(view.state.doc.toString()).toBe('  <div class="a"><p>x</p></div>\n');
    undo(view);
    expect(view.state.doc.toString()).toBe('  <p>x</p>\n');
  });

  it.each([
    ['left to right', 0, 4],
    ['right to left', 4, 0],
  ])('refuses to expand over text selected %s', async (_, anchor, head) => {
    const view = await open('a.html', 'ultext|');
    view.dispatch({ changes: { from: 0, to: 6, insert: 'ultext' } });
    view.dispatch({ selection: { anchor: anchor ? anchor + 2 : 2, head: head ? head + 2 : 2 } });
    const notify = vi.fn();
    expect(await expandAbbreviationIn(view, notify)).toBe(false);
    expect(view.state.doc.toString()).toBe('ultext');
    expect(notify).toHaveBeenCalledWith(NOTHING);
  });

  it('expands nothing once the text has changed while loading', async () => {
    let arrive!: () => void;
    const arrived = new Promise<void>(r => (arrive = r));
    resetEmmetForTests(() => arrived.then(() => import('./expand')));
    const view = await open('a.html', 'ul|\n');
    const done = expandAbbreviationIn(view, vi.fn());
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'x' } });
    arrive();
    expect(await done).toBe(false);
    expect(view.state.doc.toString()).toBe('ul\nx');
  });

  it('says when the library can’t be loaded', async () => {
    resetEmmetForTests(() => Promise.reject(new Error('gone')));
    const view = await open('a.html', 'ul|');
    const notify = vi.fn();
    expect(await expandAbbreviationIn(view, notify)).toBe(false);
    expect(await wrapWithAbbreviationIn(view, notify, { given: 'div' })).toBe(false);
    expect(notify.mock.calls).toEqual([['Couldn’t load Emmet.'], ['Couldn’t load Emmet.']]);
    expect(view.state.doc.toString()).toBe('ul');
  });

  it('says when Emmet can’t wrap with what was typed', async () => {
    const view = await open('a.html', '<p>x|</p>');
    const notify = vi.fn();
    expect(await wrapWithAbbreviationIn(view, notify, { given: 'li)' })).toBe(false);
    expect(notify).toHaveBeenCalledWith('Emmet can’t wrap with “li)”.');
  });

  it('says to select whole elements when the ends are apart', async () => {
    const view = await open('a.html', '<div>|<p>a</p></div><p>b</p>|');
    view.dispatch({ selection: { anchor: 5, head: view.state.doc.length } });
    const notify = vi.fn();
    expect(await wrapWithAbbreviationIn(view, notify, { given: 'div' })).toBe(false);
    expect(notify).toHaveBeenCalledWith('Select whole elements, or text, in one element.');
  });

  it('edits nothing that is read-only', async () => {
    const view = await open('a.html', 'ul|');
    made[made.length - 1]!.setReadOnly(true);
    const notify = vi.fn();
    expect(await expandAbbreviationIn(view, notify)).toBe(false);
    expect(await wrapWithAbbreviationIn(view, notify, { given: 'div' })).toBe(false);
    expect(view.state.doc.toString()).toBe('ul');
  });

  it('expands no CSS value', async () => {
    const view = await open('a.css', '.a { margin: m10| }');
    const notify = vi.fn();
    expect(await expandAbbreviationIn(view, notify)).toBe(false);
    expect(view.state.doc.toString()).toBe('.a { margin: m10 }');
  });

  it('wraps nothing once the text has changed', async () => {
    const view = await open('a.html', '<p>x|</p>');
    const notify = vi.fn();
    const done = wrapWithAbbreviationIn(view, notify, { given: 'div' });
    type(view, 'y');
    expect(await done).toBe(false);
    expect(view.state.doc.toString()).toBe('<p>xy</p>');
    expect(notify).toHaveBeenCalledWith('The text changed meanwhile, so nothing was wrapped.');
  });

  it('wraps nothing in code', async () => {
    const view = await open('a.ts', 'const x| = 1;');
    const notify = vi.fn();
    expect(await wrapWithAbbreviationIn(view, notify, { given: 'div' })).toBe(false);
    expect(notify).toHaveBeenCalledWith('Only HTML and JSX can be wrapped.');
  });
});
