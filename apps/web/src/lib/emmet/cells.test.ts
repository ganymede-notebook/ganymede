// Emmet's Tab in a notebook's cells (#1526): ahead of JupyterLab's commands,
// which keep every other Tab (#1454), with fields and Yjs's undo.
import '../../test/notebook-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type { Notebook } from '@jupyterlab/notebook';
import type { Contents } from '@jupyterlab/services';
import { Signal } from '@lumino/signaling';
import type { IDisposable } from '@lumino/disposable';

globalThis.requestIdleCallback ??= ((cb: () => void) =>
  setTimeout(cb, 0)) as unknown as typeof requestIdleCallback;
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
Element.prototype.scrollTo ??= () => {};

const { attachEditing, createCommands, createNotebook, createRendermime } =
  await import('../jupyterlab');
const { NotebookModel } = await import('@jupyterlab/notebook');
const { Widget } = await import('@lumino/widgets');
const { ensureSyntaxTree, language } = await import('@codemirror/language');
const { loadEmmet, resetEmmetForTests } = await import('./tab');
const { resetEmmetTabForTests, setEmmetTabEnabled } = await import('./settings');

let notebook: Notebook;
let editing: IDisposable;
let holder: HTMLDivElement;
let commands: ReturnType<typeof createCommands>;
let canEdit: boolean;
let ensureKernel: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
const onKey = (e: KeyboardEvent) => commands.processKeydownEvent(e);

beforeEach(async () => {
  resetEmmetForTests();
  await loadEmmet();
  canEdit = true;
  const owner = {};
  const session = {
    session: { kernel: null },
    sessionChanged: new Signal(owner),
    kernelChanged: new Signal(owner),
  } as unknown as ISessionContext;
  const rendermime = createRendermime('', {} as Contents.IManager);
  notebook = createNotebook(rendermime);
  const model = new NotebookModel();
  model.fromJSON({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { language_info: { name: 'python' } },
    cells: [
      {
        cell_type: 'code',
        id: 'a',
        source: '',
        metadata: {},
        outputs: [],
        execution_count: null,
      },
    ],
  });
  notebook.model = model;
  holder = document.createElement('div');
  document.body.append(holder);
  Widget.attach(notebook, holder);
  notebook.activeCellIndex = 0;
  commands = createCommands(notebook, session);
  ensureKernel = vi.fn(async () => false);
  editing = attachEditing(notebook, session, rendermime, commands, {
    canEdit: () => canEdit,
    ensureKernel,
  });
  // As NotebookPane binds them: after `attachEditing`.
  document.addEventListener('keydown', onKey, true);
  notebook.mode = 'edit';
  notebook.node.classList.replace('jp-mod-commandMode', 'jp-mod-editMode');
});

afterEach(() => {
  document.removeEventListener('keydown', onKey, true);
  editing.dispose();
  const model = notebook.model;
  notebook.dispose();
  model?.dispose();
  holder.remove();
  resetEmmetTabForTests();
});

const view = () => (notebook.activeCell!.editor as CodeMirrorEditor).editor;
const source = () => notebook.activeCell!.model.sharedModel.getSource();
const cursor = () => view().state.selection.main.head;

/** Type `marked`, the cursor at `|`, as a person does: its own undo step. */
async function type(marked: string) {
  const at = marked.indexOf('|');
  view().dispatch({
    changes: { from: 0, to: view().state.doc.length, insert: marked.replaceAll('|', '') },
    selection: { anchor: at },
    userEvent: 'input.type',
  });
  await vi.waitFor(() => expect(view().state.facet(language)?.name).toBeTruthy());
  ensureSyntaxTree(view().state, at, 5000);
}

