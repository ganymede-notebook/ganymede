// The cases of apps/apple's EditorDocument.swift, over a contents API held in
// memory, and the ones the web's backends add (#1488).
import {
  ContentsManager,
  ServerConnection,
  type Contents,
  type ServiceManager,
} from '@jupyterlab/services';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeBackend } from '../test/fakes';
import { textFiles } from '../test/text-files';
import { settingsFor, type BackendConfig } from './backends';
import { SAVE_TIMEOUT_MS } from './saver';
import { MAX_TEXT_FILE_BYTES, TextDocument } from './text-document';

const PATH = 'dir/notes.txt';

function open(text: string | Uint8Array = 'one\n', config?: BackendConfig) {
  const disk = textFiles({ [PATH]: text });
  const services = { contents: disk.contents } as unknown as ServiceManager.IManager;
  const doc = new TextDocument(fakeBackend(services, config), PATH);
  const replaced: string[] = [];
  doc.onReplace = t => replaced.push(t);
  return { disk, doc, replaced, state: () => doc.snapshot() };
}

async function loaded(text?: string | Uint8Array, config?: BackendConfig) {
  const made = open(text, config);
  await made.doc.load();
  return made;
}

/** Holds the next answer of `fn` until released. */
function hold<A extends unknown[], R>(fn: {
  getMockImplementation(): unknown;
  mockImplementationOnce(f: (...a: A) => Promise<R>): unknown;
}) {
  const real = fn.getMockImplementation() as (...a: A) => Promise<R>;
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  fn.mockImplementationOnce(async (...args: A) => {
    const answer = await real(...args);
    await gate;
    return answer;
  });
  return release;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reading', () => {
  it('loads the file’s text, byte for byte', async () => {
    const { doc, state, replaced } = await loaded('﻿a\r\nb é');
    expect(doc.text()).toBe('﻿a\r\nb é');
    expect(replaced).toEqual(['﻿a\r\nb é']);
    expect(state()).toMatchObject({ loaded: true, dirty: false, readOnly: false });
  });

  it('asks a server for the bytes, and the in-browser backend for what it stored', async () => {
    const server = await loaded();
    expect(server.disk.contents.get.mock.calls.at(-1)![1]).toMatchObject({ format: 'base64' });
    const browser = await loaded('café 中\n', { kind: 'browser' });
    expect(browser.disk.contents.get.mock.calls.at(-1)![1]).not.toHaveProperty('format');
    expect(browser.doc.text()).toBe('café 中\n');
  });

  it('shows a JSON file the browser stored parsed', async () => {
    const { disk, doc } = open('x', { kind: 'browser' });
    const real = disk.contents.get.getMockImplementation()!;
    disk.contents.get.mockImplementation(async (path, options) => {
      const model = await real(path, options);
      return options?.content ? ({ ...model, format: 'json', content: { a: 1 } } as never) : model;
    });
    await doc.load();
    expect(doc.text()).toBe('{\n  "a": 1\n}');
  });

  it('refuses a file that isn’t UTF-8, and never saves it', async () => {
    const { disk, doc, state } = await loaded(new Uint8Array([0x89, 0x50, 0xff, 0x00]));
    expect(state()).toMatchObject({ loaded: false, problem: expect.stringContaining('UTF-8') });
    expect(await doc.save()).toBe(true);
    expect(disk.contents.save).not.toHaveBeenCalled();
  });

  it('refuses a large file before reading it', async () => {
    const { disk, state } = await loaded(new Uint8Array(MAX_TEXT_FILE_BYTES + 1));
    expect(state().problem).toBe('This file is 10 MB, over the 10 MB the editor opens.');
    expect(disk.contents.get.mock.calls.filter(c => c[1]?.content)).toEqual([]);
  });

  it('refuses a large file whose size the server didn’t say', async () => {
    const { disk, doc, state } = open(new Uint8Array(MAX_TEXT_FILE_BYTES + 1));
    const real = disk.contents.get.getMockImplementation()!;
    disk.contents.get.mockImplementation(async (path, options) => {
      const { size: _, ...model } = await real(path, options);
      return model as Contents.IModel;
    });
    await doc.load();
    expect(state()).toMatchObject({ loaded: false, problem: expect.stringContaining('over the') });
  });

  it('says a read that failed, and Try Again reads', async () => {
    const { disk, doc, state } = open();
    disk.contents.get.mockRejectedValueOnce(new Error('offline'));
    await doc.load();
    expect(state()).toMatchObject({ loaded: false, problem: 'offline' });
    await doc.retry();
    expect(state()).toMatchObject({ loaded: true, problem: undefined });
    expect(disk.contents.save).not.toHaveBeenCalled();
  });

  it('is read-only when the server says so', async () => {
    const { disk, doc, state } = open();
    disk.write(PATH, 'one\n', false);
    await doc.load();
    expect(state().readOnly).toBe(true);
    doc.edited(() => 'two');
    expect(await doc.save()).toBe(false);
    expect(state().problem).toContain('read-only');
    expect(disk.contents.save).not.toHaveBeenCalled();
  });
});

