// The text editor alone: what it keeps of a file, how it takes a new version,
// its language, indentation and keys (#1488).
import '../test/notebook-env';
import { cursorDocEnd, indentMore, toggleComment, undo, redo } from '@codemirror/commands';
import { ensureSyntaxTree, foldedRanges, indentUnit, language } from '@codemirror/language';
import { EditorSelection, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { searchPanelOpen } from '@codemirror/search';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFileEditor,
  detectIndent,
  joinUndo,
  languageForFile,
  selectsAll,
  type FileEditor,
} from './file-editor';
import { MAX_HIGHLIGHTED_FILE_LENGTH } from './highlight-limits';
import { lateIOSKeysPlugin } from './late-ios-keys';
import { setKeys, resetKeys } from './shortcuts';
import { resetWrapCodeForTests, setWrapCodeEnabled } from './wrap-code';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const made: FileEditor[] = [];
function editor(text: string, name = 'a.txt', more: { readOnly?: boolean } = {}) {
  const parent = document.createElement('div');
  document.body.append(parent);
  const onEdit = vi.fn();
  const onSave = vi.fn();
  const file = createFileEditor(parent, { text, name, onEdit, onSave, ...more });
  made.push(file);
  const view = EditorView.findFromDOM(parent)!;
  const content = view.contentDOM;
  const type = (insert: string, at = view.state.doc.length) =>
    view.dispatch({ changes: { from: at, insert }, userEvent: 'input.type' });
  return { file, view, content, onEdit, onSave, type };
}

afterEach(() => {
  made.splice(0).forEach(e => e.dispose());
  document.body.innerHTML = '';
  resetKeys();
  resetWrapCodeForTests();
});

it('has the late iOS key guard (#1567)', () => {
  expect(editor('a').view.plugin(lateIOSKeysPlugin)).not.toBeNull();
});

describe('what a file keeps', () => {
  it.each([
    ['unix lines', 'a\nb\n'],
    ['Windows lines', 'a\r\nb\r\n'],
    ['old Mac lines', 'a\rb\r'],
    ['mixed lines', 'a\r\nb\nc\rd\r\n'],
    ['no last newline', 'a\nb'],
    ['a byte order mark', '﻿a\r\nb'],
    ['empty', ''],
    ['just a byte order mark', '﻿'],
    ['a tab and trailing spaces', '\ta  \n\n'],
  ])('gives back %s as it was', (_, text) => {
    expect(editor(text).file.text()).toBe(text);
  });

  it('ends new lines as the file does', () => {
    const { file, type } = editor('a\r\nb');
    type('\nc\nd');
    expect(file.text()).toBe('a\r\nb\r\nc\r\nd');
  });

  it('keeps a mixed file’s endings through an edit', () => {
    const { file, view, type } = editor('a\r\nb\nc');
    type('x', 0);
    expect(file.text()).toBe('xa\r\nb\nc');
    // The carriage return is a character of its line, which CodeMirror must not split.
    expect(view.state.lineBreak).toBe('\n');
    expect(view.state.doc.lines).toBe(3);
  });

  it('keeps the byte order mark out of the text being edited', () => {
    const { file, view, type } = editor('﻿a');
    type('x', 0);
    expect(view.state.doc.toString()).toBe('xa');
    expect(file.text()).toBe('﻿xa');
  });
});