function press(key = 'Tab', shiftKey = false) {
  view().contentDOM.focus();
  const event = new KeyboardEvent('keydown', {
    key,
    code: key,
    keyCode: key === 'Tab' ? 9 : 27,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  view().contentDOM.dispatchEvent(event);
  return event;
}

const HTML = '%%html\n';

describe('Tab in a cell', () => {
  it('expands, and starts no kernel', async () => {
    await type(`${HTML}ul>li*2|`);
    press();
    expect(source()).toBe(`${HTML}<ul>\n    <li></li>\n    <li></li>\n</ul>`);
    expect(cursor()).toBe(source().indexOf('</li>'));
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it('goes between the fields, not to the kernel or a new indent', async () => {
    await type(`${HTML}ul>li*3|`);
    press();
    press();
    expect(cursor()).toBe(source().indexOf('</li>', source().indexOf('</li>') + 1));
    press('Tab', true);
    expect(cursor()).toBe(source().indexOf('</li>'));
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it('leaves the fields on Escape, and the cell only on the next', async () => {
    await type(`${HTML}ul>li*2|`);
    press();
    press('Escape');
    expect(notebook.mode).toBe('edit');
    press('Escape');
    expect(notebook.mode).toBe('command');
  });

  it('takes one undo back to the abbreviation', async () => {
    await type(`${HTML}|`);
    view().dispatch({
      changes: { from: HTML.length, insert: 'ul>li*2' },
      selection: { anchor: HTML.length + 7 },
      userEvent: 'input.type',
    });
    press();
    expect(source()).toContain('<ul>');
    notebook.activeCell!.model.sharedModel.undo();
    expect(source()).toBe(`${HTML}ul>li*2`);
  });

  it('leaves what is typed in a field its own undo step', async () => {
    await type(`${HTML}ul>li*2|`);
    press();
    view().dispatch({ ...view().state.replaceSelection('Io'), userEvent: 'input.type' });
    notebook.activeCell!.model.sharedModel.undo();
    expect(source()).toContain('<li></li>');
  });

  it('keeps a key it takes from the notebook’s commands', async () => {
    const later = vi.fn();
    document.addEventListener('keydown', later, true);
    await type(`${HTML}ul>li*3|`);
    press();
    press();
    press('Escape');
    expect(later).not.toHaveBeenCalled();
    document.removeEventListener('keydown', later, true);
  });

  it('leaves Escape to an open completion list, and keeps the fields', async () => {
    await type(`${HTML}ul>li*2|`);
    press();
    const { host } = notebook.activeCell!.editor!;
    host.classList.add('jp-mod-completer-active');
    press('Escape');
    host.classList.remove('jp-mod-completer-active');
    press();
    expect(cursor()).toBe(source().indexOf('</li>', source().indexOf('</li>') + 1));
  });

  it.each([
    ['Tab', false],
    ['Shift+Tab', true],
  ])('leaves %s to an open completion list, fields or not', async (_, shift) => {
    const later = vi.fn();
    document.addEventListener('keydown', later, true);
    await type(`${HTML}ul>li*3|`);
    press();
    press();
    notebook.activeCell!.editor!.host.classList.add('jp-mod-completer-active');
    later.mockClear();
    press('Tab', shift);
    // Passed on to the list's own handling, not taken for a field.
    expect(later).toHaveBeenCalled();
    document.removeEventListener('keydown', later, true);
  });

  it('leaves a Tab that is composing text alone', async () => {
    await type(`${HTML}ul|`);
    view().contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Tab',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(source()).not.toContain('<ul>');
  });

  it('leaves a Tab from outside the editor’s text alone', async () => {
    await type(`${HTML}ul|`);
    holder.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    );
    expect(source()).toBe(`${HTML}ul`);
  });

  it('has the library fetched once a cell has somewhere to expand', async () => {
    const load = vi.fn(() => import('./expand'));
    resetEmmetForTests(load);
    await type(`${HTML}ul|`);
    expect(load).toHaveBeenCalledOnce();
  });

  it('leaves Tab with a modifier alone', async () => {
    await type(`${HTML}ul|`);
    view().contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true }),
    );
    expect(source()).toBe(`${HTML}ul`);
  });

  it('does nothing in a Markdown cell', () => {
    notebook.model!.sharedModel.insertCell(1, { cell_type: 'markdown', source: '' });
    notebook.activeCellIndex = 1;
    notebook.mode = 'edit';
    view().dispatch({ changes: { from: 0, insert: 'ul' }, selection: { anchor: 2 } });
    press();
    expect(source()).not.toContain('<ul>');
  });

  it('expands in a Python string', async () => {
    await type('HTML("p.a|")');
    press();
    expect(source()).toBe('HTML("<p class=\'a\'></p>")');
  });

  it.each([
    ['code', 'a.b|'],
    ['a word in HTML', `${HTML}hello|`],
  ])('completes as before after %s', async (_, text) => {
    await type(text);
    const before = source();
    press();
    // With no kernel, Tab starts one (#1454).
    await vi.waitFor(() => expect(ensureKernel).toHaveBeenCalled());
    expect(source()).toBe(before);
  });

  it('indents at a line’s start as before', async () => {
    await type(`${HTML}|`);
    press();
    expect(source()).toBe(`${HTML}    `);
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it('leaves the Tab to an open completion list', async () => {
    await type(`${HTML}ul|`);
    notebook.activeCell!.editor!.host.classList.add('jp-mod-completer-active');
    press();
    expect(source()).not.toContain('<ul>');
  });

  it.each(['switched off', 'not editable'])('doesn’t expand when %s', async why => {
    if (why === 'switched off') setEmmetTabEnabled(false);
    else canEdit = false;
    await type(`${HTML}ul|`);
    press();
    expect(source()).toBe(`${HTML}ul`);
  });

  it('leaves a notebook that stopped being editable while the library loaded', async () => {
    let arrive!: () => void;
    const arrived = new Promise<void>(r => (arrive = r));
    resetEmmetForTests(() => arrived.then(() => import('./expand')));
    await type(`${HTML}ul|`);
    press();
    canEdit = false;
    arrive();
    await loadEmmet();
    await new Promise(r => setTimeout(r, 0));
    expect(source()).toBe(`${HTML}ul`);
  });

  it('completes when the library can’t be loaded', async () => {
    resetEmmetForTests(() => Promise.reject(new Error('gone')));
    await type(`${HTML}ul|`);
    press();
    await vi.waitFor(() => expect(ensureKernel).toHaveBeenCalled());
    expect(source()).toBe(`${HTML}ul`);
  });
});