describe('saving', () => {
  it('writes the edits with the version it has, and is clean', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => '﻿two\r\n');
    expect(state().dirty).toBe(true);
    expect(await doc.save()).toBe(true);
    expect(disk.read(PATH)).toBe('﻿two\r\n');
    expect(disk.contents.save.mock.calls[0]![1]).toMatchObject({
      type: 'file',
      format: 'text',
      last_modified: expect.any(String),
    });
    expect(state()).toMatchObject({ dirty: false, saving: false });
    // The next save is over our own write, not a conflict.
    doc.edited(() => 'three');
    expect(await doc.save()).toBe(true);
    expect(disk.read(PATH)).toBe('three');
  });

  it('writes nothing with no edits', async () => {
    const { disk, doc } = await loaded();
    expect(await doc.save()).toBe(true);
    expect(disk.contents.save).not.toHaveBeenCalled();
  });

  it('looks first and doesn’t write over a file that changed on disk', async () => {
    const { disk, doc, state } = await loaded();
    disk.write(PATH, 'theirs');
    doc.edited(() => 'mine');
    expect(await doc.save()).toBe(false);
    expect(state()).toMatchObject({ conflict: 'changed', dirty: true });
    expect(disk.contents.save).not.toHaveBeenCalled();
    expect(disk.read(PATH)).toBe('theirs');
  });

  it('takes the server’s 409 for a change between the look and the write', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => 'mine');
    const release = hold(disk.contents.get);
    const save = doc.save();
    await vi.waitFor(() => expect(disk.contents.get).toHaveBeenCalledTimes(3));
    disk.write(PATH, 'theirs');
    release();
    expect(await save).toBe(false);
    expect(state()).toMatchObject({ conflict: 'changed', dirty: true });
    expect(disk.read(PATH)).toBe('theirs');
  });

  it('writes over the other version when asked to (Save Mine)', async () => {
    const { disk, doc, state } = await loaded();
    disk.write(PATH, 'theirs');
    doc.edited(() => 'mine');
    await doc.save();
    expect(await doc.overwrite()).toBe(true);
    expect(disk.read(PATH)).toBe('mine');
    expect(disk.contents.save.mock.calls[0]![1]).not.toHaveProperty('last_modified');
    expect(state()).toMatchObject({ conflict: undefined, dirty: false });
  });

  it('takes the other version when asked to (Use the File on Disk)', async () => {
    const { disk, doc, state, replaced } = await loaded();
    disk.write(PATH, 'theirs');
    doc.edited(() => 'mine');
    await doc.save();
    await doc.load();
    expect(replaced.at(-1)).toBe('theirs');
    expect(doc.text()).toBe('theirs');
    expect(state()).toMatchObject({ conflict: undefined, dirty: false });
  });

  it('keeps edits made while saving unsaved', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => 'first');
    const release = hold(disk.contents.save);
    const save = doc.save();
    await vi.waitFor(() => expect(disk.contents.save).toHaveBeenCalled());
    doc.edited(() => 'second');
    release();
    expect(await save).toBe(false);
    expect(disk.read(PATH)).toBe('first');
    expect(state().dirty).toBe(true);
  });

  it('runs a save asked for during a save after it, not dropping it', async () => {
    const { disk, doc } = await loaded();
    doc.edited(() => 'first');
    const release = hold(disk.contents.save);
    const one = doc.save();
    await vi.waitFor(() => expect(disk.contents.save).toHaveBeenCalled());
    doc.edited(() => 'second');
    const two = doc.save();
    release();
    await one;
    expect(await two).toBe(true);
    expect(disk.read(PATH)).toBe('second');
  });

  it('says a save that failed, and Try Again saves', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => 'two');
    disk.contents.save.mockRejectedValueOnce(new Error('disk full'));
    expect(await doc.save()).toBe(false);
    expect(state()).toMatchObject({
      problem: 'The file could not be saved: disk full',
      dirty: true,
    });
    await doc.retry();
    expect(disk.read(PATH)).toBe('two');
    expect(state()).toMatchObject({ problem: undefined, dirty: false });
  });

  it('asks before writing a deleted file again', async () => {
    const { disk, doc, state } = await loaded();
    disk.remove(PATH);
    doc.edited(() => 'mine');
    expect(await doc.save()).toBe(false);
    expect(state().conflict).toBe('deleted');
    expect(disk.exists(PATH)).toBe(false);
    expect(await doc.overwrite()).toBe(true);
    expect(disk.read(PATH)).toBe('mine');
  });

  it('gives up on a save the server doesn’t answer, and takes a late answer', async () => {
    const { disk, doc, state } = await loaded();
    vi.useFakeTimers();
    doc.edited(() => 'two');
    const release = hold(disk.contents.save);
    const save = doc.save();
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    expect(await save).toBe(false);
    expect(state()).toMatchObject({ dirty: true, saving: false });
    expect(state().problem).toContain('didn’t answer');
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(state()).toMatchObject({ dirty: false, problem: undefined });
    await doc.checkForChanges();
    expect(state().conflict).toBeUndefined();
  });

  it('writes nothing once discarded, and again when that is undone', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => 'two');
    const undo = doc.discard();
    expect(state().dirty).toBe(false);
    doc.edited(() => 'three');
    expect(await doc.save()).toBe(true);
    expect(disk.contents.save).not.toHaveBeenCalled();
    undo();
    expect(state().dirty).toBe(true);
    await doc.save();
    expect(disk.read(PATH)).toBe('three');
  });

  it('writes nothing when discarded while the save was still looking', async () => {
    const { disk, doc } = await loaded();
    doc.edited(() => 'two');
    const release = hold(disk.contents.get);
    const save = doc.save();
    await vi.waitFor(() =>
      expect(disk.contents.get.mock.calls.at(-1)![1]).toEqual({ content: false }),
    );
    doc.discard();
    release();
    expect(await save).toBe(true);
    expect(disk.contents.save).not.toHaveBeenCalled();
  });
});