describe('a new version from disk', () => {
  it('keeps the cursor with its line and is not an edit', () => {
    const { file, view, onEdit } = editor('one\ntwo\nthree\n');
    view.dispatch({ selection: { anchor: 6 } }); // tw|o
    file.setText('zero\none\ntwo\nthree\n');
    expect(view.state.sliceDoc(0, view.state.selection.main.head)).toBe('zero\none\ntw');
    // Changed above and below: the cursor's line is found in between.
    file.setText('new\nzero\none\ntwo\nnew\n');
    expect(view.state.sliceDoc(0, view.state.selection.main.head)).toBe('new\nzero\none\ntw');
    expect(onEdit).not.toHaveBeenCalled();
    expect(file.text()).toBe('new\nzero\none\ntwo\nnew\n');
  });

  describe.each([
    ['forward', false],
    ['backward', true],
  ])('with a %s selection', (_, backward) => {
    /** `[` and `]` mark the selection in `before`, and what is left of it in `after`. */
    const marks = (text: string) => ({
      text: text.replace(/[[\]]/g, ''),
      from: text.indexOf('['),
      to: text.indexOf(']') - 1,
    });
    it.each([
      ['a line added above', 'one\n[two]\nthree\n', 'one\nnew\n[two]\nthree\n'],
      ['one that starts alike', 'one\n[two]\nthree\n', 'one\ntwin\n[two]\nthree\n'],
      ['a line added below', 'one\n[two]\nthree\n', 'one\n[two]\nnew\nthree\n'],
      ['lines added on both sides', 'one\n[two]\nthree\n', 'one\nnew\n[two]\nmore\nthree\n'],
      ['the lines around it replaced', 'one\n[two]\nthree\n', 'x\n[two]\ny\n'],
      ['the line above removed', 'one\n[two]\nthree\n', '[two]\nthree\n'],
      ['a line added at the top', '[one]\ntwo\n', 'new\n[one]\ntwo\n'],
      ['a line added after a line and its end', 'one\n[two\n]three\n', 'one\n[two\n]new\nthree\n'],
      ['a line added before a line and its end', 'one\n[two\n]three\n', 'one\nnew\n[two\n]three\n'],
      ['a line added between a line end and it', 'one[\ntwo]\nthree\n', 'one\nnew[\ntwo]\nthree\n'],
      ['two lines moved', 'a\n[b\nc]\nd\n', 'x\ny\na\n[b\nc]\nd\n'],
      ['part of a line', 'one\nt[w]o\nthree\n', 'new\none\nt[w]o\nmore\nthree\n'],
      ['the whole file', '[one\ntwo]', 'new\n[one\ntwo]\nmore'],
    ])('keeps just what was selected: %s', (_, before, after) => {
      const old = marks(before);
      const now = marks(after);
      const { file, view } = editor(old.text);
      const ends = backward ? [old.to, old.from] : [old.from, old.to];
      view.dispatch({ selection: { anchor: ends[0]!, head: ends[1]! } });
      file.setText(now.text);
      expect(file.text()).toBe(now.text);
      const { main } = view.state.selection;
      expect([main.from, main.to]).toEqual([now.from, now.to]);
      expect(main.anchor > main.head).toBe(backward);
    });

    // `<` and `>` mark where the cursor is left: a backward selection's, a forward one's.
    it.each([
      ['a line added inside', 'one\n[two\nthree]\n', 'one\n<two\nnew\nthree>\n'],
      ['its line changed', 'one\n[two]\nthree\n', 'one\n<TWO>\nthree\n'],
      ['its line removed', 'one\n[two]\nthree\n', 'one\n<t>hree\n'],
      ['a shorter file', '[aaaaa\nbbb\nc]cc\nddd\n', '<c>cc\nxxx\n'],
      ['an empty file', 'one\n[two]\n', '<>'],
      ['the same characters elsewhere in its line', 'x = [a]\nz\n', '<a = b>\nz\n'],
    ])('keeps only the cursor: %s', (_, before, after) => {
      const old = marks(before);
      const { file, view } = editor(old.text);
      const ends = backward ? [old.to, old.from] : [old.from, old.to];
      view.dispatch({ selection: { anchor: ends[0]!, head: ends[1]! } });
      file.setText(after.replace(/[<>]/g, ''));
      expect(file.text()).toBe(after.replace(/[<>]/g, ''));
      const { main } = view.state.selection;
      expect(main.empty).toBe(true);
      expect(main.head).toBe(backward ? after.indexOf('<') : after.indexOf('>') - 1);
    });
  });

  it('never selects text that wasn’t selected, whatever changed', () => {
    // Every selection of every short file, against every other one.
    const files = ['', 'a', 'a\n', 'ab\na', 'a\nab', '\na\n', 'ab\na\na'];
    for (const before of files) {
      const { file, view } = editor(before);
      for (const after of files) {
        for (let anchor = 0; anchor <= before.length; anchor++) {
          for (let head = 0; head <= before.length; head++) {
            if (head === anchor) continue;
            file.setText(before);
            view.dispatch({ selection: { anchor, head } });
            const selected = view.state.sliceDoc(Math.min(anchor, head), Math.max(anchor, head));
            file.setText(after);
            const { main } = view.state.selection;
            const now = view.state.sliceDoc(main.from, main.to);
            if (file.text() !== after || (now !== '' && now !== selected)) {
              expect.fail(JSON.stringify({ before, after, anchor, head, now }));
            }
          }
        }
      }
    }
  });

  // `|` is the cursor.
  it.each([
    ['above the change', 'a|\n}\nb\n}\nc\n', 'a|\n}\nb\nnew\n}\nc\n'],
    ['on a repeated line below it', 'a\n}\nb\n|}\nc\n', 'a\n}\nnew\n}\nmore\nb\n|}\nc\n'],
    ['at the start of a line pushed down', 'a\n}\n|b\n}\nc\n', 'a\n}\nnew\n|b\n}\nc\n'],
    ['above the change, repeated in it', 'a\n}|\nb\n}\nc\n', 'a\n}|\nx\n}\ny\n'],
    ['on the nearest like it, the last', 'a\n}\nb\n}|\nc\n', 'p\n}\nq\n}|\nr\n'],
    ['on the nearest like it, the first', 'p\n}|\nq\nr\n', 'x\n}|\ny\n}\nz\n'],
    ['its line gone, one like it above', '}\na\n}|\nb\n', '}\na\nx|\nb\n'],
    ['its line gone, one like it below', 'a\n}|\nb\n}\n', 'a\nx|\nb\n}\n'],
    ['its line changed', 'one\ntwo\nth|ree\n', 'one\ntwo\n|THREE\n'],
    ['repeated lines removed', 'a\na\n|a', 'a\na|'],
  ])('keeps a cursor with its own line: %s', (_, before, after) => {
    const { file, view } = editor(before.replaceAll('|', ''));
    view.dispatch({ selection: { anchor: before.indexOf('|') } });
    file.setText(after.replaceAll('|', ''));
    expect(view.state.selection.main.head).toBe(after.indexOf('|'));
  });

  it('keeps several cursors', () => {
    const { file, view } = editor('one\ntwo\nthree\n');
    const at = (n: number) => EditorSelection.cursor(n);
    view.dispatch({ selection: EditorSelection.create([at(1), at(6)], 1) });
    file.setText('zero\none\ntwo\nthree\n');
    expect(view.state.selection.ranges.map(r => r.head)).toEqual([6, 11]);
    expect(view.state.selection.mainIndex).toBe(1);
  });

  it('leaves nothing to undo on lines the new version didn’t change', () => {
    const { file, view, type } = editor('one\ntwo\n');
    type('mine ', 0);
    file.setText('mine one\nTWO\n');
    expect(undo(view)).toBe(false);
    expect(file.text()).toBe('mine one\nTWO\n');
  });

  it('is not undone, nor is anything before it', () => {
    const { file, view, type } = editor('one\n');
    type('mine', 0);
    file.setText('theirs\n');
    expect(undo(view)).toBe(false);
    expect(redo(view)).toBe(false);
    expect(file.text()).toBe('theirs\n');
    // Edits after it undo back to it.
    type('x', 0);
    expect(undo(view)).toBe(true);
    expect(file.text()).toBe('theirs\n');
  });

  it('takes the new version’s line endings', () => {
    const { file, view, type } = editor('a\nb');
    file.setText('a\r\nb\nc');
    expect(file.text()).toBe('a\r\nb\nc');
    expect(view.state.lineBreak).toBe('\n');
    file.setText('a\r\nb');
    type('\nc');
    expect(file.text()).toBe('a\r\nb\r\nc');
  });
});

