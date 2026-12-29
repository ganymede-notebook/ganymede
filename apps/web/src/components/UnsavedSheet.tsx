import { useEffect, useId, useRef, type RefObject } from 'react';
import { useModalFocus } from '../lib/modal-focus';

export type UnsavedChoiceProps = {
  name: string;
  why?: string;
  keepRef?: RefObject<HTMLButtonElement | null>;
  onKeepEditing(): void;
  onDownloadCopy?(): void;
  onSwitchAnyway?(): void;
  /** Ask before saving: Save, Don't Save or Cancel, for a text file (#1488). */
  onSave?(): void;
  /** Save was chosen and is under way. */
  saving?: boolean;
};

/**
 * The choice shown before closing something with unsaved edits. When it
 * couldn't be saved: keep editing, download a copy, or switch without saving
 * (#792, #808). With `onSave`, before any save: Save, Don't Save or Cancel.
 */
export function UnsavedChoice({
  name,
  why,
  keepRef,
  onKeepEditing,
  onDownloadCopy,
  onSwitchAnyway,
  onSave,
  saving = false,
}: UnsavedChoiceProps) {
  if (onSave) {
    return (
      <div className="sheet-unsaved" role="alert">
        <p>Save the changes to “{name}”? If you don’t, they are lost.</p>
        <div className="sheet-buttons">
          <button type="button" className="push-button" disabled={saving} onClick={onSwitchAnyway}>
            Don’t Save
          </button>
          <button type="button" className="push-button" onClick={onKeepEditing}>
            Cancel
          </button>
          <button
            ref={keepRef}
            type="button"
            className="push-button primary"
            disabled={saving}
            onClick={onSave}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="sheet-unsaved" role="alert">
      <p className="sheet-error">
        Couldn’t save “{name}”.{why && ` ${why}`} Switching closes it, and its unsaved edits would
        be lost. {why ? 'Keep editing to try again.' : 'Keep editing to see why and try again.'}
      </p>
      <div className="sheet-buttons">
        <button type="button" className="push-button" onClick={onSwitchAnyway}>
          Switch Without Saving
        </button>
        <button type="button" className="push-button" onClick={onDownloadCopy}>
          Download a Copy
        </button>
        <button ref={keepRef} type="button" className="push-button primary" onClick={onKeepEditing}>
          Keep Editing
        </button>
      </div>
    </div>
  );
}

type SheetProps = Omit<UnsavedChoiceProps, 'keepRef'>;

/**
 * Modal prompt shown before closing something in the page with unsaved edits:
 * a notebook whose save failed or timed out (#808), or a text file, which is
 * saved only when the person says (#1488).
 */
export function UnsavedSheet(props: SheetProps) {
  const { onKeepEditing } = props;
  const headingId = useId();
  const sheet = useRef<HTMLDivElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  useModalFocus(sheet, () => keepButton.current);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      // Only the sheet closes, not whatever listens for Escape behind it.
      e.stopPropagation();
      onKeepEditing();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onKeepEditing]);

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
        <h2 id={headingId}>Unsaved edits</h2>
        <UnsavedChoice {...props} keepRef={keepButton} />
      </div>
    </div>
  );
}