describe('watching the file', () => {
  it('doesn’t fetch a new version of a file with edits', async () => {
    const { disk, doc } = await loaded();
    doc.edited(() => 'mine');
    disk.write(PATH, 'theirs');
    const reads = () => disk.contents.get.mock.calls.filter(c => c[1]?.content).length;
    const before = reads();
    await doc.checkForChanges();
    expect(reads()).toBe(before);
  });

  it('reloads a change when there are no edits', async () => {
    const { disk, doc, state, replaced } = await loaded();
    await doc.checkForChanges();
    expect(replaced).toHaveLength(1);
    disk.write(PATH, 'two');
    await doc.checkForChanges();
    expect(replaced.at(-1)).toBe('two');
    expect(state()).toMatchObject({ dirty: false, conflict: undefined });
  });

  it('marks a conflict with edits, and stops asking', async () => {
    const { disk, doc, state, replaced } = await loaded();
    doc.edited(() => 'mine');
    disk.write(PATH, 'theirs');
    await doc.checkForChanges();
    expect(state().conflict).toBe('changed');
    expect(replaced).toHaveLength(1);
    const asked = disk.contents.get.mock.calls.length;
    await doc.checkForChanges();
    expect(disk.contents.get).toHaveBeenCalledTimes(asked);
  });

  it('keeps what was typed while the new version was read', async () => {
    const { disk, doc, state, replaced } = await loaded();
    disk.write(PATH, 'theirs');
    const real = disk.contents.get.getMockImplementation()!;
    disk.contents.get.mockImplementation(async (path, options) => {
      const answer = await real(path, options);
      if (options?.content) doc.edited(() => 'mine');
      return answer;
    });
    await doc.checkForChanges();
    expect(replaced).toHaveLength(1);
    expect(state()).toMatchObject({ conflict: 'changed', dirty: true });
  });

  it('ignores an answer from before a save', async () => {
    const { disk, doc, state } = await loaded();
    disk.write(PATH, 'theirs');
    const release = hold(disk.contents.get);
    const poll = doc.checkForChanges();
    // The poll holds the old answer; a save happens meanwhile.
    doc.edited(() => 'mine');
    await doc.overwrite();
    doc.edited(() => 'more');
    release();
    await poll;
    expect(state().conflict).toBeUndefined();
  });

  it('does nothing while a save is under way', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => 'two');
    const release = hold(disk.contents.save);
    const save = doc.save();
    await vi.waitFor(() => expect(disk.contents.save).toHaveBeenCalled());
    const asked = disk.contents.get.mock.calls.length;
    await doc.checkForChanges();
    expect(disk.contents.get).toHaveBeenCalledTimes(asked);
    release();
    await save;
    expect(state().conflict).toBeUndefined();
  });

  it('doesn’t read again a version it couldn’t read', async () => {
    const { disk, doc, state } = await loaded();
    disk.write(PATH, new Uint8Array([0xff, 0xfe, 0x00]));
    await doc.checkForChanges();
    expect(state().problem).toContain('UTF-8');
    expect(doc.text()).toBe('one\n');
    const reads = () => disk.contents.get.mock.calls.filter(c => c[1]?.content).length;
    const before = reads();
    await doc.checkForChanges();
    expect(reads()).toBe(before);
  });

  it('leaves a failed poll alone', async () => {
    const { disk, doc, state } = await loaded();
    disk.remove(PATH);
    await doc.checkForChanges();
    expect(state()).toMatchObject({ problem: undefined, loaded: true });
  });
});

