import { type Contents, ServerConnection } from '@jupyterlab/services';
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
    [
      httpError(500, 'Disk error'),
      'Disk error. An untitled file may have been left: “untitled.txt”.',
    ],
    [
      httpError(409, 'exists'),
      '“a.txt” already exists. Choose another name. An untitled file may have been left: “untitled.txt”.',
    ],
  ])(
    'says an untitled file may have been left when it can’t be deleted (%s)',
    async (error, says) => {
      const d = disk();
      d.contents.rename.mockRejectedValue(error);
      d.contents.delete.mockRejectedValue(httpError(403, 'Permission denied'));
      await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(says);
    },
  );

  /** A rename that moves the file, then loses its answer. */
  const answerLost = (then?: (d: ReturnType<typeof disk>) => void) => {
    const d = disk();
    const real = d.contents.rename.getMockImplementation()!;
    d.contents.rename.mockImplementation(async (from, to) => {
      await real(from, to);
      then?.(d);
      throw new TypeError('Failed to fetch');
    });
    return d;
  };

  it('answers with the path when the rename landed but its answer was lost', async () => {
    const d = answerLost();
    expect(await createTextFile(d.manager, 'moons', 'a.txt')).toBe('moons/a.txt');
    expect(d.read('moons/a.txt')).toBe('');
    expect(d.exists('moons/untitled.txt')).toBe(false);
  });

  it('deletes nothing when the rename landed and another client made an untitled file', async () => {
    const d = answerLost(d => d.write('untitled.txt', 'theirs'));
    expect(await createTextFile(d.manager, '', 'a.txt')).toBe('a.txt');
    expect(d.contents.delete).not.toHaveBeenCalled();
    expect(d.read('untitled.txt')).toBe('theirs');
  });

  it.each([
    ['a lost answer', 'a 502', new TypeError('Failed to fetch'), httpError(502, 'Bad gateway')],
    ['a lost answer', 'no answer', new TypeError('Failed to fetch'), new TypeError('Gone')],
    ['a 500', 'a 502', httpError(500, 'Disk error'), httpError(502, 'Bad gateway')],
    ['a 500', 'a 403', httpError(500, 'Disk error'), httpError(403, 'Permission denied')],
  ])(
    'deletes nothing after %s when the look-up gets %s, and says one may be left',
    async (_, __, error, lookUpError) => {
      const d = disk();
      d.contents.rename.mockImplementation(async () => {
        d.contents.get.mockRejectedValue(lookUpError);
        throw error;
      });
      await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(
        `${error.message}. An untitled file may have been left: “untitled.txt”.`,
      );
      expect(d.contents.delete).not.toHaveBeenCalled();
      expect(d.exists('untitled.txt')).toBe(true);
    },
  );

  it('answers with the path when the rename lands after the look-up', async () => {
    const d = disk();
    d.contents.rename.mockRejectedValue(new TypeError('Failed to fetch'));
    d.contents.delete.mockImplementation(async path => {
      d.move(path, 'a.txt');
      throw httpError(404, 'No such file');
    });
    expect(await createTextFile(d.manager, '', 'a.txt')).toBe('a.txt');
    // Before making, before the delete and after it.
    expect(d.contents.get).toHaveBeenCalledTimes(3);
  });

  it('says why the rename failed when the untitled file is gone and nothing is there', async () => {
    const d = disk();
    d.contents.rename.mockImplementation(async from => {
      d.remove(from);
      throw httpError(500, 'Disk error');
    });
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(/^Disk error$/);
    expect(d.exists('a.txt')).toBe(false);
  });

  it('says why the rename failed when the untitled file is gone and it can’t look', async () => {
    const d = disk();
    d.contents.rename.mockRejectedValue(httpError(500, 'Disk error'));
    d.contents.delete.mockImplementation(async () => {
      d.contents.get.mockRejectedValue(httpError(502, 'Bad gateway'));
      throw httpError(404, 'No such file');
    });
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(/^Disk error$/);
  });

  it('says the name is taken, whatever is there, when the untitled file is gone', async () => {
    const d = disk();
    d.contents.rename.mockImplementation(async (from, to) => {
      d.write(to, 'theirs');
      d.remove(from);
      throw httpError(409, 'exists');
    });
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(
      /^“a.txt” already exists. Choose another name.$/,
    );
    // Only the look-up before making.
    expect(d.contents.get).toHaveBeenCalledTimes(1);
  });

  it('doesn’t take the untitled file in another case as the renamed one', async () => {
    const d = disk();
    // A case-insensitive disk answers for either case.
    const real = d.contents.get.getMockImplementation()!;
    d.contents.get.mockImplementation((path, options) => real(path.toLowerCase(), options));
    d.contents.rename.mockRejectedValue(httpError(500, 'Disk error'));
    await expect(createTextFile(d.manager, '', 'Untitled.txt')).rejects.toThrow(
      'Disk error. An untitled file may have been left: “untitled.txt”.',
    );
    expect(d.contents.delete).not.toHaveBeenCalled();
  });

  /** The mount's answer for a machine it hasn't mounted, as the services package throws it. */
  const unmounted = () =>
    ServerConnection.ResponseError.create(
      new Response(JSON.stringify({ message: 'No machine "m1" is mounted' }), { status: 404 }),
    );
  const LEFT = 'An untitled file may have been left: “untitled.txt”.';

  it('deletes nothing when the machine is unmounted during the rename (#1612)', async () => {
    const d = disk();
    const error = await unmounted();
    d.contents.rename.mockImplementation(async () => {
      d.contents.get.mockRejectedValue(error);
      d.contents.delete.mockRejectedValue(error);
      throw error;
    });
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(
      `No machine "m1" is mounted. ${LEFT}`,
    );
    expect(d.contents.delete).not.toHaveBeenCalled();
  });

  it('says one may have been left when the delete finds the machine unmounted (#1612)', async () => {
    const d = disk();
    d.contents.rename.mockRejectedValue(new TypeError('Failed to fetch'));
    d.contents.delete.mockRejectedValue(await unmounted());
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(
      `Failed to fetch. ${LEFT}`,
    );
  });

  /** A rename to `Untitled.txt` that lands, on a disk that matches case, and loses its answer. */
  const landedInAnotherCase = () => {
    const d = disk();
    d.contents.rename.mockImplementation(async (from, to) => {
      d.move(from, to);
      throw new TypeError('Failed to fetch');
    });
    return d;
  };

  it('answers with the path when the rename to another case landed (#1612)', async () => {
    const d = landedInAnotherCase();
    expect(await createTextFile(d.manager, '', 'Untitled.txt')).toBe('Untitled.txt');
    expect(d.contents.get).toHaveBeenLastCalledWith('untitled.txt', { content: false });
    expect(d.contents.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['answers 502', async () => httpError(502, 'Bad gateway')],
    ['doesn’t answer', async () => new TypeError('Failed to fetch')],
    ['finds the machine unmounted', unmounted],
  ])(
    'says one may have been left when the look-up of the untitled name %s (#1612)',
    async (_what, failure) => {
      const d = landedInAnotherCase();
      const error = await failure();
      const real = d.contents.get.getMockImplementation()!;
      d.contents.get.mockImplementation(async (path, options) => {
        if (path === 'untitled.txt') throw error;
        return real(path, options);
      });
      await expect(createTextFile(d.manager, '', 'Untitled.txt')).rejects.toThrow(
        `Failed to fetch. ${LEFT}`,
      );
      expect(d.contents.get).toHaveBeenLastCalledWith('untitled.txt', { content: false });
      expect(d.contents.delete).not.toHaveBeenCalled();
    },
  );

  it('says one may have been left when both names are there (#1612)', async () => {
    const d = disk();
    d.contents.rename.mockImplementation(async (_from, to) => {
      d.write(to, 'theirs');
      throw httpError(500, 'Disk error');
    });
    await expect(createTextFile(d.manager, '', 'Untitled.txt')).rejects.toThrow(
      `Disk error. ${LEFT}`,
    );
    expect(d.contents.get).toHaveBeenLastCalledWith('untitled.txt', { content: false });
    expect(d.contents.delete).not.toHaveBeenCalled();
  });

  it('says one may have been left when neither rename nor delete answers', async () => {
    const d = disk();
    d.contents.rename.mockRejectedValue(new TypeError('Failed to fetch'));
    d.contents.delete.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(createTextFile(d.manager, '', 'a.txt')).rejects.toThrow(
      'Failed to fetch. An untitled file may have been left: “untitled.txt”.',
    );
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