describe('language and indentation', () => {
  it.each([
    ['a.tsx', 'TSX'],
    ['a.jsx', 'JSX'],
    ['a.mts', 'TypeScript'],
    ['a.cts', 'TypeScript'],
    ['Dockerfile', 'Dockerfile'],
    ['.bashrc', 'Shell'],
    ['.zshrc', 'Shell'],
    ['run.zsh', 'Shell'],
    ['a.jsonc', 'JSON'],
    ['a.geojson', 'JSON'],
    ['a.pyi', 'Python'],
    ['dir.d/A.HTML', 'HTML'],
    ['a.css', 'CSS'],
    ['a.svelte', undefined],
    ['LICENSE', undefined],
    ['.gitignore', undefined],
  ])('knows %s as %s', (name, expected) => {
    expect(languageForFile(name)?.name).toBe(expected);
  });

  it('loads the language by name, and follows a rename', async () => {
    const { file, view } = editor('<p>hi</p>', 'a.html');
    const name = () => view.state.facet(language)?.name;
    await vi.waitFor(() => expect(name()).toBe('html'));
    file.setName('a.py');
    await vi.waitFor(() => expect(name()).toBe('python'));
    file.setName('a.unknown');
    expect(name()).toBeUndefined();
    expect(view.contentDOM.getAttribute('aria-label')).toBe('a.unknown');
  });

  it('takes the indentation of the new name', () => {
    const { file, view } = editor('', 'a.ts');
    expect(view.state.facet(indentUnit)).toBe('  ');
    file.setName('a.py');
    expect(view.state.facet(indentUnit)).toBe('    ');
  });

  it('leaves a very large file plain', async () => {
    const { view } = editor('x'.repeat(MAX_HIGHLIGHTED_FILE_LENGTH + 1), 'a.py');
    const small = editor('x', 'b.py');
    await vi.waitFor(() => expect(small.view.state.facet(language)).toBeTruthy());
    expect(view.state.facet(language)).toBeNull();
  });

  it.each([
    ['if x:\n\ty = 1\n\t\tz\n', 'a.py', '\t'],
    ['a:\n  b:\n    c: 1\n  d: 2\n', 'a.yaml', '  '],
    ['def f():\n    if x:\n        pass\n', 'a.py', '    '],
    ['/**\n * doc\n */\nfunction f() {\n  return 1;\n}\n', 'a.js', '  '],
    ['x = [\n        1]\n', 'a.py', '    '],
    ['', 'a.py', '    '],
    ['', 'a.ts', '  '],
    ['', 'Makefile', '\t'],
    ['', 'main.go', '\t'],
    ['', 'notes', '    '],
  ])('reads the indentation of %j (%s)', (text, name, unit) => {
    expect(detectIndent(text, name)).toBe(unit);
  });

  it('indents with what the file uses', () => {
    const { file, view } = editor('a:\n  b: 1\nc', 'a.yaml');
    expect(view.state.facet(indentUnit)).toBe('  ');
    cursorDocEnd(view);
    indentMore(view);
    expect(file.text()).toBe('a:\n  b: 1\n  c');
  });
});