describe('renaming', () => {
  it('keeps the edits and saves at the new path', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => 'two');
    await doc.move('dir/new.txt', async () => disk.move(PATH, 'dir/new.txt'));
    expect(state()).toMatchObject({ path: 'dir/new.txt', dirty: true });
    await doc.save();
    expect(disk.read('dir/new.txt')).toBe('two');
    expect(disk.exists(PATH)).toBe(false);
  });

  it('holds a save until the move is done', async () => {
    const { disk, doc } = await loaded();
    doc.edited(() => 'two');
    let finish!: () => void;
    const moved = doc.move('dir/new.txt', async () => {
      await new Promise<void>(resolve => (finish = resolve));
      disk.move(PATH, 'dir/new.txt');
    });
    const save = doc.save();
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(disk.contents.save).not.toHaveBeenCalled();
    finish();
    await moved;
    await save;
    expect(disk.exists(PATH)).toBe(false);
    expect(disk.read('dir/new.txt')).toBe('two');
  });

  it('stays at the old path when the move fails', async () => {
    const { doc, state } = await loaded();
    await expect(
      doc.move('dir/new.txt', () => Promise.reject(new Error('already exists'))),
    ).rejects.toThrow('already exists');
    expect(state().path).toBe(PATH);
  });
});

describe('a server that doesn’t answer', () => {
  it('gives up on a read', async () => {
    const { disk, doc, state } = open();
    vi.useFakeTimers();
    disk.contents.get.mockImplementationOnce(() => new Promise(() => {}));
    const load = doc.load();
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    await load;
    expect(state().problem).toBe('The server didn’t answer the read.');
  });

  it('gives up on the look before a save, and writes nothing', async () => {
    const { disk, doc, state } = await loaded();
    vi.useFakeTimers();
    doc.edited(() => 'two');
    disk.contents.get.mockImplementationOnce(() => new Promise(() => {}));
    const save = doc.save();
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    expect(await save).toBe(false);
    expect(state().problem).toContain('didn’t answer the save');
    expect(disk.contents.save).not.toHaveBeenCalled();
  });

  it('keeps a later save’s version when an earlier one answers late', async () => {
    const { disk, doc, state } = await loaded();
    vi.useFakeTimers();
    doc.edited(() => 'first');
    const release = hold(disk.contents.save);
    const first = doc.save();
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    await first;
    doc.edited(() => 'second');
    expect(await doc.overwrite()).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    doc.edited(() => 'third');
    expect(await doc.save()).toBe(true);
    expect(state().conflict).toBeUndefined();
  });

  it('knows a late write as its own though a delete came and failed', async () => {
    const { disk, doc, state } = await loaded();
    vi.useFakeTimers();
    doc.edited(() => 'two');
    const release = hold(disk.contents.save);
    const save = doc.save();
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    await save;
    const undo = doc.discard();
    release();
    await vi.advanceTimersByTimeAsync(0);
    undo();
    expect(await doc.save()).toBe(true);
    expect(state().conflict).toBeUndefined();
  });
});

