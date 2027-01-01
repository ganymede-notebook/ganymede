import type { Contents } from '@jupyterlab/services';
import { describe, expect, it } from 'vitest';
import { memoryBrowserContents } from '../test/browser-drive';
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
  const httpError = (status: number, message: string) =>
    Object.assign(new Error(message), { response: { status } });

  it('makes an untitled file in the folder and renames it', async () => {
    const d = disk();
    expect(await createTextFile(d.manager, 'moons', 'io.html')).toBe('moons/io.html');
    expect(d.read('moons/io.html')).toBe('');
    expect(d.contents.newUntitled).toHaveBeenCalledWith({
      type: 'file',
      path: 'moons',
      ext: '.txt',
    });
    expect(d.exists('moons/untitled.txt')).toBe(false);
    // Never a save, which would replace.
    expect(d.contents.save).not.toHaveBeenCalled();
  });

  it('skips the rename when the untitled name is the chosen one', async () => {
    const d = disk();
    expect(await createTextFile(d.manager, '', 'untitled.txt')).toBe('untitled.txt');
    expect(d.read('untitled.txt')).toBe('');
    expect(d.contents.rename).not.toHaveBeenCalled();
  });

  it('answers with the path the server gives', async () => {
    const d = disk();
    const real = d.contents.rename.getMockImplementation()!;
    d.contents.rename.mockImplementation(async (from, to) => ({
      ...(await real(from, to)),
      path: 'elsewhere/a.txt',
    }));
    expect(await createTextFile(d.manager, '', 'a.txt')).toBe('elsewhere/a.txt');
  });

  it('refuses a name that is taken, and makes nothing', async () => {
    const d = disk({ 'notes.txt': 'keep' });
    await expect(createTextFile(d.manager, '', 'notes.txt')).rejects.toThrow(
      '“notes.txt” already exists. Choose another name.',
    );
    expect(d.read('notes.txt')).toBe('keep');
    expect(d.contents.newUntitled).not.toHaveBeenCalled();
  });

  it('refuses what the disk finds under another case', async () => {
    const d = disk({ 'Notes.txt': 'keep' });
    // A case-insensitive disk answers for either case.
    const real = d.contents.get.getMockImplementation()!;
    d.contents.get.mockImplementation((path, options) =>
      real(path.toLowerCase() === 'notes.txt' ? 'Notes.txt' : path, options),
    );
    await expect(createTextFile(d.manager, '', 'notes.txt')).rejects.toThrow('already exists');
    expect(d.contents.newUntitled).not.toHaveBeenCalled();
  });

  /** A file made at the name after the look-up found nothing. */
  const takenBetween = (name: string) => {
    const d = disk();
    const real = d.contents.newUntitled.getMockImplementation()!;
    d.contents.newUntitled.mockImplementation(async options => {
      d.write(name, 'theirs');
      return real(options);
    });
    return d;
  };

  it.each(['notes.txt', 'untitled.txt'])(
    'leaves a file made at %s in between, and deletes the untitled one',
    async name => {
      const d = takenBetween(name);
      await expect(createTextFile(d.manager, '', name)).rejects.toThrow(
        `“${name}” already exists. Choose another name.`,
      );
      expect(d.read(name)).toBe('theirs');
      expect(d.contents.delete).toHaveBeenCalledTimes(1);
      expect(d.exists(name === 'untitled.txt' ? 'untitled1.txt' : 'untitled.txt')).toBe(false);
    },
  );

  it('deletes the untitled file when the rename fails, and says why', async () => {
    const d = disk();
    d.contents.rename.mockRejectedValue(httpError(500, 'Disk error'));
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(/^Disk error$/);
    expect(d.exists('untitled.txt')).toBe(false);
  });

  it.each([
    [httpError(500, 'Disk error'), 'Disk error. An untitled file was left: “untitled.txt”.'],
    [
      httpError(409, 'exists'),
      '“a.txt” already exists. Choose another name. An untitled file was left: “untitled.txt”.',
    ],
  ])('says an untitled file was left when it can’t be deleted (%s)', async (error, says) => {
    const d = disk();
    d.contents.rename.mockRejectedValue(error);
    d.contents.delete.mockRejectedValue(httpError(403, 'Permission denied'));
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(says);
  });

  it('doesn’t say one was left when it is gone', async () => {
    const d = disk();
    d.contents.rename.mockRejectedValue(httpError(500, 'Disk error'));
    d.contents.delete.mockRejectedValue(httpError(404, 'No such file'));
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(/^Disk error$/);
  });

  it.each([502, 424])('makes nothing when the look-up answers %i', async status => {
    const d = disk();
    d.contents.get.mockRejectedValue(httpError(status, 'Not there'));
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow('Not there');
    expect(d.contents.newUntitled).not.toHaveBeenCalled();
    expect(d.contents.save).not.toHaveBeenCalled();
  });

  it('does nothing for nothing typed', async () => {
    const d = disk();
    expect(await createTextFile(d.manager, '', ' ')).toBeUndefined();
    expect(d.contents.get).not.toHaveBeenCalled();
    expect(d.contents.newUntitled).not.toHaveBeenCalled();
  });
});

// The real drive of the browser's storage, over memory.
describe('createTextFile in browser storage (#1599)', () => {
  it('makes the file, leaves the others alone and refuses a taken name', async () => {
    const contents = await memoryBrowserContents('new-file-test');
    const text = { type: 'file', format: 'text' } as const;
    // A file with the name the drive would give its first untitled one.
    await contents.save('untitled.txt', { ...text, content: 'keep' });
    const make = (name: string) => createTextFile(contents, '', name, { inBrowser: true });

    expect(await make('a.json')).toBe('a.json');
    expect((await contents.get('a.json', { format: 'text', content: true })).content).toBe('');
    expect((await contents.get('untitled.txt', { content: true })).content).toBe('keep');
    await expect(make('untitled.txt')).rejects.toThrow('already exists');
  });
});