describe('keys and settings', () => {
  const press = (el: Element, key: string, more: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      key,
      code: `Key${key.toUpperCase()}`,
      keyCode: key.toUpperCase().charCodeAt(0),
      bubbles: true,
      cancelable: true,
      ...more,
    });
    el.dispatchEvent(event);
    return event;
  };

  it('saves and finds on the shortcuts table’s keys', () => {
    const { view, content, onSave } = editor('a');
    expect(press(content, 's', { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(1);
    press(content, 'f', { ctrlKey: true });
    expect(searchPanelOpen(view.state)).toBe(true);
  });

  it('takes the cursor from the tap that gives it the focus, and from no later one', () => {
    const { view, content } = editor('alpha\nbeta');
    const cursorAt = (offset: number) =>
      document
        .getSelection()!
        .collapse(content.querySelectorAll('.cm-line')[1]!.firstChild, offset);
    const focused = vi.spyOn(view, 'hasFocus', 'get');
    const tap = (offset: number, hadFocus: boolean) => {
      focused.mockReturnValue(hadFocus);
      content.dispatchEvent(
        Object.assign(new Event('touchstart', { bubbles: true }), {
          touches: [{}],
          targetTouches: [{}],
        }),
      );
      cursorAt(offset);
      content.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return view.state.selection.main.head;
    };
    expect(tap(4, false)).toBe(10);
    view.dispatch({ selection: { anchor: 2 } });
    expect(tap(1, true)).toBe(2);
  });

  it('takes what is typed in the find and replace fields as it is', () => {
    const { view, file } = editor('foo');
    file.find();
    for (const name of ['search', 'replace']) {
      const field = view.dom.querySelector(`input[name="${name}"]`)!;
      expect(field.getAttribute('autocapitalize')).toBe('off');
      expect(field.getAttribute('autocorrect')).toBe('off');
    }
  });

  it('finds next and previous with the focus in the find field', () => {
    const { view, file } = editor('foo foo foo');
    file.find();
    const field = view.dom.querySelector<HTMLInputElement>('input[name="search"]')!;
    field.value = 'foo';
    field.dispatchEvent(new Event('change'));
    const at = () => view.state.selection.main.from;
    const g = (more: KeyboardEventInit) => press(field, 'g', { ctrlKey: true, ...more });
    const f3 = (more: KeyboardEventInit = {}) =>
      press(field, 'F3', { code: 'F3', keyCode: 114, ...more });
    for (const [event, from] of [
      [() => g({}), 0],
      [() => g({}), 4],
      [() => g({ shiftKey: true }), 0],
      [() => f3(), 4],
      [() => f3({ shiftKey: true }), 0],
    ] as const) {
      expect(event().defaultPrevented).toBe(true);
      expect(at()).toBe(from);
    }
  });

  it('redoes with Shift where the key comes as a small z', () => {
    const { view, content, type } = editor('');
    type('one');
    press(content, 'z', { ctrlKey: true });
    expect(view.state.doc.toString()).toBe('');
    press(content, 'z', { ctrlKey: true, shiftKey: true });
    expect(view.state.doc.toString()).toBe('one');
  });

  it('finds next and previous in the text, and undoes, on their keys', () => {
    const { view, content, file, type } = editor('foo foo');
    file.find();
    const field = view.dom.querySelector<HTMLInputElement>('input[name="search"]')!;
    field.value = 'foo';
    field.dispatchEvent(new Event('change'));
    press(content, 'g', { ctrlKey: true });
    press(content, 'g', { ctrlKey: true });
    expect(view.state.selection.main.from).toBe(4);
    press(content, 'g', { ctrlKey: true, shiftKey: true });
    expect(view.state.selection.main.from).toBe(0);
    type('!');
    press(content, 'z', { ctrlKey: true });
    expect(file.text()).toBe('foo foo');
  });

  it('takes several cursors, folds, and reindents as you type', async () => {
    const { view } = editor('ab\ncd');
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(3)]),
    });
    expect(view.state.selection.ranges).toHaveLength(2);

    const js = editor('function f() {\n  return 1;\n  ', 'a.js');
    await vi.waitFor(() => expect(js.view.state.facet(language)?.name).toBe('javascript'));
    js.view.dispatch({
      changes: { from: js.view.state.doc.length, insert: '}' },
      selection: { anchor: js.view.state.doc.length + 1 },
      userEvent: 'input.type',
    });
    expect(js.file.text()).toBe('function f() {\n  return 1;\n}');
    ensureSyntaxTree(js.view.state, js.view.state.doc.length, 5000);
    js.view.dispatch({ selection: { anchor: 14 } });
    press(js.content, '{', { code: 'BracketLeft', keyCode: 219, ctrlKey: true, shiftKey: true });
    expect(foldedRanges(js.view.state).size).toBe(1);
  });

  it('closes a bracket as it is typed', () => {
    const { view, file } = editor('');
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some(f => f(view, 0, 0, '(', () => view.state.update({})));
    expect(handled).toBe(true);
    expect(file.text()).toBe('()');
  });

  it('follows a rebinding', () => {
    setKeys('find', [['Accel J']]);
    const { view, content } = editor('a');
    press(content, 'f', { ctrlKey: true });
    expect(searchPanelOpen(view.state)).toBe(false);
    press(content, 'j', { ctrlKey: true });
    expect(searchPanelOpen(view.state)).toBe(true);
  });

  it('opens find and replace from the handle', () => {
    const { file, view } = editor('a');
    file.find();
    expect(searchPanelOpen(view.state)).toBe(true);
    expect(view.dom.querySelector('input[name="replace"]')).not.toBeNull();
  });

  it('can’t be edited read-only', () => {
    const { file, view } = editor('a', 'a.txt', { readOnly: true });
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('false');
    // Focusable all the same, for its keys.
    expect(view.contentDOM.getAttribute('tabindex')).toBe('0');
    file.setReadOnly(false);
    expect(view.state.readOnly).toBe(false);
    expect(view.contentDOM.hasAttribute('tabindex')).toBe(false);
  });

  it('wraps lines with the cells’ switch', () => {
    const { view } = editor('a', 'a.py');
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false);
    setWrapCodeEnabled(true);
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
  });

  it('wraps prose whatever the switch says, and follows a rename', () => {
    const { file, view } = editor('a', 'notes.md');
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
    file.setName('notes.py');
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false);
  });

  it('leaves dropped files to the app', () => {
    const { file, content } = editor('a');
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', {
      value: { files: [new File(['x'], 'x')], types: ['Files'], getData: () => '' },
    });
    content.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(file.text()).toBe('a');
  });
});

