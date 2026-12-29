import { describe, expect, it, vi } from 'vitest';
import type { Contents, ServiceManager, Session } from '@jupyterlab/services';
import type { NotebookController } from '../components/NotebookPane';
import { fakeBackend } from '../test/fakes';
import { textFiles } from '../test/text-files';
import { TextDocument } from './text-document';
import { deletePrompt, fileActions, within } from './file-actions';

function contents(existing: string[] = []) {
  return {
    get: vi.fn(async (path: string) => {
      if (!existing.includes(path)) throw new Error('Not found');
      return { path };
    }),
    rename: vi.fn(async () => ({})),
    copy: vi.fn(async () => ({})),
    delete: vi.fn(async () => {}),
    newUntitled: vi.fn(async () => ({ path: 'moons/Untitled Folder' })),
  };
}

const undo = vi.fn();

/** Running sessions at `paths`; each move is recorded as [from, to]. */
function sessions(paths: string[] = [], startedElsewhere: string[] = []) {
  const moves: [string, string][] = [];
  const disposed: string[] = [];
  return {
    moves,
    disposed,
    // The next poll finds sessions another client started.
    refreshRunning: vi.fn(async () => void paths.push(...startedElsewhere.splice(0))),
    running: () =>
      paths.map(path => ({ id: path, path, name: '', type: 'notebook' }))[Symbol.iterator](),
    connectTo: vi.fn(({ model }: { model: { path: string } }) => ({
      setPath: vi.fn(async (to: string) => void moves.push([model.path, to])),
      setName: vi.fn(async () => {}),
      dispose: () => disposed.push(model.path),
    })),
  };
}

function controller(path: string, over: Partial<NotebookController> = {}) {
  return {
    path,
    dirty: false,
    save: vi.fn(async () => true),
    rename: vi.fn(async () => true),
    discard: vi.fn(() => undo),
    moved: vi.fn(async (_next: string, move: () => Promise<unknown>) => void (await move())),
    ...over,
  } as unknown as NotebookController;
}

function setup(
  openPath?: string,
  c?: NotebookController,
  existing?: string[],
  running?: ReturnType<typeof sessions>,
) {
  const fake = contents(existing);
  let open = openPath;
  const setOpenPath = vi.fn((update: (p: string | undefined) => string | undefined) => {
    open = update(open);
  });
  const opened = () => open;
  const onMoved = vi.fn();
  const actions = fileActions({
    contents: fake as unknown as Contents.IManager,
    sessions: running as unknown as Session.IManager | undefined,
    openPath,
    controller: c,
    setOpenPath,
    onMoved,
  });
  return { fake, setOpenPath, opened, actions, onMoved };
}

const nb = (path: string) => ({ path, name: path.split('/').pop()!, type: 'notebook' as const });
const dir = (path: string) => ({ path, name: path.split('/').pop()!, type: 'directory' as const });
const file = (path: string) => ({ path, name: path.split('/').pop()!, type: 'file' as const });

/** A stand-in for the text editor's document (#1488). */
function textDoc(path: string, dirty = false, saves = true) {
  const d = {
    path,
    dirty,
    save: vi.fn(async () => saves),
    discard: vi.fn(() => undo),
    move: vi.fn(async (to: string, move: () => Promise<unknown>) => {
      await move();
      d.path = to;
    }),
  };
  return d;
}

function setupText(openPath: string, d: ReturnType<typeof textDoc>) {
  const fake = contents();
  let open: string | undefined = openPath;
  const actions = fileActions({
    contents: fake as unknown as Contents.IManager,
    openPath,
    document: d as unknown as TextDocument,
    setOpenPath: update => (open = update(open)),
  });
  return { fake, actions, opened: () => open };
}

