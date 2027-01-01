import type { Contents } from '@jupyterlab/services';
import { describe, expect, it } from 'vitest';
import { textFiles } from '../test/text-files';
import { createTextFile, newFilePath } from './new-file';

const disk = (files: Record<string, string> = {}) => {
  const made = textFiles(files);
  return { ...made, manager: made.contents as unknown as Contents.IManager };
};

describe('newFilePath (#1599)', () => {
  it('takes any extension or none, trimmed, in the folder', () => {
    expect(newFilePath('', '  untitled.txt ')).toBe('untitled.txt');
    expect(newFilePath('moons', 'Makefile')).toBe('moons/Makefile');
    expect(newFilePath('a/b', 'notes.test.ts')).toBe('a/b/notes.test.ts');
    expect(newFilePath('', 'a.json')).toBe('a.json');
  });

  it('is nothing for nothing typed', () => {
    expect(newFilePath('moons', '')).toBeUndefined();
    expect(newFilePath('moons', '   ')).toBeUndefined();
  });

  it.each([
    ['a/b.txt', 'A name can’t contain “/” or “\\”.'],
    ['a\\b.txt', 'A name can’t contain “/” or “\\”.'],
    ['.env', 'A name can’t start with “.”.'],
    ['  .ipynb', 'A name can’t start with “.”.'],
    ['Io.ipynb', 'New Notebook makes notebooks. Choose another extension.'],
    ['Io.IPyNb ', 'New Notebook makes notebooks. Choose another extension.'],
  ])('refuses %s', (input, why) => {
    expect(() => newFilePath('', input)).toThrow(why);
  });
});

describe('createTextFile (#1599)', () => {
  it('makes an empty text file', async () => {
    const d = disk();
    expect(await createTextFile(d.manager, 'moons', 'io.html')).toBe('moons/io.html');
    expect(d.read('moons/io.html')).toBe('');
    expect(d.contents.save).toHaveBeenCalledWith('moons/io.html', {
      type: 'file',
      format: 'text',
      content: '',
    });
  });

  it('refuses a name that is taken', async () => {
    const d = disk({ 'notes.txt': 'keep' });
    await expect(createTextFile(d.manager, '', 'notes.txt')).rejects.toThrow(
      '“notes.txt” already exists. Choose another name.',
    );
    expect(d.read('notes.txt')).toBe('keep');
    expect(d.contents.save).not.toHaveBeenCalled();
  });

  it('refuses what the disk finds under another case', async () => {
    const d = disk({ 'Notes.txt': 'keep' });
    // A case-insensitive disk answers for either case.
    const real = d.contents.get.getMockImplementation()!;
    d.contents.get.mockImplementation((path, options) =>
      real(path.toLowerCase() === 'notes.txt' ? 'Notes.txt' : path, options),
    );
    await expect(createTextFile(d.manager, '', 'notes.txt')).rejects.toThrow('already exists');
    expect(d.contents.save).not.toHaveBeenCalled();
  });

  it('saves nothing when it can’t tell whether the name is taken', async () => {
    const d = disk();
    d.contents.get.mockRejectedValue(
      Object.assign(new Error('Bad gateway'), { response: { status: 502 } }),
    );
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow('Bad gateway');
    expect(d.contents.save).not.toHaveBeenCalled();
  });

  it('answers with the path the server gives', async () => {
    const d = disk();
    const real = d.contents.save.getMockImplementation()!;
    d.contents.save.mockImplementation(async (path, body) => ({
      ...(await real(path, body)),
      path: 'elsewhere/a.txt',
    }));
    expect(await createTextFile(d.manager, '', 'a.txt')).toBe('elsewhere/a.txt');
  });

  it('does nothing for nothing typed', async () => {
    const d = disk();
    expect(await createTextFile(d.manager, '', ' ')).toBeUndefined();
    expect(d.contents.get).not.toHaveBeenCalled();
    expect(d.contents.save).not.toHaveBeenCalled();
  });
});
