// A rename that reaches other files (#1542): reading and checking them,
// writing them, and the order it is all done in, over files in memory.
import type { ServiceManager } from '@jupyterlab/services';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeBackend } from '../../test/fakes';
import { textFiles } from '../../test/text-files';
import type { FileEdit } from '../language-service';
import { SAVE_TIMEOUT_MS } from '../saver';
import { TextDocument } from '../text-document';
import type { ProjectRename } from './file-load';
import {
  MAX_RENAMED_FILES,
  outcome,
  prepareRename,
  renameAcross,
  renamedText,
  writeFiles,
  type RenameHost,
} from './project-rename';

const at = (line: number, from: number, text = 'spew', length = 5): FileEdit => ({
  start: { line, character: from },
  end: { line, character: from + length },
  text,
});

afterEach(() => vi.useRealTimers());

function disk(files: Record<string, string>) {
  const made = textFiles(files);
  const backend = fakeBackend({ contents: made.contents } as unknown as ServiceManager.IManager);
  return { ...made, backend };
}

describe('renamedText', () => {
  it.each([
    ['\n', 'x\nplume\nplume'],
    ['\r\n', 'x\r\nplume\r\nplume\r\n'],
    ['\r', 'x\rplume\rplume'],
    ['mixed', 'x\r\nplume\rplume\n'],
  ])('changes only the names, with %j line ends', (_, text) => {
    expect(renamedText(text, [at(1, 0), at(2, 0)], 'plume')).toBe(text.replaceAll('plume', 'spew'));
  });

  it('counts UTF-16 units, past characters of two', () => {
    expect(renamedText('a = "😀" + plume', [at(0, 11)], 'plume')).toBe('a = "😀" + spew');
  });

  it.each([
    ['left out of the columns', 0],
    ['counted, as pyright does', 1],
  ])('keeps a byte order mark that is %s', (_, mark) => {
    const text = '\uFEFFplume = plume\nplume';
    const edits = [at(0, mark), at(0, 8 + mark), at(1, 0)];
    expect(renamedText(text, edits, 'plume')).toBe('\uFEFFspew = spew\nspew');
  });

  it('puts a TypeScript shorthand’s property and its new value in', () => {
    const edits = [at(0, 8, 'plume: spew')];
    expect(renamedText('f({ a, plume })', [at(0, 7, 'plume: spew')], 'plume')).toBe(
      'f({ a, plume: spew })',
    );
    expect(renamedText('f({ a, plume })', edits, 'plume')).toBeNull();
  });

  it.each([
    ['other text there', 'plums', at(0, 0)],
    ['a line past the end', 'plume', at(1, 0)],
    ['a column past the line, on the next', 'ab\nplume', at(0, 3)],
    ['an empty range', 'plume', at(0, 0, 'x', 0)],
  ])('fits nothing with %s', (_, text, edit) => {
    expect(renamedText(text, [edit], 'plume')).toBeNull();
  });
});

describe('preparing', () => {
  const files = (...paths: string[]) => paths.map(path => ({ path, edits: [at(0, 0)] }));
  const refused = async (
    made: ReturnType<typeof disk>,
    paths: string[],
    message: RegExp | string,
    oldName = 'plume',
  ) => {
    await expect(prepareRename(made.backend, { files: files(...paths), oldName })).rejects.toThrow(
      message,
    );
    expect(made.contents.save).not.toHaveBeenCalled();
  };

  it('reads each file and makes its edits, in path order, writing nothing', async () => {
    const made = disk({ 'b.py': 'plume\n', 'a.py': 'plume\r\n' });
    const out = await prepareRename(made.backend, {
      files: files('b.py', 'a.py'),
      oldName: 'plume',
    });
    expect(out).toMatchObject([
      { path: 'a.py', text: 'spew\r\n', places: 1 },
      { path: 'b.py', text: 'spew\n', places: 1 },
    ]);
    expect(made.contents.save).not.toHaveBeenCalled();
  });

  it('reads four at a time', async () => {
    const paths = Array.from({ length: 9 }, (_, i) => `${i}.py`);
    const made = disk(Object.fromEntries(paths.map(p => [p, 'plume'])));
    const get = made.contents.get.getMockImplementation()!;
    let reading = 0;
    let most = 0;
    made.contents.get.mockImplementation(async (path, options) => {
      most = Math.max(most, ++reading);
      await new Promise(r => setTimeout(r, 2));
      reading--;
      return get(path, options);
    });
    await prepareRename(made.backend, { files: files(...paths), oldName: 'plume' });
    expect(most).toBe(4);
  });

  it('refuses a file that isn’t what the server read', async () => {
    const made = disk({ 'a.py': 'plume', 'b.py': 'changed' });
    await refused(made, ['a.py', 'b.py'], /^b\.py isn’t as the language server read it/);
  });

  it('refuses a read-only file', async () => {
    const made = disk({ 'a.py': 'plume' });
    made.chmod('a.py', false);
    await refused(made, ['a.py'], 'a.py is read-only.');
  });

  it('refuses a file that can’t be read', async () => {
    await refused(disk({}), ['a.py'], 'a.py couldn’t be read: No such file: a.py');
  });

  it('refuses more files than the limit, reading none', async () => {
    const made = disk({});
    const paths = Array.from({ length: MAX_RENAMED_FILES + 1 }, (_, i) => `${i}.py`);
    await refused(made, paths, 'it would change 201 other files, over 200.');
    expect(made.contents.get).not.toHaveBeenCalled();
  });

  it('refuses when the old name isn’t known', async () => {
    await refused(disk({ 'a.py': 'x' }), ['a.py'], 'isn’t known', '');
  });
});

