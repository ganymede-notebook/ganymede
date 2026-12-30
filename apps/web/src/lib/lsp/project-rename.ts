/**
 * A rename that reaches other files than the one in the editor (#1542).
 * Every other file is read and every edit checked against it before the
 * person is asked, so nothing is written unless all of it fits. The file in
 * the editor is changed there and saved by its own document; the others are
 * then written one at a time, stopping at the first that fails. No UI.
 */
import type { FileEdit } from '../language-service';
import { messageOf } from '../problems';
import { status } from '../saver';
import {
  readTextFile,
  saveTextFile,
  statFile,
  saveUnsure,
  within,
  type FileBackend,
  type TextDocument,
  type TextState,
} from '../text-document';
import type { ProjectRename } from './file-load';

/** More files than this are refused: each is read whole and held. */
export const MAX_RENAMED_FILES = 200;
const READS = 4;

/** A file read and renamed, not yet written. */
export type Prepared = { path: string; text: string; lastModified: string; places: number };

/** Why nothing was renamed. */
export class Refusal extends Error {}

/**
 * `text` with the edits made, or null when one of them doesn't replace
 * `name`. Lines end at `\r\n`, `\r` or `\n`, and columns are UTF-16 units.
 * Only the replaced ranges change. `bom` is how many columns of the first
 * line a byte order mark takes.
 */
function spliced(text: string, edits: FileEdit[], name: string, bom: 0 | 1): string | null {
  const mark = text.startsWith('\uFEFF') ? 1 : 0;
  const lines: [number, number][] = [];
  let from = mark - bom;
  for (const end of text.matchAll(/\r\n|\r|\n/g)) {
    lines.push([from, end.index]);
    from = end.index + end[0].length;
  }
  lines.push([from, text.length]);
  const offset = ({ line, character }: FileEdit['start']) => {
    const found = lines[line];
    return found && found[0] + character <= found[1] ? found[0] + character : undefined;
  };
  let out = '';
  let done = 0;
  // Sorted, and none over another (`features.ts`).
  for (const edit of edits) {
    const start = offset(edit.start);
    const end = offset(edit.end);
    if (start === undefined || end === undefined || text.slice(start, end) !== name) return null;
    out += text.slice(done, start) + edit.text;
    done = end;
  }
  return out + text.slice(done);
}

/**
 * The text with its edits, or null when they don't fit it. Servers differ on
 * a byte order mark of a file they read from disk: typescript-language-server
 * leaves it out of the first line's columns, pyright counts it.
 */
export function renamedText(text: string, edits: FileEdit[], name: string): string | null {
  return (
    spliced(text, edits, name, 0) ??
    (text.startsWith('\uFEFF') ? spliced(text, edits, name, 1) : null)
  );
}

/** Reads every file and makes its edits, or throws a `Refusal` naming one. */
export async function prepareRename(
  backend: FileBackend,
  { files, oldName }: Pick<ProjectRename, 'files' | 'oldName'>,
): Promise<Prepared[]> {
  if (!oldName) throw new Refusal('the name being renamed isn’t known.');
  if (files.length > MAX_RENAMED_FILES) {
    throw new Refusal(`it would change ${files.length} other files, over ${MAX_RENAMED_FILES}.`);
  }
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out: Prepared[] = [];
  let next = 0;
  let failed = false;
  const reader = async () => {
    while (next < sorted.length && !failed) {
      const index = next++;
      const { path, edits } = sorted[index]!;
      try {
        const file = await within(readTextFile(backend, path), 'the read');
        const text = renamedText(file.text, edits, oldName);
        if (text === null) {
          throw new Refusal(
            `${path} isn’t as the language server read it: it changed, or has unsaved edits elsewhere.`,
          );
        }
        if (!file.writable) throw new Refusal(`${path} is read-only.`);
        out[index] = { path, text, lastModified: file.lastModified, places: edits.length };
      } catch (e) {
        failed = true;
        if (e instanceof Refusal) throw e;
        throw new Refusal(`${path} couldn’t be read: ${messageOf(e)}`, { cause: e });
      }
    }
  };
  await Promise.all(Array.from({ length: READS }, reader));
  return out;
}

/** What writing the files came to. */
export type Applied = {
  written: string[];
  /** The file it stopped at, and why. */
  failed?: { path: string; why: string; unsure?: boolean };
  /** Those after it. */
  left: string[];
};

/**
 * Writes each file, if it is still as it was read; stops at the first that
 * isn't or can't be, or when `stopped` says why.
 */
