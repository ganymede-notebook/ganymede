/**
 * Where a name is used in the project (ganymede#1541), under the text file's
 * editor: the places by file, each with its line. The page holds the list, so
 * it stays as the places in other files are gone to one by one.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Backend } from '../lib/backends';
import type { FoundReferences, ReferencePlace } from '../lib/lsp/file-load';
import { readTextFile } from '../lib/text-document';

/** How many of the other files are read for their lines, and how many at once. */
export const MAX_FILES_READ = 50;
export const READS_AT_ONCE = 4;
/** How much of a line shows, and how much of that before the name. */
const WIDTH = 160;
const BEFORE = 20;

type Excerpt = { before: string; name: string; after: string };

/** The line of each place, cut around the name; none where the text has no such line. */
function excerpts(text: string, places: ReferencePlace[]): (Excerpt | undefined)[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  return places.map(({ line, character, end }) => {
    const whole = lines[line];
    if (whole === undefined) return undefined;
    const from = Math.min(character, whole.length);
    const to = end.line === line ? Math.min(end.character, whole.length) : whole.length;
    const indent = whole.length - whole.trimStart().length;
    const start = from - indent > BEFORE ? from - BEFORE : Math.min(indent, from);
    const stop = Math.min(whole.length, start + WIDTH);
    const mid = Math.max(from, Math.min(to, stop));
    return {
      before: (start > indent ? '…' : '') + whole.slice(start, from),
      name: whole.slice(from, mid),
      after: whole.slice(mid, stop) + (stop < whole.length ? '…' : ''),
    };
  });
}

/** The panel's heading: how many places, of what, in how many files. */
function heading({ name, files }: FoundReferences): string {
  const count = files.reduce((sum, file) => sum + file.places.length, 0);
  const references = `${count} ${count === 1 ? 'reference' : 'references'}`;
  const where = `${files.length} ${files.length === 1 ? 'file' : 'files'}`;
  return `${references}${name && ` to ${name}`} in ${where}`;
}

type Props = {
  /** The backend that was asked: its files are read. */
  backend: Backend;
  found: FoundReferences;
  /** The place last gone to, by its key. */
  chosen?: string;
  /** Whether to focus the first place: the list is new. */
  takeFocus(): boolean;
  onChoose(path: string, position: { line: number; character: number }, key: string): void;
  onClose(): void;
};

export function ReferencesPanel({ backend, found, chosen, takeFocus, onChoose, onClose }: Props) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  /** The lines of the files read so far, by path. */
  const [read, setRead] = useState<Record<string, (Excerpt | undefined)[]>>({});
  const own = useMemo(() => {
    const file = found.files.find(f => f.path === found.path);
    return file && excerpts(found.source, file.places);
  }, [found]);

  useEffect(() => {
    let live = true;
    const queue = found.files.filter(f => f.path !== found.path).slice(0, MAX_FILES_READ);
    const next = async () => {
      for (let file = queue.shift(); live && file; file = queue.shift()) {
        const { path, places } = file;
        try {
          const { text } = await readTextFile(backend, path);
          if (live) setRead(r => ({ ...r, [path]: excerpts(text, places) }));
        } catch {
          // Its line numbers alone.
        }
      }
    };
    for (let i = 0; i < READS_AT_ONCE; i++) next().catch(console.error);
    return () => {
      live = false;
    };
  }, [backend, found]);

  const keys = found.files.flatMap(f => f.places.map(p => `${f.path}:${p.line}:${p.character}`));
  /** The one place Tab reaches. */
  const [current, setCurrent] = useState(() => Math.max(0, keys.indexOf(chosen ?? '')));
  const buttons = () => list.current!.querySelectorAll('button');

  // Announced by a region that is there before its text.
  const [announced, setAnnounced] = useState('');
  const more = found.elsewhere
    ? `${found.elsewhere} more in files that aren’t opened from here`
    : '';
  const title = heading(found);
  useEffect(() => setAnnounced(more ? `${title}, and ${more}` : title), [title, more]);

  useEffect(() => {
    const at = document.activeElement;
    // Not out of a field the person went to meanwhile.
    if (takeFocus() && !(at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement)) {
      buttons()[0]?.focus();
    }
  }, [takeFocus]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === 'Escape') {
      onClose();
    } else {
      const all = [...buttons()];
      const from = all.indexOf(e.target as HTMLButtonElement);
      if (from < 0) return;
      const to = { ArrowDown: from + 1, ArrowUp: from - 1, Home: 0, End: all.length - 1 }[e.key];
      if (to === undefined) return;
      all[to]?.focus();
    }
    e.preventDefault();
    e.stopPropagation();
  };

  let index = 0;
  return (
    <section className="references" aria-labelledby={id} onKeyDown={onKeyDown}>
      <div className="references-head">
        <h2 id={id}>{title}</h2>
        {more && <span className="text-state">{more}</span>}
        <span className="data-spacer" />
        <button className="push-button" aria-label="Close references" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="visually-hidden" role="status">
        {announced}
      </div>
      <div className="references-list" ref={list}>
        {found.files.map(file => {
          const lines = file.path === found.path ? own : read[file.path];
          return (
            <div key={file.path}>
              <h3>{file.path}</h3>
              <ul aria-label={file.path}>
                {file.places.map((place, i) => {
                  const at = index++;
                  const key = keys[at]!;
                  const line = lines?.[i];
                  return (
                    <li key={key}>
                      <button
                        className="reference"
                        tabIndex={at === current ? 0 : -1}
                        aria-current={key === chosen || undefined}
                        onFocus={() => setCurrent(at)}
                        onClick={() => {
                          const { line, character } = place;
                          onChoose(file.path, { line, character }, key);
                        }}
                      >
                        <span className="reference-line">
                          <span className="visually-hidden">Line </span>
                          {place.line + 1}
                        </span>{' '}
                        {line && (
                          <code>
                            {line.before}
                            <mark>{line.name}</mark>
                            {line.after}
                          </code>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}