describe('writing', () => {
  const PATHS = ['a.py', 'b.py', 'c.py'];
  const ready = async () => {
    const made = disk(Object.fromEntries(PATHS.map(p => [p, `\uFEFFplume\r\nlast`])));
    const files = await prepareRename(made.backend, {
      files: PATHS.map(path => ({ path, edits: [at(0, 0)] })),
      oldName: 'plume',
    });
    return { ...made, files };
  };
  const go = () => undefined;
  const reads = (made: ReturnType<typeof disk>) => PATHS.map(p => made.read(p).slice(1, 5));

  it('saves as text, with the time each was read, keeping every other byte', async () => {
    const made = await ready();
    const writing = vi.fn();
    const applied = await writeFiles(made.backend, made.files, go, writing);
    expect(applied).toEqual({ written: PATHS, left: [] });
    expect(writing.mock.calls.flat()).toEqual(PATHS);
    expect(made.read('b.py')).toBe('\uFEFFspew\r\nlast');
    expect(made.contents.save.mock.calls[0]![1]).toEqual({
      type: 'file',
      format: 'text',
      content: '\uFEFFspew\r\nlast',
      last_modified: made.files[0]!.lastModified,
    });
  });

  it.each([
    ['changed', 'it changed on disk.', (m: ReturnType<typeof disk>) => m.write('b.py', 'other')],
    ['deleted', 'it was deleted.', (m: ReturnType<typeof disk>) => m.remove('b.py')],
    ['made read-only', 'it is read-only.', (m: ReturnType<typeof disk>) => m.chmod('b.py', false)],
  ])('stops at a file %s since it was read', async (_, why, spoil) => {
    const made = await ready();
    spoil(made);
    const applied = await writeFiles(made.backend, made.files, go);
    expect(applied).toEqual({ written: ['a.py'], failed: { path: 'b.py', why }, left: ['c.py'] });
    expect(made.contents.save).toHaveBeenCalledTimes(1);
    expect(made.read('c.py')).toContain('plume');
  });

  it.each([
    [409, 'it changed on disk.'],
    [500, 'No room'],
  ])('stops when a save answers %d, and tries it once', async (status, why) => {
    const made = await ready();
    const save = made.contents.save.getMockImplementation()!;
    made.contents.save.mockImplementation(async (path, body) => {
      if (path === 'b.py') throw Object.assign(new Error('No room'), { response: { status } });
      return save(path, body);
    });
    const applied = await writeFiles(made.backend, made.files, go);
    expect(applied).toMatchObject({ written: ['a.py'], failed: { path: 'b.py', why } });
    expect(made.contents.save).toHaveBeenCalledTimes(2);
    expect(reads(made)).toEqual(['spew', 'plum', 'plum']);
  });

  it('says a save nothing answered may have changed the file', async () => {
    const made = await ready();
    made.contents.save.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    const applying = writeFiles(made.backend, made.files, go);
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    expect(await applying).toMatchObject({ written: [], failed: { path: 'a.py', unsure: true } });
  });

  it('writes nothing more once it is told to stop', async () => {
    const made = await ready();
    const stopped = () => (made.contents.save.mock.calls.length ? 'closed.' : undefined);
    const applied = await writeFiles(made.backend, made.files, stopped);
    expect(applied).toMatchObject({ written: ['a.py'], failed: { path: 'b.py', why: 'closed.' } });
    expect(reads(made)).toEqual(['spew', 'plum', 'plum']);
  });
});

