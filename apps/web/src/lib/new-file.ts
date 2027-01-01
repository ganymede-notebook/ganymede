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
 * the same moment may be replaced. With `inBrowser` (browser storage) it is
 * saved straight to the name: that drive picks an untitled name without
 * looking, over any file that has it, and its rename replaces too.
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
    const why = conflict ? taken() : e;
    try {
      await contents.delete(made.path);
    } catch (left) {
      if (!notFound(left)) {
        const first = why instanceof Error ? why.message : String(why);
        const end = /[.!?]$/.test(first) ? '' : '.';
        throw new Error(`${first}${end} An untitled file may have been left: “${made.name}”.`, {
          cause: left,
        });
      }
      // It is gone: the rename may have landed and only its answer was lost.
      if (conflict) throw why;
      const there = await lookUp(contents, path).catch(() => {
        // Safe to drop: the rename's failure is thrown below.
        return undefined;
      });
      if (there) return path;
    }
    throw why;
  }
}
