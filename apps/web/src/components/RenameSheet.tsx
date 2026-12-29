import { useEffect, useId, useRef } from 'react';
import { fileCount, type RenamedFile } from '../lib/lsp/project-rename';
import { useModalFocus } from '../lib/modal-focus';

type Props = {
  oldName: string;
  newName: string;
  files: RenamedFile[];
  /** Whether the open file is one of them, the first. */
  own: boolean;
  /** The file being written, once the person has said yes. */
  writing?: string;
  onRename(): void;
  onCancel(): void;
};

/** Asked before a rename changes and saves several files (#1542). */
export function RenameSheet({ oldName, newName, files, own, writing, onRename, onCancel }: Props) {
  const headingId = useId();
  const sheet = useRef<HTMLDivElement>(null);
  const rename = useRef<HTMLButtonElement>(null);
  useModalFocus(sheet, () => rename.current);
  const busy = writing !== undefined;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      // Only the sheet closes, not whatever listens for Escape behind it.
      e.stopPropagation();
      if (!busy) onCancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onCancel]);

  return (
    <div
      className="sheet-backdrop"
      // A click on the dimmed page keeps focus in the sheet.
      onMouseDown={e => e.target === e.currentTarget && e.preventDefault()}
    >
      <div
        ref={sheet}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <h2 id={headingId}>
          Rename {oldName} to {newName} in {fileCount(files.length)}?
        </h2>
        <ul className="rename-files">
          {files.map(({ path, places }) => (
            <li key={path}>
              <span>{path}</span>
              <span className="subtle">
                {places} {places === 1 ? 'change' : 'changes'}
              </span>
            </li>
          ))}
        </ul>
        <p>
          {own
            ? 'All are saved now, this file’s other unsaved edits included if it has any, and Undo covers only this file.'
            : files.length === 1
              ? 'It is saved now.'
              : 'All are saved now.'}
        </p>
        {busy && <p role="status">Saving {writing}…</p>}
        <div className="sheet-buttons">
          <button type="button" className="push-button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button
            ref={rename}
            type="button"
            className="push-button primary"
            disabled={busy}
            onClick={onRename}
          >
            Rename
          </button>
        </div>
      </div>
    </div>
  );
}