describe('when not to ask about the disk', () => {
  it('not before it has loaded, nor once discarded', async () => {
    const early = open();
    await early.doc.checkForChanges();
    expect(early.disk.contents.get).not.toHaveBeenCalled();
    const { disk, doc } = await loaded();
    doc.discard();
    const asked = disk.contents.get.mock.calls.length;
    await doc.checkForChanges();
    expect(disk.contents.get).toHaveBeenCalledTimes(asked);
  });

  it('ignores an answer that arrives while a save is under way', async () => {
    const { disk, doc, state } = await loaded();
    disk.write(PATH, 'theirs');
    const answer = hold(disk.contents.get);
    const poll = doc.checkForChanges();
    doc.edited(() => 'mine');
    const written = hold(disk.contents.save);
    const save = doc.overwrite();
    await vi.waitFor(() => expect(disk.contents.save).toHaveBeenCalled());
    answer();
    await poll;
    expect(state().conflict).toBeUndefined();
    written();
    await save;
  });

  it('sees a file become read-only, its time unchanged', async () => {
    const { disk, doc, state } = await loaded();
    disk.chmod(PATH, false);
    await doc.checkForChanges();
    expect(state().readOnly).toBe(true);
  });
});

describe('a file deleted and back', () => {
  async function deleted() {
    const made = await loaded();
    made.disk.remove(PATH);
    made.doc.edited(() => 'mine');
    await made.doc.save();
    expect(made.state().conflict).toBe('deleted');
    return made;
  }

  it('is not written over by Save Mine', async () => {
    const { disk, doc, state } = await deleted();
    disk.write(PATH, 'back');
    expect(await doc.overwrite()).toBe(false);
    expect(state()).toMatchObject({ conflict: 'changed', dirty: true });
    expect(disk.read(PATH)).toBe('back');
    // Asked about what is there now, it writes.
    expect(await doc.overwrite()).toBe(true);
    expect(disk.read(PATH)).toBe('mine');
  });

  it('is seen by the poll', async () => {
    const { disk, doc, state } = await deleted();
    await doc.checkForChanges();
    expect(state().conflict).toBe('deleted');
    disk.write(PATH, 'back');
    await doc.checkForChanges();
    expect(state().conflict).toBe('changed');
    expect(disk.read(PATH)).toBe('back');
  });
});

describe('a file moved away and back, unchanged', () => {
  it('is no longer called deleted', async () => {
    const { disk, doc, state } = await loaded();
    disk.move(PATH, 'elsewhere');
    doc.edited(() => 'mine');
    await doc.save();
    disk.move('elsewhere', PATH);
    await doc.checkForChanges();
    expect(state().conflict).toBe('changed');
  });
});