describe('with a text file in the editor (#1488)', () => {
  it('moves a folder holding it through its document, keeping edits unsaved', async () => {
    const d = textDoc('moons/io.txt', true);
    const { actions, fake, opened } = setupText('moons/io.txt', d);
    expect(await actions.rename(dir('moons'), 'planets')).toBe(true);
    expect(d.move).toHaveBeenCalledWith('planets/io.txt', expect.any(Function));
    expect(fake.rename).toHaveBeenCalledWith('moons', 'planets');
    expect(d.save).not.toHaveBeenCalled();
    expect(opened()).toBe('planets/io.txt');
  });

  it('saves first when the new name makes it a notebook, or refuses', async () => {
    const saved = textDoc('a.txt', true);
    await setupText('a.txt', saved).actions.rename(file('a.txt'), 'a.ipynb');
    expect(saved.save).toHaveBeenCalled();
    const failed = textDoc('a.txt', true, false);
    const { actions, fake } = setupText('a.txt', failed);
    await expect(actions.rename(file('a.txt'), 'a.ipynb')).rejects.toThrow('couldn’t be saved');
    expect(fake.rename).not.toHaveBeenCalled();
  });

  it('saves before a duplicate', async () => {
    const d = textDoc('a.txt', true);
    await setupText('a.txt', d).actions.duplicate(file('a.txt'));
    expect(d.save).toHaveBeenCalled();
    const failed = textDoc('a.txt', true, false);
    const { actions, fake } = setupText('a.txt', failed);
    await expect(actions.duplicate(file('a.txt'))).rejects.toThrow('couldn’t be saved');
    expect(fake.copy).not.toHaveBeenCalled();
  });

  it('discards it for a delete, and takes that back when the delete fails', async () => {
    const d = textDoc('moons/io.txt', true);
    const { actions, opened } = setupText('moons/io.txt', d);
    await actions.remove(dir('moons'));
    expect(d.discard).toHaveBeenCalled();
    expect(opened()).toBeUndefined();
    undo.mockClear();
    const kept = textDoc('a.txt', true);
    const failing = setupText('a.txt', kept);
    failing.fake.delete.mockRejectedValueOnce(new Error('no'));
    await expect(failing.actions.remove(file('a.txt'))).rejects.toThrow('no');
    expect(undo).toHaveBeenCalled();
    expect(failing.opened()).toBe('a.txt');
  });
});

