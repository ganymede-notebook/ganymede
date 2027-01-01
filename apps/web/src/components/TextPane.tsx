import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Backend } from '../lib/backends';
import { expandAbbreviationIn, wrapWithAbbreviationIn } from '../lib/emmet/tab';
import { createFileEditor, showPosition, type FileEditor } from '../lib/file-editor';
import { createRendermime } from '../lib/jupyterlab';
import { fileEditor } from '../lib/keyboard-bar';
import {
  attachFileLanguage,
  type FileLanguage,
  type FoundReferences,
  type ProjectRename,
} from '../lib/lsp/file-load';
import { pageServers } from '../lib/lsp/page-servers';
import { renameAcross, type RenamedFile } from '../lib/lsp/project-rename';
import { guardReload } from '../lib/reload';
import { DISK_CHECK_INTERVAL_MS } from '../lib/saver';
import { matches } from '../lib/shortcuts';
import { TextDocument } from '../lib/text-document';
import { TOUCH_QUERY } from '../lib/useNarrow';
import { KeyRow } from './KeyboardBar';
import { RenameSheet } from './RenameSheet';

type Props = {
  backend: Backend;
  path: string;
  /** Told the open document, for leaving, renaming and Save; undefined once closed. */
  onDocument(document: TextDocument | undefined): void;
  /** For a data file opened as text: back to its data view. */
  onShowData?(): void;
  /** Told the open file's language support, for the page's commands; undefined once closed. */
  onLanguage?(language: FileLanguage | undefined): void;
  /** Told Emmet's commands for the open file (#1526); undefined once closed. */
  onEmmet?(emmet: TextEmmet | undefined): void;
  /** Told the editor's cursor, for the references panel; undefined once closed. */
  onCursor?(cursor: TextCursor | undefined): void;
  /** Where a name is used, to list; undefined takes an earlier list away. */
  onReferences?(found: FoundReferences | undefined): void;
  /** What a rename of several files came to, once this pane is gone. */
  onRenameNotice?(message: string): void;
  /** Open another file at a position: a definition that is in it. */
  onOpenAt?(path: string, position: Position): void;
  /** The position to show in the file, asked for once as it opens. */
  takePosition?(): Position | undefined;
  /** Told when the editor can take the key row, or no longer (`KeyRow`). */
  onEditingChange?(editing: boolean): void;
};

/** The cursor of the open file's editor. */
export type TextCursor = {
  /** Put it at `position`, in the middle of the view, and focus the editor. */
  reveal(position: Position): void;
  focus(): void;
};

/** Emmet's commands (#1526) on the open file. */
export type TextEmmet = {
  expand(): Promise<boolean>;
  /** Asks for the abbreviation unless it is given. */
  wrap(abbreviation?: string): Promise<boolean>;
};

/** A place in a file, as a language server counts it: from zero. */
export type Position = { line: number; character: number };

/**
 * A text file in the notebook's place (ganymede#1488): its name, whether it has
 * unsaved edits, Save, what went wrong, and the editor. The page's parent keeps
 * one pane for a file across a rename, so the edits stay.
 */