export async function writeFiles(
  { services }: FileBackend,
  files: Prepared[],
  stopped: () => string | undefined,
  writing: (path: string) => void = () => {},
): Promise<Applied> {
  const written: string[] = [];
  for (const [index, { path, text, lastModified }] of files.entries()) {
    const left = files.slice(index + 1).map(f => f.path);
    const fail = (why: string, unsure?: boolean): Applied => ({
      written,
      failed: { path, why, unsure },
      left,
    });
    let saving = false;
    try {
      writing(path);
      const current = await statFile(services, path);
      if (!current) return fail('it was deleted.');
      if (current.last_modified !== lastModified) return fail('it changed on disk.');
      if (current.writable === false) return fail('it is read-only.');
      const why = stopped();
      if (why) return fail(why);
      saving = true;
      await within(saveTextFile(services, path, text, lastModified), 'the save');
    } catch (e) {
      if (status(e) === 409) return fail('it changed on disk.');
      return fail(messageOf(e), saving && saveUnsure(e));
    }
    written.push(path);
  }
  return { written, left: [] };
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (names: string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

export const fileCount = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/** What to tell the person once writing has stopped: every file accounted for. */
export function outcome({ written, failed, left }: Applied): { message: string; info?: boolean } {
  if (!failed) return { message: `Renamed in ${fileCount(written.length)}.`, info: true };
  if (!written.length) {
    const why = failed.why.replace(/^The /, 'the ');
    if (failed.unsure) {
      return { message: `Nothing was renamed, but ${failed.path} may have changed: ${why}` };
    }
    // Most reasons are about the file: it is named in place of "it".
    const reason = why.startsWith('it ')
      ? `${failed.path}${why.slice(2)}`
      : `${failed.path}: ${why}`;
    return { message: `Nothing was renamed: ${reason}` };
  }
  const done = `Renamed in ${listed(written)}`;
  const unsure = failed.unsure ? `; ${failed.path} may have changed` : '';
  const others = failed.unsure ? left : [failed.path, ...left];
  const not = others.length ? `, but not in ${listed(others)}` : '';
  // With one file unchanged, whose reason it is needs no saying.
  const why =
    others.length === 1 && !unsure ? `: ${failed.why}` : `. ${failed.path}: ${failed.why}`;
  return { message: `${done}${not}${unsure}${why}` };
}

export type RenamedFile = { path: string; places: number };

export interface RenameHost {
  backend: FileBackend;
  /** The document of the file the rename was asked in. */
  document: Pick<TextDocument, 'path' | 'save' | 'lastSave'> & {
    snapshot(): Pick<TextState, 'readOnly' | 'conflict' | 'problem'>;
  };
  /** Whether that file's editor is gone. */
  gone(): boolean;
  /** The person's yes or no to changing `files`, the open one first. */
  ask(files: RenamedFile[]): Promise<boolean>;
  writing(path: string): void;
  /** The asking and writing are over: the editor is the person's again. */
  close(): void;
  /** Reaches the person even once the editor is gone. */
  notify(message: string, info?: boolean): void;
  /** Files were written: what was found in them before is stale. */
  written(): void;
}

/** Prepare, ask, change and save the open file, then the others. */
export async function renameAcross(host: RenameHost, rename: ProjectRename): Promise<boolean> {
  const { backend, document } = host;
  const changed = 'The file changed while renaming, so nothing was renamed.';
  const refuse = (message: string) => {
    host.close();
    if (!host.gone()) host.notify(message);
    return false;
  };
  const why = () => {
    if (host.gone() || !rename.current() || document.path !== rename.path) return changed;
    const { readOnly, conflict } = document.snapshot();
    if (rename.here && readOnly) return 'Nothing was renamed: the file is read-only now.';
    if (rename.here && conflict) {
      return `Nothing was renamed: ${rename.path} ${conflict === 'deleted' ? 'was deleted' : 'changed'} on disk.`;
    }
    return undefined;
  };
  let problem = why();
  if (problem) return refuse(problem);
  let files: Prepared[];
  try {
    files = await prepareRename(backend, rename);
  } catch (e) {
    return refuse(`Can’t rename: ${messageOf(e)}`);
  }
  problem = why();
  if (problem) return refuse(problem);
  const own = rename.here ? [{ path: rename.path, places: rename.here }] : [];
  if (!(await host.ask([...own, ...files]))) {
    host.close();
    return false;
  }
  problem = why();
  if (problem) return refuse(problem);

  if (rename.here) {
    host.writing(rename.path);
    const revert = rename.apply();
    // A document discarded while saving, as when its machine is removed,
    // answers yes without writing, or for a write that got no answer.
    if (!(await document.save()) || document.lastSave !== 'written') {
      const { conflict, problem: failed } = document.snapshot();
      host.close();
      if (document.lastSave === 'unsure') {
        // The change stays: a save that lands then matches the editor.
        const here = host.gone() ? '' : ' The change is still here, unsaved.';
        host.notify(
          `No other file was written. ${rename.path} may have changed on disk: the server didn’t answer the save.${here}`,
        );
      } else {
        const undone = revert();
        const reason = conflict
          ? `${rename.path} ${conflict === 'deleted' ? 'was deleted' : 'changed'} on disk.`
          : (failed ?? `${rename.path} wasn’t saved.`);
        const here = undone ? ', and the change here was undone' : '';
        host.notify(`No other file was written${here}. ${reason}`);
      }
      return false;
    }
  }
  const applied = await writeFiles(
    backend,
    files,
    () =>
      host.gone()
        ? 'the file was closed.'
        : document.path !== rename.path
          ? `${rename.path} was renamed or moved.`
          : undefined,
    path => host.writing(path),
  );
  applied.written.unshift(...own.map(f => f.path));
  const { failed } = applied;
  rename.wrote([...applied.written, ...(failed?.unsure ? [failed.path] : [])]);
  host.close();
  // Told even with the editor gone: files were written, or weren't.
  const { message, info } = outcome(applied);
  host.notify(message, info);
  host.written();
  return applied.written.length > 0;
}
