/**
 * The project a text file is in (#1538), which the language servers are told
 * as a workspace folder: pyright reads its settings, and finds references in
 * files that aren't open, only in such a folder. The server's root isn't
 * named instead: it may be `/`, and a server reads all of a folder.
 */
import { decodedUri } from './workspace';

const PYTHON = ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'setup.cfg'];
const SCRIPT = ['tsconfig.json', 'jsconfig.json', 'package.json'];

/** The files that mark a project, by language id. */
const PROJECT_FILES: Record<string, readonly string[]> = {
  python: PYTHON,
  typescript: SCRIPT,
  typescriptreact: SCRIPT,
  javascript: SCRIPT,
  javascriptreact: SCRIPT,
  rust: ['Cargo.toml'],
  go: ['go.mod'],
};

export interface Entry {
  name: string;
  /** A contents model's type. */
  type: string;
}

/** What is in the folder at a contents path; '' is the server's root. */
export type ListFolder = (path: string) => Promise<readonly Entry[]>;

export const hasProjects = (languageId: string): boolean =>
  Object.hasOwn(PROJECT_FILES, languageId);

/** Whether `rootUri` is a filesystem's own root: `/` or a Windows drive. */
const isFilesystemRoot = (rootUri: string) =>
  /^file:\/\/\/([a-z]:\/?)?$/i.test(decodedUri(rootUri));

/**
 * The contents path of the nearest folder, at or above the file at `path`,
 * with a project file for its language; null when there is none under the
 * server's root, or `signal` aborts.
 */
export async function findProject(
  path: string,
  languageId: string,
  rootUri: string,
  list: ListFolder,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!hasProjects(languageId)) return null;
  const files = PROJECT_FILES[languageId]!;
  const folders = path.split('/').filter(Boolean).slice(0, -1);
  const top = isFilesystemRoot(rootUri) ? 1 : 0;
  for (let depth = folders.length; depth >= top; depth--) {
    if (signal?.aborted) return null;
    const folder = folders.slice(0, depth).join('/');
    let entries: readonly Entry[] = [];
    try {
      entries = await list(folder);
    } catch {
      // A folder that can't be listed has no project file to show.
    }
    if (signal?.aborted) return null;
    if (entries.some(e => e.type !== 'directory' && files.includes(e.name))) return folder;
  }
  return null;
}