it('still joins a late change to its undo after a new version', () => {
  const { file, view, type } = editor('a\nb\n');
  file.setText('c\nd\n');
  type('e');
  view.dispatch({
    changes: { from: 0, insert: 'f' },
    annotations: [Transaction.time.of(Date.now()), joinUndo.of(true)],
  });
  undo(view);
  expect(view.state.doc.toString()).toBe('c\nd\n');
});

describe('Select All from a menu', () => {
  const shown = { from: 100, to: 200 };

  it('takes the lines in the page for the whole file', () => {
    expect(selectsAll({ from: 100, to: 200 }, shown, 1000)).toBe(true);
    // With the line breaks beside them.
    expect(selectsAll({ from: 99, to: 201 }, shown, 1000)).toBe(true);
    expect(selectsAll({ from: 0, to: 201 }, shown, 1000)).toBe(true);
    expect(selectsAll({ from: 100, to: 1000 }, shown, 1000)).toBe(true);
  });

  it('leaves a smaller selection, a cursor and the whole file', () => {
    expect(selectsAll({ from: 120, to: 200 }, shown, 1000)).toBe(false);
    expect(selectsAll({ from: 100, to: 180 }, shown, 1000)).toBe(false);
    expect(selectsAll({ from: 100, to: 100 }, shown, 1000)).toBe(false);
    expect(selectsAll({ from: 0, to: 1000 }, shown, 1000)).toBe(false);
    // Every line is in the page: what is selected is what was meant.
    expect(selectsAll({ from: 1, to: 1000 }, { from: 0, to: 1000 }, 1000)).toBe(false);
  });
});

