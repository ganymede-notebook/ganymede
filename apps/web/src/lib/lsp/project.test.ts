import { describe, expect, it, vi } from 'vitest';
import { findProject, type Entry } from './project';

/** A server's folders: the names in each, one ending in `/` for a folder. */
const tree = (folders: Record<string, string[]>) =>
  vi.fn((path: string): Promise<Entry[]> => {
    const names = folders[path];
    if (!names) return Promise.reject(new Error(`no ${path}`));
    return Promise.resolve(
      names.map(name => ({
        name: name.replace(/\/$/, ''),
        type: name.endsWith('/') ? 'directory' : 'file',
      })),
    );
  });

const find = (
  path: string,
  language: string,
  list: ReturnType<typeof tree>,
  rootUri = 'file:///home/me',
) => findProject(path, language, rootUri, list);

describe('findProject', () => {
  it('takes the nearest folder with a project file, one listing a level', async () => {
    const list = tree({
      'a/b/c': ['x.py'],
      'a/b': ['setup.cfg'],
      a: ['pyproject.toml'],
      '': ['setup.py'],
    });
    expect(await find('a/b/c/x.py', 'python', list)).toBe('a/b');
    expect(list.mock.calls).toEqual([['a/b/c'], ['a/b']]);
  });

  it.each([
    ['python', 'pyproject.toml'],
    ['python', 'pyrightconfig.json'],
    ['python', 'setup.py'],
    ['python', 'setup.cfg'],
    ['typescript', 'tsconfig.json'],
    ['typescriptreact', 'jsconfig.json'],
    ['javascript', 'package.json'],
    ['javascriptreact', 'tsconfig.json'],
    ['rust', 'Cargo.toml'],
    ['go', 'go.mod'],
  ])('knows a %s project by %s', async (language, file) => {
    expect(await find('p/x', language, tree({ p: [file] }))).toBe('p');
  });

  it('passes over another language’s project, and a folder of a project file’s name', async () => {
    const list = tree({
      'a/b/c': ['package.json', 'Cargo.toml'],
      'a/b': ['pyproject.toml/'],
      a: ['pyproject.toml'],
    });
    expect(await find('a/b/c/x.py', 'python', list)).toBe('a');
  });

  it('looks up to the server’s root, and may name it', async () => {
    const list = tree({ a: [], '': ['go.mod'] });
    expect(await find('a/x.go', 'go', list)).toBe('');
    expect(await find('a/x.go', 'go', tree({ a: [], '': [] }))).toBeNull();
  });

  it.each(['file:///', 'file:///C:/', 'file:///c%3A/', 'file:///D:'])(
    'never names a filesystem’s root, %s',
    async rootUri => {
      const list = tree({ a: [], '': ['go.mod'] });
      expect(await find('a/x.go', 'go', list, rootUri)).toBeNull();
      expect(list.mock.calls).toEqual([['a']]);
    },
  );

  it('goes on up past a folder it can’t list', async () => {
    expect(await find('a/b/x.go', 'go', tree({ a: ['go.mod'] }))).toBe('a');
  });

  it('asks nothing for a language with no project files', async () => {
    const list = tree({ '': ['package.json'] });
    expect(await find('a/x.css', 'css', list)).toBeNull();
    expect(await find('a/x', 'constructor', list)).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it('stops when aborted', async () => {
    const abort = new AbortController();
    const list = vi.fn((): Promise<Entry[]> => {
      abort.abort();
      return Promise.resolve([{ name: 'go.mod', type: 'file' }]);
    });
    expect(await findProject('a/b/x.go', 'go', 'file:///r', list, abort.signal)).toBeNull();
    expect(await findProject('a/b/x.go', 'go', 'file:///r', list, abort.signal)).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
  });
});
