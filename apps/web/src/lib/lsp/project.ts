/**
 * The project a text file (#1538) or a notebook (#1552) is in, which the
 * language servers are told as a workspace folder: pyright reads its settings,
 * and finds references in files that aren't open, only in such a folder. The
 * server's root isn't named instead: it may be `/`, and a server reads all of
 * a folder.
 */
import { fileUri } from './file-uri';
import type { LanguageServerStatus } from './status';
import { decodedUri } from './workspace';

/** How long a document waits for its project to be found. */
export const PROJECT_WAIT_MS = 2000;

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

/**
 * The search for a document's project, while the document waits for it, so
 * that the servers first read it as the project's: for a slow listing only
 * `PROJECT_WAIT_MS`. `release` shows the document.
 */
export function projectSearch(release: () => void) {
  let search: AbortController | undefined;
  /** While the document waits for that search. */
  let held: ReturnType<typeof setTimeout> | undefined;
  let locating: Promise<void> | undefined;
  let settle: (() => void) | undefined;

  /** Wait no longer for the project: the search goes on. */
  const unhold = () => {
    clearTimeout(held);
    held = undefined;
  };
  const done = () => {
    unhold();
    release();
  };
  const stop = () => {
    search?.abort();
    settle?.();
    unhold();
  };

  return {
    get held() {
      return held !== undefined;
    },
    /**
     * Settles once the search answers, or has had `PROJECT_WAIT_MS`: for the
     * questions whose answer the project changes, which don't end the wait.
     */
    get locating() {
      return locating;
    },
    unhold,
    stop,
    /**
     * Look for the project of the file at `path`, in place of any search
     * under way; `found` gets the folder's URI. False, with no wait, for a
     * language that has no project files, or where folders can't be named.
     */
    start(
      path: string,
      languageId: string,
      { rootUri, workspaceFolders }: LanguageServerStatus,
      list: ListFolder,
      found: (folder: string | null) => void,
    ): boolean {
      stop();
      if (!workspaceFolders || !hasProjects(languageId)) return false;
      const abort = new AbortController();
      search = abort;
      let limit: ReturnType<typeof setTimeout> | undefined;
      locating = new Promise(resolve => {
        settle = () => {
          clearTimeout(limit);
          locating = undefined;
          resolve();
        };
        // Its own timer: another question ends the document's wait, not this one.
        limit = setTimeout(() => settle!(), PROJECT_WAIT_MS);
      });
      held = setTimeout(done, PROJECT_WAIT_MS);
      findProject(path, languageId, rootUri, list, abort.signal)
        .then(folder => {
          if (abort.signal.aborted) return;
          found(folder === null ? null : fileUri(rootUri, folder));
          done();
          settle!();
        })
        .catch((e: unknown) => console.warn('Couldn’t set the file’s project:', e));
      return true;
    },
  };
}