// HTML and CSS inside a file's code (#1517): the editor with Toggle Comment
// and closing brackets, which the cells don't have.
describe('HTML embedded in a file', () => {
  /** The editor on `marked`, its language loaded, the cursor at the `|`. */
  async function at(name: string, marked: string) {
    const cursor = marked.indexOf('|');
    const made = editor(marked.slice(0, cursor) + marked.slice(cursor + 1), name);
    const { view } = made;
    await vi.waitFor(() => expect(view.state.facet(language)).not.toBeNull());
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({ selection: { anchor: cursor } });
    return made;
  }

  /** Mod-/, the editor's own key. */
  const comment = (view: EditorView) =>
    view.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '/',
        code: 'Slash',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

  const type = (view: EditorView, text: string) => {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(text));
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some(handler => handler(view, from, to, text, insert));
    if (!handled) view.dispatch(insert());
  };

  it.each([
    ['a template', 'a.ts', 'const a = html`\n  <p>x|</p>\n`;'],
    ['an f-string', 'a.py', 'a = HTML(f"""\n  <p>x|</p>\n""")'],
    ['a %%html file', 'a.py', '%%html\n  <p>x|</p>\n'],
  ])('comments a line of %s as HTML, and back', async (_, name, marked) => {
    const { view, file } = await at(name, marked);
    const before = file.text();
    comment(view);
    expect(file.text()).toBe(before.replace('<p>x</p>', '<!-- <p>x</p> -->'));
    comment(view);
    expect(file.text()).toBe(before);
  });

  it('comments a template’s style sheet as CSS', async () => {
    const { view, file } = await at('a.ts', 'css`\n  p {|}\n`;');
    toggleComment(view);
    expect(file.text()).toBe('css`\n  /* p {} */\n`;');
  });

  // `-->` would land after the quote that ends the string, out of reach of a
  // second Toggle Comment, so such a line is left alone.
  it.each([
    ['the closing backtick', 'a.ts', 'const y = html`\n<p>x</p>\n|`;'],
    ['a tag and the backtick', 'a.ts', 'html`\n  <p>x|</p>`;'],
    ['an indented backtick', 'a.ts', 'html`\n<p>x</p>\n  |`;'],
    ['a hole and the backtick', 'a.ts', 'html`\n${a}<p>x|</p>`;'],
    ['a hole that began above', 'a.ts', 'html`<p>${\n x}</p>|`;'],
    ['closing triple quotes', 'a.py', 'y = HTML("""\n<p>x</p>\n|""")'],
    ['indented triple quotes', 'a.py', 'y = HTML(f"""\n<p>x</p>\n    |""")'],
    ['SQL', 'a.ts', 'sql`select 1\nfrom t|`;'],
  ])('does nothing on %s', async (_, name, marked) => {
    const { view, file } = await at(name, marked);
    const before = file.text();
    const cursor = view.state.selection.main.head;
    // Handled: the key goes no further.
    expect(comment(view)).toBe(false);
    expect(file.text()).toBe(before);
    expect(view.state.selection.main.head).toBe(cursor);
  });

  it.each([
    ['a template', 'a.ts', 'html`\n<p>a</p>\n<p>b</p>\n`;', '<!-- <p>a</p>\n<p>b</p> -->'],
    [
      'a Python string',
      'a.py',
      'HTML("""\n<p>a</p>\n<p>b</p>\n""")',
      '<!-- <p>a</p>\n<p>b</p> -->',
    ],
  ])('comments the other lines of a selection into the end of %s', async (_, name, doc, want) => {
    const { view, file } = await at(name, `|${doc}`);
    const from = doc.indexOf('<p>a');
    // To the quote itself, so its line is selected too.
    view.dispatch({ selection: { anchor: from, head: doc.length } });
    comment(view);
    const commented = doc.replace('<p>a</p>\n<p>b</p>', want);
    expect(file.text()).toBe(commented);
    comment(view);
    expect(file.text()).toBe(doc);
  });

  it('toggles the lines on both sides of one that ends a string', async () => {
    const doc = 'html`\n<p>a</p>\n`;\nconst b = 1;';
    const { view, file } = await at('a.ts', `|${doc}`);
    view.dispatch({ selection: { anchor: doc.indexOf('<p>'), head: doc.length } });
    comment(view);
    expect(file.text()).toBe('html`\n<!-- <p>a</p> -->\n`;\n/* const b = 1; */');
    comment(view);
    expect(file.text()).toBe(doc);
  });

  // The comment holds all of the string, so its last line goes with the rest.
  it.each([
    ['a template', 'a.ts', 'const a = html`\n  <p>x</p>\n`;'],
    ['an SQL template', 'a.ts', 'const a = sql`\n  select 1\n`;'],
    [
      'a function around a template',
      'a.ts',
      'function f() {\n  return html`\n    <p>x</p>\n  `;\n}',
    ],
    ['a Python string', 'a.py', 'a = HTML("""\n<p>x</p>\n""")'],
  ])('comments a whole statement with %s, and back', async (_, name, doc) => {
    const { view, file } = await at(name, `|${doc}\n`);
    const token = name === 'a.py' ? '# ' : '// ';
    view.dispatch({ selection: { anchor: 0, head: doc.length } });
    comment(view);
    expect(file.text()).toBe(doc.replace(/^/gm, token) + '\n');
    comment(view);
    expect(file.text()).toBe(`${doc}\n`);
  });

  it('comments a statement after the end of another’s string, and back', async () => {
    const doc = 'sql`\nselect 1\n`;\nconst b = html`\n<p>x</p>\n`;';
    const { view, file } = await at('a.ts', `|${doc}`);
    view.dispatch({ selection: { anchor: doc.indexOf('select'), head: doc.length } });
    comment(view);
    expect(file.text()).toBe('sql`\n-- select 1\n`;\n// const b = html`\n// <p>x</p>\n// `;');
    comment(view);
    expect(file.text()).toBe(doc);
  });

  it('leaves out the ends of two strings, the second begun where the first ends', async () => {
    const doc = 'const a = html`\n<p>\n`, b = html`\n<q>\n`;';
    const { view, file } = await at('a.ts', `|${doc}`);
    view.dispatch({ selection: { anchor: doc.indexOf('<p>'), head: doc.length } });
    comment(view);
    expect(file.text()).toBe('const a = html`\n<!-- <p> -->\n`, b = html`\n<!-- <q> -->\n`;');
    comment(view);
    expect(file.text()).toBe(doc);
  });

  it('comments an element with a whole template in it as one, and back', async () => {
    const list = '<ul>${xs.map(x => html`\n<li>${x}</li>\n`)}\n</ul>';
    const { view, file } = await at('a.ts', `html\`\n|${list}\n\`;`);
    const from = file.text().indexOf('<ul>');
    view.dispatch({ selection: { anchor: from, head: from + list.length } });
    comment(view);
    expect(file.text()).toBe(`html\`\n<!-- ${list} -->\n\`;`);
    comment(view);
    expect(file.text()).toBe(`html\`\n${list}\n\`;`);
  });

  it('toggles one cursor’s line while another is on a line that ends a string', async () => {
    const { view, file } = await at('a.ts', '|html`\n<p>a</p>\n`;');
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.cursor(file.text().indexOf('<p>')),
        EditorSelection.cursor(file.text().indexOf('`;')),
      ]),
    });
    comment(view);
    expect(file.text()).toBe('html`\n<!-- <p>a</p> -->\n`;');
  });

  it.each([
    ['a plain Python string', 'a.py', 'x = """\na\n|""" + y', 'x = """\na\n# """ + y'],
    // The string opens on the line itself.
    [
      'the line of a whole template',
      'a.ts',
      'x\nconst a = html`<p>|</p>`;',
      'x\n// const a = html`<p></p>`;',
    ],
    ['a string on one line', 'a.ts', '  html`<p>|</p>`;', '  // html`<p></p>`;'],
    ['a string that starts its line', 'a.py', 'HTML("<a>"\n"<b>|")', 'HTML("<a>"\n# "<b>")'],
    ['a line of a %%html file', 'a.py', '%%html\n<p title="|">', '%%html\n<!-- <p title=""> -->'],
    ['an unterminated template', 'a.ts', 'html`\n<p>|', 'html`\n<!-- <p> -->'],
  ])('still comments %s', async (_, name, marked, want) => {
    const { view, file } = await at(name, marked);
    comment(view);
    expect(file.text()).toBe(want);
  });

  it('comments nothing that is read only', async () => {
    const { view, file } = await at('a.ts', 'html`\n<p>a|</p>\n`;');
    file.setReadOnly(true);
    view.dispatch({
      selection: { anchor: file.text().indexOf('<p>'), head: file.text().length },
    });
    comment(view);
    expect(file.text()).toBe('html`\n<p>a</p>\n`;');
  });

  it.each([
    ['beside a hole', 'a.ts', 'html`\n${a}<p>x|</p>\n`;', 'html`\n<!-- ${a}<p>x</p> -->\n`;'],
    ['at a hole', 'a.ts', 'html`\n|${a}<p></p>\n`;', 'html`\n<!-- ${a}<p></p> -->\n`;'],
  ])('comments as HTML %s, and back', async (_, name, marked, want) => {
    const { view, file } = await at(name, marked);
    const before = file.text();
    comment(view);
    expect(file.text()).toBe(want);
    comment(view);
    expect(file.text()).toBe(before);
  });

  it.each([
    ['a template', 'a.ts', 'html`<div|`;', 'html`<div></div>`;'],
    ['an f-string', 'a.py', 'HTML(f"<div|")', 'HTML(f"<div></div>")'],
    ['a %%html file', 'a.py', '%%html\n<div|', '%%html\n<div></div>'],
  ])('closes a tag typed in %s', async (_, name, marked, want) => {
    const { view, file } = await at(name, marked);
    type(view, '>');
    expect(file.text()).toBe(want);
  });
});