describe('after what failed', () => {
  it('reads on Try Again after a read failed, though a save had before', async () => {
    const { disk, doc } = await loaded();
    doc.edited(() => 'mine');
    disk.contents.save.mockRejectedValueOnce(new Error('disk full'));
    await doc.save();
    disk.contents.get.mockRejectedValueOnce(new Error('offline'));
    await doc.load();
    await doc.retry();
    expect(disk.contents.save).toHaveBeenCalledTimes(1);
  });

  it('keeps edits made since a read failed, on Try Again', async () => {
    const { disk, doc, state } = await loaded();
    disk.write(PATH, 'theirs');
    disk.contents.get.mockImplementationOnce(disk.contents.get.getMockImplementation()!);
    disk.contents.get.mockRejectedValueOnce(new Error('offline'));
    await doc.checkForChanges();
    expect(state().problem).toBe('offline');
    doc.edited(() => 'mine');
    await doc.retry();
    expect(doc.text()).toBe('mine');
    expect(state()).toMatchObject({ conflict: 'changed', dirty: true, problem: undefined });
  });

  it('keeps edits typed during a delete that fails as unsaved', async () => {
    const { doc, state } = await loaded();
    const undo = doc.discard();
    doc.edited(() => 'typed');
    undo();
    expect(state().dirty).toBe(true);
  });

  it('says a file that is gone, and a folder, in words', async () => {
    const gone = open();
    gone.disk.remove(PATH);
    await gone.doc.load();
    expect(gone.state().problem).toBe('The file no longer exists.');
    const folder = open();
    folder.disk.contents.get.mockResolvedValueOnce({ type: 'directory' } as never);
    await folder.doc.load();
    expect(folder.state().problem).toBe('This is a folder, not a file.');
  });

  it('refuses a large file of the in-browser backend whose size isn’t said', async () => {
    const { disk, doc, state } = open('x'.repeat(MAX_TEXT_FILE_BYTES + 1), { kind: 'browser' });
    const real = disk.contents.get.getMockImplementation()!;
    disk.contents.get.mockImplementation(async (path, options) => {
      const { size: _, ...model } = await real(path, options);
      return model as Contents.IModel;
    });
    await doc.load();
    expect(state()).toMatchObject({ loaded: false, problem: expect.stringContaining('over the') });
  });
});

describe('a rename of the file, or of a folder around it', () => {
  const NEXT = 'moons/notes.txt';
  const BROWSER = { kind: 'browser' } as const;
  /** A server keeps the file's time; the in-browser backend stamps it anew. */
  const rename = (disk: ReturnType<typeof textFiles>, config: BackendConfig | undefined) => () => {
    disk.move(PATH, NEXT);
    if (config) disk.write(NEXT, disk.read(NEXT));
    // A file's rename answers with the file, a folder's with the folder.
    return disk.contents.get(NEXT, { content: false });
  };
  const backends: [string, BackendConfig | undefined][] = [
    ['a server', undefined],
    ['the in-browser backend', BROWSER],
  ];

  it.each(backends)('saves without a false conflict on %s', async (_, config) => {
    const { disk, doc, state } = await loaded('one\n', config);
    await doc.move(NEXT, rename(disk, config));
    doc.edited(() => 'mine');
    expect(await doc.save()).toBe(true);
    expect(disk.read(NEXT)).toBe('mine');
    expect(state().conflict).toBeUndefined();
  });

  it.each(backends)('still asks about a change nobody has seen, on %s', async (_, config) => {
    const { disk, doc, state } = await loaded('one\n', config);
    disk.write(PATH, 'theirs');
    await doc.move(NEXT, rename(disk, config));
    doc.edited(() => 'mine');
    expect(await doc.save()).toBe(false);
    expect(state().conflict).toBe('changed');
    expect(disk.read(NEXT)).toBe('theirs');
  });

  it.each(backends)('keeps a conflict that is showing, on %s', async (_, config) => {
    const { disk, doc, state } = await loaded('one\n', config);
    doc.edited(() => 'mine');
    disk.write(PATH, 'theirs');
    await doc.checkForChanges();
    expect(state().conflict).toBe('changed');
    await doc.move(NEXT, rename(disk, config));
    expect(state().conflict).toBe('changed');
    expect(await doc.save()).toBe(false);
    expect(disk.read(NEXT)).toBe('theirs');
  });
});

describe('an editor that fails to show the new version', () => {
  it('doesn’t save over that version', async () => {
    const { disk, doc, state } = await loaded();
    disk.write(PATH, 'theirs');
    doc.onReplace = () => {
      throw new RangeError('Selection points outside of document');
    };
    await expect(doc.checkForChanges()).rejects.toThrow(RangeError);
    doc.edited(() => 'mine');
    expect(await doc.save()).toBe(false);
    expect(state().conflict).toBe('changed');
    expect(disk.read(PATH)).toBe('theirs');
  });
});

