/**
 * New Text File (#1599): the path from the name the user typed, and the
 * empty file made there through the contents API.
 */
import type { Contents } from '@jupyterlab/services';
import { checkName, lookUp, notFound, takenMessage } from './rename';
import { status } from './saver';

/** The name the fields start with. */
export const NEW_TEXT_FILE_NAME = 'untitled.txt';

/**
 * The path of a new text file named `input` in the folder `dir` ('' for the
 * root), or undefined when nothing was typed. Throws when it can't be one.
 */
export function newFilePath(dir: string, input: string): string | undefined {
  const name = input.trim();
  if (!name) return undefined;
  checkName(name);
  if (name.toLowerCase().endsWith('.ipynb')) {
    throw new Error('New Notebook makes notebooks. Choose another extension.');
  }
  return dir ? `${dir}/${name}` : name;
}

/**
 * Makes an empty text file named `input` in `dir` and resolves with its path,
 * or undefined when nothing was typed. Refuses a name that is taken, matching
 * case as the disk does.
 *
 * On a server the file is made untitled and renamed, as Ganymede's rename
 * never replaces; a standard Jupyter server checks first, so a file made at
 * the same moment may be replaced. If the rename fails, the untitled file is
 * deleted only when the rename can't have landed or nothing is at the name.
 * With `inBrowser` (browser storage) the file is saved straight to the name,
 * as that drive's rename replaces.
 */
export async function createTextFile(
  contents: Contents.IManager,
  dir: string,
  input: string,
  { inBrowser = false }: { inBrowser?: boolean } = {},
): Promise<string | undefined> {
  const path = newFilePath(dir, input);
  if (path === undefined) return undefined;
  const taken = () => new Error(takenMessage(path.split('/').pop()!));
  if (await lookUp(contents, path)) throw taken();
  if (inBrowser) {
    return (await contents.save(path, { type: 'file', format: 'text', content: '' })).path;
  }
  const made = await contents.newUntitled({ type: 'file', path: dir, ext: '.txt' });
  if (made.path === path) return made.path;
  try {
    return (await contents.rename(made.path, path)).path;
  } catch (e) {
    const conflict = status(e) === 409;
    return cleanUp(contents, made, path, conflict ? taken() : e, conflict);
  }
}

/**
 * After renaming `untitled` to `path` failed with `why`: resolves with `path`
 * when the rename turns out to have landed, and otherwise deletes the untitled
 * file and throws `why`. A `conflict` (409) means the rename didn't land.
 *
 * Otherwise only its answer may have been lost, and another client may have
 * made a new file of the untitled name since, so the name is looked up before
 * anything is deleted. When that finds something and the two names differ only
 * in case, the untitled name is looked up too: the rename landed if nothing
 * answers for it.
 */
async function cleanUp(
  contents: Contents.IManager,
  untitled: Contents.IModel,
  path: string,
  why: unknown,
  conflict: boolean,
): Promise<string> {
  if (!conflict) {
    const there = await lookUp(contents, path).catch((e: unknown) => {
      throw mayBeLeft(why, untitled.name, e);
    });
    if (there) {
      // On a disk that ignores case, the untitled file itself answers for a
      // name that differs only in case. On one that matches case, it is gone
      // once the rename has landed.
      if (path.toLowerCase() === untitled.path.toLowerCase()) {
        const still = await lookUp(contents, untitled.path).catch((e: unknown) => {
          throw mayBeLeft(why, untitled.name, e);
        });
        if (still) throw mayBeLeft(why, untitled.name, why);
      }
      return path;
    }
  }
  try {
    await contents.delete(untitled.path);
  } catch (e) {
    if (!notFound(e)) throw mayBeLeft(why, untitled.name, e);
    // It is gone: the rename may have landed after the look-up.
    if (!conflict) {
      const there = await lookUp(contents, path).catch(() => {
        // Safe to drop: the rename's failure is thrown below.
        return undefined;
      });
      if (there) return path;
    }
  }
  throw why;
}

/** `why`, saying that the untitled file `name` may still be there. */
function mayBeLeft(why: unknown, name: string, cause: unknown): Error {
  const first = why instanceof Error ? why.message : String(why);
  const end = /[.!?]$/.test(first) ? '' : '.';
  return new Error(`${first}${end} An untitled file may have been left: “${name}”.`, { cause });
}