describe('fileActions', () => {
  it('renames a notebook, adding .ipynb', async () => {
    const { fake, actions } = setup();
    expect(await actions.rename(nb('moons/Io.ipynb'), 'Europa')).toBe(true);
    expect(fake.rename).toHaveBeenCalledWith('moons/Io.ipynb', 'moons/Europa.ipynb');
  });

  it('renames other files and folders as typed', async () => {
    const { fake, actions } = setup();
    await actions.rename(file('notes.txt'), 'notes.md');
    expect(fake.rename).toHaveBeenCalledWith('notes.txt', 'notes.md');
    await actions.rename(dir('moons'), 'satellites');
    expect(fake.rename).toHaveBeenLastCalledWith('moons', 'satellites');
  });

  it('refuses a name that is taken', async () => {
    const { fake, actions, onMoved } = setup(undefined, undefined, ['Europa.ipynb']);
    await expect(actions.rename(nb('Io.ipynb'), 'Europa')).rejects.toThrow(/already exists/);
    expect(fake.rename).not.toHaveBeenCalled();
    expect(onMoved).not.toHaveBeenCalled();
  });

  it('tells each move and delete it made, with or without the open notebook in it', async () => {
    const { actions, onMoved } = setup();
    await actions.rename(dir('moons'), 'satellites');
    expect(onMoved).toHaveBeenLastCalledWith('moons', 'satellites');
    await actions.remove(dir('satellites'));
    expect(onMoved).toHaveBeenLastCalledWith('satellites', null);
    const c = controller('moons/Io.ipynb');
    const held = setup('moons/Io.ipynb', c);
    await held.actions.rename(dir('moons'), 'satellites');
    expect(held.onMoved).toHaveBeenLastCalledWith('moons', 'satellites');
  });

  it('renames the open notebook through its controller, which keeps it open', async () => {
    const c = controller('Io.ipynb');
    const { fake, actions } = setup('Io.ipynb', c);
    await actions.rename(nb('Io.ipynb'), 'Europa');
    expect(c.rename).toHaveBeenCalledWith('Europa', { throws: true });
    expect(fake.rename).not.toHaveBeenCalled();
  });

  it('says in the sidebar why the open notebook’s own rename failed', async () => {
    // The pane shows it too; on a phone, under the sidebar.
    const c = controller('Io.ipynb', {
      rename: vi.fn(async (_input: string, options?: { throws?: boolean }) => {
        if (options?.throws) throw new Error('“Europa.ipynb” already exists.');
        return false;
      }),
    });
    const { actions } = setup('Io.ipynb', c);
    await expect(actions.rename(nb('Io.ipynb'), 'Europa')).rejects.toThrow(/already exists/);
  });

  it('moves the session of a notebook that isn’t open with it', async () => {
    const running = sessions(['moons/Io.ipynb', 'moons/Europa.ipynb']);
    const { actions } = setup(undefined, undefined, [], running);
    await actions.rename(nb('moons/Io.ipynb'), 'Ganymede');
    expect(running.moves).toEqual([['moons/Io.ipynb', 'moons/Ganymede.ipynb']]);
    expect(running.disposed).toEqual(['moons/Io.ipynb']);
  });

  it('moves the sessions in a folder, but the open notebook’s through its pane', async () => {
    const running = sessions(['moons/Io.ipynb', 'moons/inner/Europa.ipynb', 'Callisto.ipynb']);
    const c = controller('moons/Io.ipynb');
    const { actions } = setup('moons/Io.ipynb', c, [], running);
    await actions.rename(dir('moons'), 'satellites');
    expect(c.moved).toHaveBeenCalledWith('satellites/Io.ipynb', expect.any(Function));
    expect(running.moves).toEqual([['moons/inner/Europa.ipynb', 'satellites/inner/Europa.ipynb']]);
  });

  it('moves a session started elsewhere since the last poll, without handling its comms', async () => {
    const running = sessions([], ['moons/Io.ipynb']);
    const { actions } = setup(undefined, undefined, [], running);
    await actions.rename(nb('moons/Io.ipynb'), 'Ganymede');
    expect(running.moves).toEqual([['moons/Io.ipynb', 'moons/Ganymede.ipynb']]);
    expect(running.connectTo).toHaveBeenCalledWith(
      expect.objectContaining({ kernelConnectionOptions: { handleComms: false } }),
    );
  });

  it('moves no session when the rename fails', async () => {
    const running = sessions(['Io.ipynb']);
    const { actions } = setup(undefined, undefined, ['Europa.ipynb'], running);
    await expect(actions.rename(nb('Io.ipynb'), 'Europa')).rejects.toThrow(/already exists/);
    expect(running.connectTo).not.toHaveBeenCalled();
  });

  it('saves the open notebook before moving its folder, and follows it', async () => {
    const c = controller('moons/Io.ipynb', { dirty: true });
    const { fake, setOpenPath, opened, actions } = setup('moons/Io.ipynb', c);
    await actions.rename(dir('moons'), 'satellites');
    expect(c.save).toHaveBeenCalled();
    expect(fake.rename).toHaveBeenCalledWith('moons', 'satellites');
    // Its later edits and its kernel go to the new path before it reopens.
    expect(c.moved).toHaveBeenCalledWith('satellites/Io.ipynb', expect.any(Function));
    expect(opened()).toBe('satellites/Io.ipynb');
    expect(vi.mocked(c.moved).mock.invocationCallOrder[0]).toBeLessThan(
      setOpenPath.mock.invocationCallOrder[0],
    );
  });

  it('leaves another notebook open if one was opened while the folder moved', async () => {
    let finish!: () => void;
    const c = controller('moons/Io.ipynb', {
      moved: vi.fn(async (_next: string, move: () => Promise<unknown>) => {
        await move();
        await new Promise<void>(r => (finish = r));
      }),
    });
    const { setOpenPath, opened, actions } = setup('moons/Io.ipynb', c);
    const renaming = actions.rename(dir('moons'), 'satellites');
    await vi.waitFor(() => expect(finish).toBeDefined());
    // The rename field committed on blur: a click on Europa.
    setOpenPath(() => 'Europa.ipynb');
    finish();
    await renaming;
    expect(opened()).toBe('Europa.ipynb');
  });

  describe('an open data file (#671)', () => {
    const csv = (path: string) => ({ path, name: path.split('/').pop()!, type: 'file' as const });

    it('renames the open file and the page follows it', async () => {
      const { fake, opened, actions } = setup('moons/Io.csv');
      expect(await actions.rename(csv('moons/Io.csv'), 'Europa.csv')).toBe(true);
      expect(fake.rename).toHaveBeenCalledWith('moons/Io.csv', 'moons/Europa.csv');
      expect(opened()).toBe('moons/Europa.csv');
    });

    it('renames a folder holding it, and the page follows', async () => {
      const { fake, opened, actions } = setup('moons/Io.csv');
      await actions.rename(dir('moons'), 'satellites');
      expect(fake.rename).toHaveBeenCalledWith('moons', 'satellites');
      expect(opened()).toBe('satellites/Io.csv');
    });

    it('deletes the open file, or a folder holding it, and closes it', async () => {
      const one = setup('moons/Io.csv');
      await one.actions.remove(csv('moons/Io.csv'));
      expect(one.fake.delete).toHaveBeenCalledWith('moons/Io.csv');
      expect(one.opened()).toBeUndefined();
      const folder = setup('moons/Io.csv');
      await folder.actions.remove(dir('moons'));
      expect(folder.opened()).toBeUndefined();
    });

    it('leaves another open path alone', async () => {
      const { opened, actions } = setup('Io.csv');
      await actions.remove(csv('other.csv'));
      expect(opened()).toBe('Io.csv');
    });
  });

  it('won’t move a folder whose open notebook is still loading', async () => {
    // The controller reported is the last notebook's, not the one opening.
    const { fake, setOpenPath, actions } = setup('moons/Io.ipynb', controller('Europa.ipynb'));
    await expect(actions.rename(dir('moons'), 'satellites')).rejects.toThrow(/still loading/);
    expect(fake.rename).not.toHaveBeenCalled();
    expect(setOpenPath).not.toHaveBeenCalled();
  });

  it('won’t rename or delete the open notebook while it is still loading', async () => {
    const { fake, actions } = setup('moons/Io.ipynb', controller('Europa.ipynb'));
    await expect(actions.rename(nb('moons/Io.ipynb'), 'Ganymede')).rejects.toThrow(/still loading/);
    await expect(actions.remove(nb('moons/Io.ipynb'))).rejects.toThrow(/still loading/);
    expect(fake.rename).not.toHaveBeenCalled();
    expect(fake.delete).not.toHaveBeenCalled();
  });

  it('saves the open notebook before duplicating it', async () => {
    const c = controller('moons/Io.ipynb', { dirty: true });
    const { fake, actions } = setup('moons/Io.ipynb', c);
    await actions.duplicate(nb('moons/Io.ipynb'));
    expect(c.save).toHaveBeenCalled();
    expect(vi.mocked(c.save).mock.invocationCallOrder[0]).toBeLessThan(
      fake.copy.mock.invocationCallOrder[0]!,
    );
  });

  it('won’t move a folder whose open notebook didn’t save', async () => {
    const c = controller('moons/Io.ipynb', { dirty: true, save: vi.fn(async () => false) });
    const { fake, actions } = setup('moons/Io.ipynb', c);
    await expect(actions.rename(dir('moons'), 'satellites')).rejects.toThrow(/couldn’t be saved/);
    expect(fake.rename).not.toHaveBeenCalled();
  });

  it('duplicates beside the file', async () => {
    const { fake, actions } = setup();
    await actions.duplicate(nb('moons/Io.ipynb'));
    expect(fake.copy).toHaveBeenCalledWith('moons/Io.ipynb', 'moons');
  });

  it('closes the open notebook, unsaved, before deleting it or its folder', async () => {
    const c = controller('moons/Io.ipynb', { dirty: true });
    const { fake, setOpenPath, opened, actions } = setup('moons/Io.ipynb', c);
    await actions.remove(nb('Europa.ipynb'));
    expect(setOpenPath).not.toHaveBeenCalled();
    await actions.remove(dir('moons'));
    expect(c.discard).toHaveBeenCalled();
    expect(c.save).not.toHaveBeenCalled();
    expect(opened()).toBeUndefined();
    expect(fake.delete).toHaveBeenLastCalledWith('moons');
  });

  it('leaves another notebook open if one was opened while the delete ran', async () => {
    let finish!: () => void;
    const c = controller('moons/Io.ipynb');
    const { fake, setOpenPath, opened, actions } = setup('moons/Io.ipynb', c);
    fake.delete.mockImplementationOnce(() => new Promise<void>(r => (finish = r)));
    const removing = actions.remove(dir('moons'));
    await vi.waitFor(() => expect(finish).toBeDefined());
    setOpenPath(() => 'Europa.ipynb');
    finish();
    await removing;
    expect(opened()).toBe('Europa.ipynb');
  });

  it('keeps the open notebook, and saving, when the delete fails', async () => {
    undo.mockClear();
    const c = controller('moons/Io.ipynb', { dirty: true });
    const { fake, setOpenPath, actions } = setup('moons/Io.ipynb', c);
    fake.delete.mockRejectedValueOnce(new Error('Forbidden'));
    await expect(actions.remove(dir('moons'))).rejects.toThrow('Forbidden');
    expect(c.discard).toHaveBeenCalled();
    expect(undo).toHaveBeenCalled();
    expect(setOpenPath).not.toHaveBeenCalled();
  });

  it('tells nobody of a delete that failed, so the DuckDB console in that folder stays open', async () => {
    // The page closes the console from `onMoved(path, null)` (#679), so it must not hear it.
    const { fake, setOpenPath, actions, onMoved } = setup();
    fake.delete.mockRejectedValueOnce(new Error('Forbidden'));
    await expect(actions.remove(dir('moons'))).rejects.toThrow('Forbidden');
    expect(onMoved).not.toHaveBeenCalled();
    expect(setOpenPath).not.toHaveBeenCalled();
    // The next delete that works is told.
    await actions.remove(dir('moons'));
    expect(onMoved).toHaveBeenCalledWith('moons', null);
  });

  it('makes an untitled folder', async () => {
    const { fake, actions } = setup();
    expect(await actions.newFolder('moons')).toBe('moons/Untitled Folder');
    expect(fake.newUntitled).toHaveBeenCalledWith({ type: 'directory', path: 'moons' });
  });
});

