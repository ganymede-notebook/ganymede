import type { Contents } from '@jupyterlab/services';
import { describe, expect, it } from 'vitest';
import { memoryBrowserContents } from '../test/browser-drive';
import { copyExamples } from './examples';
import { fileActions } from './file-actions';

const notebook = (source: string) => ({
  cells: [{ cell_type: 'markdown', metadata: {}, source }],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5,
});

const saveNotebook = (contents: Contents.IManager, path: string, source: string) =>
  contents.save(path, { type: 'notebook', format: 'json', content: notebook(source) });

const saveText = (contents: Contents.IManager, path: string, text: string) =>
  contents.save(path, { type: 'file', format: 'text', content: text });

const makeFolder = async (contents: Contents.IManager, name: string) => {
  await contents.save(name, { type: 'directory' });
};

const read = async (contents: Contents.IManager, path: string) =>
  (await contents.get(path, { content: true })).content;

const names = async (contents: Contents.IManager, dir: string): Promise<string[]> =>
  (await read(contents, dir)).map((m: Contents.IModel) => m.name).sort();

const source = async (contents: Contents.IManager, path: string) =>
  (await read(contents, path)).cells[0].source;

const newFolder = (contents: Contents.IManager, dir: string) =>
  fileActions({ contents, setOpenPath: () => {} }).newFolder(dir);

describe('new untitled items in browser storage (#1603)', () => {
  it('keeps notebooks that have the untitled names', async () => {
    const contents = await memoryBrowserContents('drive-notebook');
    await saveNotebook(contents, 'Untitled.ipynb', 'zero');
    await saveNotebook(contents, 'Untitled1.ipynb', 'one');

    const made = await contents.newUntitled({ type: 'notebook', path: '' });

    expect(made.path).toBe('Untitled2.ipynb');
    expect(await read(contents, made.path)).toMatchObject({ cells: [] });
    expect(await source(contents, 'Untitled.ipynb')).toBe('zero');
    expect(await source(contents, 'Untitled1.ipynb')).toBe('one');
  });

  it('keeps a notebook that has the first untitled name', async () => {
    const contents = await memoryBrowserContents('drive-notebook-first');
    await saveNotebook(contents, 'Untitled.ipynb', 'mine');

    // No type: the drive makes a notebook.
    const made = await contents.newUntitled({ path: '' });

    expect(made.path).toBe('Untitled1.ipynb');
    expect(await read(contents, made.path)).toMatchObject({ cells: [] });
    expect(await source(contents, 'Untitled.ipynb')).toBe('mine');
  });

  it('keeps a notebook in a subfolder', async () => {
    const contents = await memoryBrowserContents('drive-subfolder');
    await makeFolder(contents, 'moons');
    await saveNotebook(contents, 'moons/Untitled.ipynb', 'Io');

    const made = await contents.newUntitled({ type: 'notebook', path: 'moons' });

    expect(made.path).toBe('moons/Untitled1.ipynb');
    expect(await source(contents, 'moons/Untitled.ipynb')).toBe('Io');
  });

  it('New Folder keeps a folder and what is in it', async () => {
    const contents = await memoryBrowserContents('drive-folder');
    await makeFolder(contents, 'Untitled Folder');
    await saveText(contents, 'Untitled Folder/notes.txt', 'mine');

    expect(await newFolder(contents, '')).toBe('Untitled Folder1');

    expect(await names(contents, 'Untitled Folder')).toEqual(['notes.txt']);
    expect(await read(contents, 'Untitled Folder/notes.txt')).toBe('mine');
    expect(await names(contents, 'Untitled Folder1')).toEqual([]);
  });

  it('New Folder keeps a file that has the name', async () => {
    const contents = await memoryBrowserContents('drive-folder-file');
    await saveText(contents, 'Untitled Folder', 'mine');

    expect(await newFolder(contents, '')).toBe('Untitled Folder1');

    expect(await read(contents, 'Untitled Folder')).toBe('mine');
  });

  it('the examples leave a folder named Untitled Folder alone', async () => {
    const contents = await memoryBrowserContents('drive-examples');
    await makeFolder(contents, 'Untitled Folder');
    await saveText(contents, 'Untitled Folder/notes.txt', 'mine');

    await copyExamples(contents, '');

    expect(await names(contents, '')).toEqual(['Examples', 'Untitled Folder']);
    expect(await names(contents, 'Untitled Folder')).toEqual(['notes.txt']);
    expect(await read(contents, 'Untitled Folder/notes.txt')).toBe('mine');
    expect(await names(contents, 'Examples')).not.toContain('notes.txt');
  });

  it.each(['txt', '.txt'])('keeps a text file with the ext %s', async ext => {
    const contents = await memoryBrowserContents(`drive-file-${ext}`);
    await saveText(contents, 'untitled.txt', 'mine');

    const made = await contents.newUntitled({ type: 'file', path: '', ext });

    expect(made.path).toBe('untitled1.txt');
    expect(await read(contents, 'untitled.txt')).toBe('mine');
  });

  it('keeps a file without an extension, in the top folder by default', async () => {
    const contents = await memoryBrowserContents('drive-file-bare');
    await saveText(contents, 'untitled', 'mine');

    expect((await contents.newUntitled({ type: 'file' })).path).toBe('untitled1');

    expect(await read(contents, 'untitled')).toBe('mine');
  });

  it('counts up, and does not reuse a deleted name', async () => {
    const contents = await memoryBrowserContents('drive-counter');
    const next = async () => (await contents.newUntitled({ type: 'notebook', path: '' })).path;

    expect(await next()).toBe('Untitled.ipynb');
    expect(await next()).toBe('Untitled1.ipynb');
    await contents.delete('Untitled1.ipynb');
    expect(await next()).toBe('Untitled2.ipynb');
  });

  it('gives two calls at once different names', async () => {
    const contents = await memoryBrowserContents('drive-at-once');
    await saveNotebook(contents, 'Untitled.ipynb', 'mine');

    const made = await Promise.all([
      contents.newUntitled({ type: 'notebook', path: '' }),
      contents.newUntitled({ type: 'notebook', path: '' }),
    ]);

    expect(made.map(m => m.path).sort()).toEqual(['Untitled1.ipynb', 'Untitled2.ipynb']);
    expect(await names(contents, '')).toEqual([
      'Untitled.ipynb',
      'Untitled1.ipynb',
      'Untitled2.ipynb',
    ]);
  });

  it('runs the next call after one that failed', async () => {
    const contents = await memoryBrowserContents('drive-failed');

    const failed = contents.newUntitled({ type: 'notebook', path: 'missing' });
    const made = contents.newUntitled({ type: 'notebook', path: '' });

    await expect(failed).rejects.toThrow('Directory does not exist');
    expect((await made).path).toMatch(/^Untitled\d*\.ipynb$/);
  });
});
