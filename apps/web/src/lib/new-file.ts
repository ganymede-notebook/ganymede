/**
 * New Text File (#1599): the path from the name the user typed, and the
 * empty file made there through the contents API, which has no create-only
 * save (`createTextFile`).
 */
import type { Contents } from '@jupyterlab/services';
import { checkName, lookUp, takenMessage } from './rename';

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
 * case as the disk does. The look-up and the save are two requests, so on a
 * server a file made there in between may be replaced.
 */
export async function createTextFile(
  contents: Contents.IManager,
  dir: string,
  input: string,
): Promise<string | undefined> {
  const path = newFilePath(dir, input);
  if (path === undefined) return undefined;
  if (await lookUp(contents, path)) throw new Error(takenMessage(path.split('/').pop()!));
  const made = await contents.save(path, { type: 'file', format: 'text', content: '' });
  return made.path;
}