describe('a connected machine’s file', () => {
  it('is read, looked at and written through the machine’s mount', async () => {
    const config = { kind: 'ganymede', url: '', token: '', machine: 'europa' } as const;
    const asked: string[] = [];
    let modified = '2026-01-01T00:00:00Z';
    vi.stubGlobal('fetch', async (request: Request) => {
      const url = new URL(request.url);
      const content = url.searchParams.get('content');
      asked.push(`${request.method} ${url.pathname}${content === '0' ? ' (look)' : ''}`);
      if (request.method === 'PUT') modified = '2026-01-01T00:00:01Z';
      const model = {
        name: 'notes.txt',
        path: PATH,
        type: 'file',
        writable: true,
        created: modified,
        last_modified: modified,
        mimetype: 'text/plain',
        content: null,
        format: null,
      };
      return new Response(
        JSON.stringify(
          content === '1' ? { ...model, format: 'base64', content: btoa('one') } : model,
        ),
        { status: 200 },
      );
    });
    const serverSettings = settingsFor(config, window.location.origin);
    const services = {
      contents: new ContentsManager({ serverSettings }),
    } as unknown as ServiceManager.IManager;
    const doc = new TextDocument(fakeBackend(services, config), PATH);
    await doc.load();
    expect(doc.text()).toBe('one');
    doc.edited(() => 'two');
    expect(await doc.save()).toBe(true);
    const at = `/machines/europa/api/contents/${PATH}`;
    expect(asked).toEqual([`GET ${at} (look)`, `GET ${at}`, `GET ${at} (look)`, `PUT ${at}`]);
  });
});

describe('a save nothing answers', () => {
  it('may still land, until the next save', async () => {
    const made = textFiles({ 'a.py': 'a' });
    const doc = new TextDocument(
      fakeBackend({ contents: made.contents } as unknown as ServiceManager.IManager),
      'a.py',
    );
    await doc.load();
    made.contents.save.mockImplementationOnce(() => new Promise(() => {}));
    doc.edited(() => 'b');
    vi.useFakeTimers();
    const saving = doc.save();
    await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS);
    expect(await saving).toBe(false);
    expect(doc.lastSave).toBe('unsure');
    vi.useRealTimers();
    expect(await doc.save()).toBe(true);
    expect(doc.lastSave).toBe('written');
  });
});

describe('a machine the mount hasn’t mounted (#1614)', () => {
  const MESSAGE = 'No machine "abc" is mounted';
  const unmounted = () =>
    ServerConnection.ResponseError.create(
      new Response(JSON.stringify({ message: MESSAGE }), { status: 404 }),
    );

  it('says so on a read', async () => {
    const { disk, doc, state } = open();
    disk.contents.get.mockRejectedValueOnce(await unmounted());
    await doc.load();
    expect(state().problem).toBe(MESSAGE);
  });

  it('keeps the edits unsaved, and Try Again saves once it answers', async () => {
    const { disk, doc, state } = await loaded();
    doc.edited(() => 'two');
    disk.contents.get.mockRejectedValueOnce(await unmounted());
    expect(await doc.save()).toBe(false);
    expect(state()).toMatchObject({
      problem: `The file could not be saved: ${MESSAGE}`,
      conflict: undefined,
      dirty: true,
    });
    expect(disk.contents.save).not.toHaveBeenCalled();
    await doc.retry();
    expect(disk.contents.save).toHaveBeenCalledTimes(1);
    expect(disk.read(PATH)).toBe('two');
    expect(state()).toMatchObject({ problem: undefined, dirty: false });
  });

  it('doesn’t write a deleted file again (Save Mine)', async () => {
    const { disk, doc, state } = await loaded();
    disk.remove(PATH);
    doc.edited(() => 'mine');
    await doc.save();
    disk.contents.get.mockRejectedValueOnce(await unmounted());
    expect(await doc.overwrite()).toBe(false);
    expect(state().problem).toBe(`The file could not be saved: ${MESSAGE}`);
    expect(disk.contents.save).not.toHaveBeenCalled();
  });

  it('is not what the browser’s storage says of a file that is gone', async () => {
    const { disk, doc, state } = await loaded('one\n', { kind: 'browser' });
    disk.contents.get.mockRejectedValue(
      new ServerConnection.ResponseError(
        new Response(null, { status: 404, statusText: 'Not Found' }),
        `Path ${PATH} does not exist.`,
      ),
    );
    await doc.load();
    expect(state().problem).toBe('The file no longer exists.');
    doc.edited(() => 'mine');
    expect(await doc.save()).toBe(false);
    expect(state().conflict).toBe('deleted');
    expect(disk.contents.save).not.toHaveBeenCalled();
  });
});