describe('what is said afterwards', () => {
  const failed = { path: 'c.py', why: 'it changed on disk.' };
  it.each([
    [{ written: ['a', 'b', 'c', 'd'], left: [] }, 'Renamed in 4 files.'],
    [{ written: ['a'], left: [] }, 'Renamed in 1 file.'],
    [
      { written: ['a.py', 'b.py'], failed, left: [] },
      'Renamed in a.py and b.py, but not in c.py: it changed on disk.',
    ],
    [
      { written: ['a.py'], failed, left: ['d.py', 'e.py'] },
      'Renamed in a.py, but not in c.py, d.py and e.py. c.py: it changed on disk.',
    ],
    [{ written: [], failed, left: [] }, 'Nothing was renamed: not in c.py: it changed on disk.'],
    [
      { written: ['a.py'], failed: { ...failed, unsure: true }, left: ['d.py'] },
      'Renamed in a.py, but not in d.py; c.py may have changed. c.py: it changed on disk.',
    ],
  ])('accounts for every file: %j', (applied, message) => {
    expect(outcome(applied).message).toBe(message);
  });
});

describe('the whole rename', () => {
  const rename = (over: Partial<ProjectRename> = {}): ProjectRename => ({
    oldName: 'plume',
    newName: 'spew',
    path: 'main.py',
    here: 1,
    files: [{ path: 'lib.py', edits: [at(0, 0)] }],
    current: () => true,
    apply: () => () => true,
    wrote: vi.fn(),
    ...over,
  });

  async function setUp() {
    const made = disk({ 'main.py': 'plume()\n', 'lib.py': 'plume = 1\n' });
    const document = new TextDocument(made.backend, 'main.py');
    await document.load();
    let text = 'plume()\n';
    const revert = vi.fn(() => {
      text = 'plume()\n';
      return true;
    });
    const apply = vi.fn(() => {
      text = 'spew()\n';
      document.edited(() => text);
      return revert;
    });
    let gone = false;
    const host = {
      backend: made.backend,
      document,
      gone: () => gone,
      ask: vi.fn(async () => true),
      writing: vi.fn(),
      close: vi.fn(),
      notify: vi.fn(),
      written: vi.fn(),
    } satisfies RenameHost;
    return {
      ...made,
      host,
      apply,
      revert,
      document,
      leave: () => {
        gone = true;
      },
      plan: (over: Partial<ProjectRename> = {}) => rename({ apply, ...over }),
    };
  }
  const untouched = (s: Awaited<ReturnType<typeof setUp>>) => {
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.contents.save).not.toHaveBeenCalled();
    expect(s.host.close).toHaveBeenCalled();
  };

  it('asks with this file first, then saves it and writes the others', async () => {
    const s = await setUp();
    const wrote = vi.fn();
    expect(await renameAcross(s.host, s.plan({ wrote }))).toBe(true);
    expect(wrote).toHaveBeenCalledWith(['main.py', 'lib.py']);
    expect(s.host.ask).toHaveBeenCalledWith([
      { path: 'main.py', places: 1 },
      expect.objectContaining({ path: 'lib.py', places: 1 }),
    ]);
    expect(s.contents.save.mock.calls.map(c => c[0])).toEqual(['main.py', 'lib.py']);
    expect(s.host.writing.mock.calls.flat()).toEqual(['main.py', 'lib.py']);
    expect(s.read('main.py')).toBe('spew()\n');
    expect(s.read('lib.py')).toBe('spew = 1\n');
    expect(s.host.notify).toHaveBeenCalledWith('Renamed in 2 files.', true);
    expect(s.host.written).toHaveBeenCalled();
  });

  it('tells of a file that may have changed, and not of one that didn’t', async () => {
    const s = await setUp();
    await renameAcross(s.host, s.plan({ here: 0 }));
    const s2 = await setUp();
    const save = s2.contents.save.getMockImplementation()!;
    s2.contents.save.mockImplementation((path, body) =>
      path === 'lib.py' ? new Promise(() => {}) : save(path, body),
    );
    const wrote = vi.fn();
    vi.useFakeTimers();
    const renaming = renameAcross(s2.host, s2.plan({ wrote }));
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    await renaming;
    expect(wrote).toHaveBeenCalledWith(['main.py', 'lib.py']);
    const s3 = await setUp();
    const write = s3.contents.save.getMockImplementation()!;
    s3.contents.save.mockImplementation(async (path, body) => {
      if (path === 'lib.py') throw new Error('No room');
      return write(path, body);
    });
    const only = vi.fn();
    await renameAcross(s3.host, s3.plan({ wrote: only }));
    expect(only).toHaveBeenCalledWith(['main.py']);
  });

  it('leaves alone a file open with no change of its own', async () => {
    const s = await setUp();
    expect(await renameAcross(s.host, s.plan({ here: 0 }))).toBe(true);
    expect(s.apply).not.toHaveBeenCalled();
    expect(s.contents.save.mock.calls.map(c => c[0])).toEqual(['lib.py']);
    expect(s.host.notify).toHaveBeenCalledWith('Renamed in 1 file.', true);
  });

  it('changes nothing on Cancel', async () => {
    const s = await setUp();
    s.host.ask.mockResolvedValue(false);
    expect(await renameAcross(s.host, s.plan())).toBe(false);
    untouched(s);
    expect(s.host.notify).not.toHaveBeenCalled();
  });

  it('refuses before asking when a file doesn’t fit', async () => {
    const s = await setUp();
    s.write('lib.py', 'other\n');
    expect(await renameAcross(s.host, s.plan())).toBe(false);
    untouched(s);
    expect(s.host.ask).not.toHaveBeenCalled();
    expect(s.host.notify).toHaveBeenCalledWith(
      expect.stringMatching(/^Can’t rename: lib\.py isn’t as/),
    );
  });

  it.each(['before reading', 'while reading', 'while asking'])(
    'changes nothing when the text moved on %s',
    async when => {
      const s = await setUp();
      let current = when !== 'before reading';
      const get = s.contents.get.getMockImplementation()!;
      if (when === 'while reading') {
        s.contents.get.mockImplementation((path, options) => {
          current = false;
          return get(path, options);
        });
      }
      if (when === 'while asking') {
        s.host.ask.mockImplementation(async () => {
          current = false;
          return true;
        });
      }
      s.contents.get.mockClear();
      expect(await renameAcross(s.host, s.plan({ current: () => current }))).toBe(false);
      untouched(s);
      expect(s.host.ask).toHaveBeenCalledTimes(when === 'while asking' ? 1 : 0);
      if (when === 'before reading') expect(s.contents.get).not.toHaveBeenCalled();
      expect(s.host.notify).toHaveBeenCalledWith(
        'The file changed while renaming, so nothing was renamed.',
      );
    },
  );

  it('changes nothing when this file became read-only', async () => {
    const s = await setUp();
    s.chmod('main.py', false);
    await s.document.checkForChanges();
    expect(await renameAcross(s.host, s.plan())).toBe(false);
    untouched(s);
    expect(s.host.notify).toHaveBeenCalledWith('Nothing was renamed: the file is read-only now.');
  });

  it('doesn’t ask while this file has a conflict', async () => {
    const s = await setUp();
    s.document.edited(() => 'mine');
    s.write('main.py', 'theirs');
    await s.document.checkForChanges();
    expect(await renameAcross(s.host, s.plan())).toBe(false);
    untouched(s);
    expect(s.host.ask).not.toHaveBeenCalled();
    expect(s.host.notify).toHaveBeenCalledWith('Nothing was renamed: main.py changed on disk.');
  });

  it('writes no other file when this one can’t be saved, and takes the change back', async () => {
    const s = await setUp();
    s.write('main.py', 'theirs');
    expect(await renameAcross(s.host, s.plan())).toBe(false);
    expect(s.revert).toHaveBeenCalled();
    expect(s.host.close.mock.invocationCallOrder[0]).toBeLessThan(
      s.revert.mock.invocationCallOrder[0]!,
    );
    expect(s.contents.save).not.toHaveBeenCalled();
    expect(s.read('lib.py')).toBe('plume = 1\n');
    expect(s.host.notify).toHaveBeenCalledWith(
      'No other file was written, and the change here was undone. main.py changed on disk.',
    );
    expect(s.host.written).not.toHaveBeenCalled();
  });

  it.each([
    ['its editor is gone', (s: Awaited<ReturnType<typeof setUp>>) => s.leave()],
    ['it was moved', (s: Awaited<ReturnType<typeof setUp>>) => s.document.relocate('new.py')],
  ])('writes no other file once %s', async (_, happen) => {
    const s = await setUp();
    const save = s.contents.save.getMockImplementation()!;
    s.contents.save.mockImplementation(async (path, body) => {
      const saved = await save(path, body);
      happen(s);
      return saved;
    });
    await renameAcross(s.host, s.plan());
    expect(s.contents.save).toHaveBeenCalledTimes(1);
    expect(s.read('lib.py')).toBe('plume = 1\n');
    if (s.host.gone()) expect(s.host.notify).not.toHaveBeenCalled();
    else expect(s.host.notify.mock.calls[0]![0]).toContain('not in lib.py');
  });

  it('says nothing to a pane that is gone', async () => {
    const s = await setUp();
    s.host.ask.mockImplementation(async () => {
      s.leave();
      return true;
    });
    expect(await renameAcross(s.host, s.plan())).toBe(false);
    untouched(s);
    expect(s.host.notify).not.toHaveBeenCalled();
  });
});
