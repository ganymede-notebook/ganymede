import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Backend } from '../lib/backends';
import { createFileEditor, type FileEditor } from '../lib/file-editor';
import { guardReload } from '../lib/reload';
import { DISK_CHECK_INTERVAL_MS } from '../lib/saver';
import { matches } from '../lib/shortcuts';
import { TextDocument } from '../lib/text-document';
import { TOUCH_QUERY } from '../lib/useNarrow';

type Props = {
  backend: Backend;
  path: string;
  /** Told the open document, for leaving, renaming and Save; undefined once closed. */
  onDocument(document: TextDocument | undefined): void;
  /** For a data file opened as text: back to its data view. */
  onShowData?(): void;
};

/**
 * A text file in the notebook's place (ganymede#1488): its name, whether it has
 * unsaved edits, Save, what went wrong, and the editor. The page's parent keeps
 * one pane for a file across a rename, so the edits stay.
 */
export function TextPane({ backend, path, onDocument, onShowData }: Props) {
  const [doc] = useState(() => new TextDocument(backend, path));
  const state = useSyncExternalStore(doc.subscribe, doc.snapshot);
  const name = state.path.split('/').pop() ?? state.path;
  const pane = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<FileEditor>(undefined);
  const started = useRef(false);
  const { loaded, dirty, readOnly, conflict, problem, saving } = state;

  useEffect(() => {
    onDocument(doc);
    return () => onDocument(undefined);
  }, [doc, onDocument]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    doc.load().catch(console.error);
  }, [doc]);

  useEffect(() => doc.relocate(path), [doc, path]);

  // The editor, once there is text for it; it keeps the text from then on.
  useEffect(() => {
    if (!loaded || !host.current) return;
    const made = createFileEditor(host.current, {
      text: doc.text(),
      name: doc.name,
      readOnly: doc.snapshot().readOnly,
      onEdit: () => doc.edited(() => made.text()),
      onSave: () => {
        doc.save().catch(console.error);
      },
    });
    editor.current = made;
    doc.onReplace = text => made.setText(text);
    // Ready to type, unless a keyboard would come up over the file, or the
    // person is typing somewhere else.
    const focused = document.activeElement;
    if (
      !window.matchMedia(TOUCH_QUERY).matches &&
      !(focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement)
    ) {
      made.focus();
    }
    return () => {
      doc.onReplace = undefined;
      editor.current = undefined;
      made.dispose();
    };
  }, [doc, loaded]);

  useEffect(() => editor.current?.setName(name), [name]);
  useEffect(() => editor.current?.setReadOnly(readOnly), [readOnly]);

  // A change on disk, asked while the page shows and as it comes back.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState !== 'hidden') doc.checkForChanges().catch(console.error);
    };
    const timer = setInterval(check, DISK_CHECK_INTERVAL_MS);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [doc]);

  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (!doc.dirty) return;
      e.preventDefault();
      // Older browsers ask only when returnValue is set.
      e.returnValue = '';
    };
    // A reload the page starts saves first, as for a notebook (#375).
    const unguard = guardReload(async () => !doc.dirty || (await doc.save()));
    window.addEventListener('beforeunload', onUnload);
    return () => {
      unguard();
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [doc]);

  // The find key opens the editor's own find with the focus beside it too.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !editor.current || !matches(e, 'find')) return;
      const target = e.target;
      if (target !== document.body && !pane.current?.contains(target as Node)) return;
      e.preventDefault();
      editor.current.find();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="text-pane" ref={pane}>
      <div className="data-bar">
        <span className="data-name" title={state.path}>
          {name}
        </span>
        <span className="text-state" role="status">
          {dirty ? 'Unsaved changes' : ''}
        </span>
        <span className="data-spacer" />
        {readOnly && <span className="text-state">Read-only</span>}
        {onShowData && (
          <button className="push-button" onClick={onShowData}>
            Show Data
          </button>
        )}
        <button
          className={`push-button${dirty ? ' primary' : ''}`}
          disabled={!dirty || readOnly || saving}
          onClick={() => doc.save().catch(console.error)}
        >
          Save
        </button>
      </div>
      {conflict && (
        <div className="text-notice" role="alert">
          <span>
            {conflict === 'deleted'
              ? `“${name}” was deleted on disk.`
              : `“${name}” changed on disk, and you have unsaved edits.`}
          </span>
          {conflict === 'changed' && (
            <button className="push-button" onClick={() => doc.load().catch(console.error)}>
              Use the File on Disk
            </button>
          )}
          <button className="push-button" onClick={() => doc.overwrite().catch(console.error)}>
            Save Mine
          </button>
        </div>
      )}
      {problem && (
        <div className="text-notice" role="alert">
          <span>{problem}</span>
          <button className="push-button" onClick={() => doc.retry().catch(console.error)}>
            Try Again
          </button>
        </div>
      )}
      {!loaded && !problem && <p className="subtle data-loading">Loading…</p>}
      {/* A file dropped here isn't pasted into this one (lib/file-drop.ts). */}
      <div className="file-editor" ref={host} data-refuses-files="" />
    </div>
  );
}