export function TextPane({
  backend,
  path,
  onDocument,
  onShowData,
  onLanguage,
  onEmmet,
  onCursor,
  onReferences,
  onRenameNotice,
  onOpenAt,
  takePosition,
  onEditingChange,
}: Props) {
  const [doc] = useState(() => new TextDocument(backend, path));
  const state = useSyncExternalStore(doc.subscribe, doc.snapshot);
  const name = state.path.split('/').pop() ?? state.path;
  const pane = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<FileEditor>(undefined);
  const started = useRef(false);
  const language = useRef<FileLanguage>(undefined);
  /** A language server's answer for the person: a refusal, or where a definition is. */
  const [notice, setNotice] = useState<{ message: string; info?: boolean }>();
  /** A rename of several files being asked about or written (#1542). */
  const [renaming, setRenaming] = useState<{
    oldName: string;
    newName: string;
    files: RenamedFile[];
    own: boolean;
    writing?: string;
    answer(yes: boolean): void;
  }>();
  // As the page is now, for the editor made once.
  const callbacks = {
    onLanguage,
    onEmmet,
    onCursor,
    onReferences,
    onRenameNotice,
    onOpenAt,
    takePosition,
  };
  const page = useRef(callbacks);
  page.current = callbacks;
  const { loaded, dirty, readOnly, conflict, problem, saving } = state;

  // The key row over the on-screen keyboard (ganymede#1624). It covers the
  // bottom of the pane, so the editor gets that much shorter: the cursor and
  // the last line stay above the row.
  const keys = useMemo(
    () =>
      fileEditor(
        () => editor.current,
        () => host.current,
      ),
    [],
  );
  const [rowTop, setRowTop] = useState<number>();
  /** The visible height when the row last moved; undefined without the row. */
  const visible = useRef<number>(undefined);
  useLayoutEffect(() => {
    const outer = pane.current!;
    const apply = () => {
      const next =
        rowTop === undefined ? 0 : Math.max(0, outer.getBoundingClientRect().bottom - rowTop);
      host.current!.style.marginBottom = next ? `${next}px` : '';
    };
    apply();
    // The cursor is shown as the row appears and as less can be seen, not as
    // the page is only panned, which would take the scroll back.
    const height = rowTop === undefined ? undefined : window.visualViewport!.height;
    if (height !== undefined && (visible.current === undefined || height < visible.current)) {
      editor.current?.revealCursor();
    }
    visible.current = height;
    if (rowTop === undefined || typeof ResizeObserver === 'undefined') return;
    // The pane's bottom moves when a list opens or closes under it.
    const observer = new ResizeObserver(apply);
    observer.observe(outer);
    return () => observer.disconnect();
  }, [rowTop]);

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
    /** Set as the editor goes: a rename under way then writes nothing more. */
    let gone = false;
    /** One rename of several files at a time: the sheet is its own. */
    let busy = false;
    const renameFiles = async (rename: ProjectRename) => {
      if (busy) {
        setNotice({ message: 'Nothing was renamed: another rename is under way.' });
        return false;
      }
      busy = true;
      const { oldName, newName } = rename;
      const own = rename.here > 0;
      /** While files are written, a reload or a closing of the page waits. */
      let release: (() => void) | undefined;
      const hold = () => {
        if (release) return;
        let done!: () => void;
        const written = new Promise<boolean>(resolve => (done = () => resolve(true)));
        const unguard = guardReload(() => written);
        const ask = (e: BeforeUnloadEvent) => {
          e.preventDefault();
          e.returnValue = '';
        };
        window.addEventListener('beforeunload', ask);
        release = () => {
          unguard();
          window.removeEventListener('beforeunload', ask);
          done();
        };
      };
      try {
        return await renameAcross(
          {
            backend,
            document: doc,
            gone: () => gone,
            ask: files =>
              new Promise<boolean>(answer => setRenaming({ oldName, newName, files, own, answer })),
            writing: path => {
              hold();
              setRenaming(r => r && { ...r, writing: path });
            },
            close: () => {
              if (gone) return;
              // At once: undo refuses a locked editor, and it takes no focus.
              made.setReadOnly(doc.snapshot().readOnly);
              setRenaming(undefined);
              made.focus();
            },
            notify: (message, info) => {
              if (gone) page.current.onRenameNotice?.(message);
              else setNotice({ message, info });
            },
            written: () => page.current.onReferences?.(undefined),
          },
          rename,
        );
      } finally {
        release?.();
        busy = false;
      }
    };
    const failed = (message: string) => setNotice({ message });
    page.current.onEmmet?.({
      expand: () => expandAbbreviationIn(made.view, failed),
      wrap: abbreviation => wrapWithAbbreviationIn(made.view, failed, { given: abbreviation }),
    });
    page.current.onCursor?.({
      reveal: at => {
        showPosition(made.view, at);
        made.focus();
      },
      focus: () => made.focus(),
    });
    doc.onReplace = text => made.setText(text);
    // Language servers are the server's: the in-browser kind has none (#1513).
    const { services } = backend;
    const servers =
      backend.config.kind === 'ganymede'
        ? attachFileLanguage(
            made.view,
            doc.path,
            pageServers(services.contents.serverSettings ?? services.serverSettings),
            {
              notify: (message, info) => setNotice({ message, info }),
              open: (to, position) => page.current.onOpenAt?.(to, position),
              references: found => {
                // A new search: what the last one said no longer holds.
                if (!found) setNotice(undefined);
                page.current.onReferences?.(found);
              },
              renameFiles,
              list: async folder => {
                const { content } = await services.contents.get(folder, { content: true });
                return content as { name: string; type: string }[];
              },
              rendermime: createRendermime(doc.path, services.contents),
            },
          )
        : undefined;
    language.current = servers;
    page.current.onLanguage?.(servers);
    doc.onSaved = () => servers?.saved();
    const at = page.current.takePosition?.();
    if (at) showPosition(made.view, at);
    // Ready to type, unless a keyboard would come up over the file, or the
    // person is typing somewhere else.
    const focused = document.activeElement;
    // A definition's place shows its cursor, on any screen.
    if (
      (at || !window.matchMedia(TOUCH_QUERY).matches) &&
      !(focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement)
    ) {
      made.focus();
    }
    return () => {
      gone = true;
      doc.onReplace = undefined;
      doc.onSaved = undefined;
      language.current = undefined;
      page.current.onLanguage?.(undefined);
      page.current.onEmmet?.(undefined);
      page.current.onCursor?.(undefined);
      servers?.dispose();
      editor.current = undefined;
      made.dispose();
    };
  }, [backend, doc, loaded]);

  useEffect(() => editor.current?.setName(name), [name]);
  useEffect(() => language.current?.setPath(state.path), [state.path]);
  const locked = !!renaming;
  useEffect(() => editor.current?.setReadOnly(readOnly || locked), [readOnly, locked]);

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
      {notice && (
        <div
          className={`text-notice${notice.info ? ' info' : ''}`}
          role={notice.info ? 'status' : 'alert'}
        >
          <span>{notice.message}</span>
          <button className="push-button" onClick={() => setNotice(undefined)}>
            Dismiss
          </button>
        </div>
      )}
      {!loaded && !problem && <p className="subtle data-loading">Loading…</p>}
      {/* A file dropped here isn't pasted into this one (lib/file-drop.ts). */}
      <div className="file-editor" ref={host} data-refuses-files="" />
      {loaded && <KeyRow editor={keys} onTop={setRowTop} onEditingChange={onEditingChange} />}
      {renaming && (
        <RenameSheet
          oldName={renaming.oldName}
          newName={renaming.newName}
          files={renaming.files}
          own={renaming.own}
          writing={renaming.writing}
          onRename={() => renaming.answer(true)}
          onCancel={() => renaming.answer(false)}
        />
      )}
    </div>
  );
}
