// The text editor alone: what it keeps of a file, how it takes a new version,
// its language, indentation and keys (#1488).
import '../test/notebook-env';
import { cursorDocEnd, indentMore, undo, redo } from '@codemirror/commands';
import { indentUnit, language } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { searchPanelOpen } from '@codemirror/search';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileEditor, detectIndent, languageForFile, type FileEditor } from './file-editor';
import { MAX_HIGHLIGHTED_FILE_LENGTH } from './highlight-limits';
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
    file.setReadOnly(false);
    expect(view.state.readOnly).toBe(false);
  });

  it('wraps lines with the cells’ switch', () => {
    const { view } = editor('a');
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false);
    setWrapCodeEnabled(true);
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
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