describe('within', () => {
  it('matches the path and what is inside it', () => {
    expect(within('moons/Io.ipynb', 'moons')).toBe(true);
    expect(within('moons', 'moons')).toBe(true);
    expect(within('moonshine/Io.ipynb', 'moons')).toBe(false);
    expect(within(undefined, 'moons')).toBe(false);
  });
});

describe('deletePrompt', () => {
  it('names what goes', () => {
    expect(deletePrompt(nb('Io.ipynb'))).toMatch(/^Delete “Io”\?/);
    expect(deletePrompt(dir('moons'))).toMatch(/^Delete the folder “moons” and everything in it\?/);
  });
});

// The real document: what a move answers with decides what the next save sees.
describe('a folder renamed around a text file (#1488)', () => {
  it.each(['ganymede', 'browser'] as const)('saves after it on %s', async kind => {
    const disk = textFiles({ 'moons/io.txt': 'one' });
    let folderTime = 0;
    const manager = {
      ...disk.contents,
      get: vi.fn(async (path: string, options?: Contents.IFetchOptions) => {
        if (path === 'planets') throw Object.assign(new Error('no'), { response: { status: 404 } });
        return disk.contents.get(path, options);
      }),
      rename: vi.fn(async () => {
        disk.move('moons/io.txt', 'planets/io.txt');
        // The in-browser backend stamps each file as it renames it.
        if (kind === 'browser') disk.write('planets/io.txt', 'one');
        return { last_modified: new Date(Date.UTC(2027, 0, ++folderTime)).toISOString() };
      }),
    };
    const services = { contents: manager } as unknown as ServiceManager.IManager;
    const config = kind === 'browser' ? { kind } : { kind, url: '', token: '' };
    const doc = new TextDocument(fakeBackend(services, config), 'moons/io.txt');
    await doc.load();
    doc.edited(() => 'mine');
    await fileActions({
      contents: manager as unknown as Contents.IManager,
      openPath: 'moons/io.txt',
      document: doc,
      setOpenPath: () => {},
    }).rename(dir('moons'), 'planets');
    await doc.checkForChanges();
    expect(doc.snapshot().conflict).toBeUndefined();
    expect(await doc.save()).toBe(true);
    expect(disk.read('planets/io.txt')).toBe('mine');
  });
});
