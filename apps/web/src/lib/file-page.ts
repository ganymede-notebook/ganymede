/**
 * The text editor as the Apple apps hold it (file.html, ganymede#1502): one
 * `file-editor.ts` editor, driven by the app through `window.__ganymedeFile`
 * and answering through the `ganymedeFile` script message handler. The app
 * reads and saves the file; this page only holds its text.
 *
 * Every edit has a number (`revision`), counted from 0 since the last `set`
 * the page took. The app gets it with each message and with `text()`, so it
 * knows whether a text it holds is the newest, whatever order it hears them
 * in. `generation` is the app's number for the `set` the text came from.
 */
import { createFileEditor, showPosition, type FileEditor } from './file-editor';
import type { AppServers } from './lsp/app-servers';
import {
  attachFileLanguage,
  type FileLanguage,
  type FoundReferences,
  type ProjectRename,
} from './lsp/file-load';
import type { Position } from './lsp/notebook-document';

/** How long after an edit the page sends the text, at the most. */
export const TEXT_DELAY_MS = 300;

export type FileContent = {
  text: string;
  name: string;
  /** The file's contents path, for its language servers; without it they aren't asked. */
  path?: string;
  readOnly: boolean;
  generation: number;
  /**
   * For a text the app took from the disk by itself: refuse it when the text
   * here was edited after this revision.
   */
  unlessEditedAfter?: number;
};

export type FileText = { generation: number; revision: number; text: string };

export type FileMessage =
  | { type: 'ready' }
  | { type: 'edited'; generation: number; revision: number }
  | ({ type: 'text' } & FileText)
  | { type: 'save' }
  | { type: 'history'; canUndo: boolean; canRedo: boolean }
  /** Open another file of the same server at a position: a definition's. */
  | ({ type: 'open'; path: string } & Position)
  /** The key row can show, or no longer (`file.ts`, ganymede#1624). */
  | { type: 'typing'; on: boolean }
  /** Something a language server's answer has to say to the person. */
  | { type: 'notice'; message: string };

export type FileCommand = 'undo' | 'redo' | 'find' | 'find-next' | 'find-previous' | 'focus';

export type FileBridge = {
  /** Takes a text; `accepted` is false when it was refused (`unlessEditedAfter`). */
  set(content: FileContent): { accepted: boolean; revision: number };
  /** The file was renamed or moved. */
  setName(name: string, path?: string): void;
  /** The file was saved, which language servers are told. */
  saved(): void;
  /** Puts the cursor at a place and shows it; nothing before the first `set`. */
  reveal(at: Position): void;
  setReadOnly(readOnly: boolean): void;
  /** The text now; null before the first `set`. */
  text(): FileText | null;
  /** False before the first `set`, and for a command the page doesn't have. */
  command(name: string): boolean;
};

export type FilePage = FileBridge & {
  editor(): FileEditor | undefined;
  dispose(): void;
};

export function createFilePage(
  parent: HTMLElement,
  post: (message: FileMessage) => void,
  servers?: AppServers,
): FilePage {
  let editor: FileEditor | undefined;
  let language: FileLanguage | undefined;
  /** Where the file is, as last said. */
  let at: string | undefined;
  let readOnly = false;
  let gone = false;
  /** A rename of several files is under way. */
  let renaming = false;
  /** Takes the list of a name's uses away; set while there is one. */
  let closeReferences: (() => void) | undefined;
  let generation = 0;
  let revision = 0;
  /** The app has been told of an edit since it last had the text. */
  let told = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stopTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const current = (): FileText => ({ generation, revision, text: editor!.text() });

  const onEdit = () => {
    revision++;
    if (!told) {
      told = true;
      post({ type: 'edited', generation, revision });
    }
    // Not restarted by later edits, so typing without a pause still sends.
    timer ??= setTimeout(() => {
      timer = undefined;
      told = false;
      post({ type: 'text', ...current() });
    }, TEXT_DELAY_MS);
  };

  /** The find or replace field, while it has the focus: undo there is its own. */
  const field = () => {
    const active = document.activeElement;
    return active instanceof HTMLInputElement && active.type === 'text' && parent.contains(active);
  };
  const history = { canUndo: false, canRedo: false };
  let toldHistory = 'false false';
  // The app's menu can't ask a field what it has to undo, so there both are on.
  const tellHistory = () => {
    const canUndo = history.canUndo || field();
    const canRedo = history.canRedo || field();
    if (toldHistory === `${canUndo} ${canRedo}`) return;
    toldHistory = `${canUndo} ${canRedo}`;
    post({ type: 'history', canUndo, canRedo });
  };
  parent.addEventListener('focusin', tellHistory);
  parent.addEventListener('focusout', tellHistory);

  const commands: Record<FileCommand, (editor: FileEditor) => void> = {
    undo: e => (field() ? void document.execCommand('undo') : e.undo()),
    redo: e => (field() ? void document.execCommand('redo') : e.redo()),
    find: e => e.find(),
    'find-next': e => e.findNext(),
    'find-previous': e => e.findPrevious(),
    focus: e => e.focus(),
  };

  const notice = (message: string) => post({ type: 'notice', message });

  /** Lists where a name is used under the editor (#1573), in place of an earlier list. */
  const listReferences = (found: FoundReferences | undefined) => {
    closeReferences?.();
    if (!found || !servers) return;
    const { read } = servers;
    const panel = document.createElement('div');
    panel.className = 'file-references';
    parent.after(panel);
    let hide: (() => void) | undefined;
    const close = () => {
      closeReferences = undefined;
      hide?.();
      panel.remove();
    };
    closeReferences = close;
    import('./file-references').then(
      ({ showReferences }) => {
        if (closeReferences !== close) return;
        hide = showReferences(panel, found, {
          read,
          choose: (path, { line, character }) => {
            if (path !== found.path) return post({ type: 'open', path, line, character });
            showPosition(editor!.view, { line, character });
            editor!.focus();
          },
          close: () => {
            close();
            editor?.focus();
          },
        });
      },
      (e: unknown) => {
        console.error(e);
        if (closeReferences === close) close();
      },
    );
  };

  /** Renames in other files too (#1575), which the app asks the person about. */
  const renameFiles = async (rename: ProjectRename) => {
    if (renaming) {
      notice('Nothing was renamed: another rename is under way.');
      return false;
    }
    renaming = true;
    try {
      const { renameInApp } = await import('./lsp/app-rename');
      return await renameInApp(
        {
          ask: servers!.ask,
          path: () => at ?? '',
          readOnly: () => readOnly,
          gone: () => gone,
          writing: () => {
            if (!gone) editor!.setReadOnly(true);
          },
          close: () => {
            if (gone) return;
            // At once: undo refuses a locked editor, and it takes no focus.
            editor!.setReadOnly(readOnly);
            editor!.focus();
          },
          notify: notice,
          // What was listed before is where it was no more.
          written: () => closeReferences?.(),
        },
        rename,
      );
    } finally {
      renaming = false;
    }
  };

  /** The file's language servers (#1570), which the app reaches for the page. */
  const setPath = (path: string | undefined) => {
    if (!editor || !servers || path === undefined) return;
    // The list names the file by where it was.
    if (path !== at) closeReferences?.();
    at = path;
    if (language) return language.setPath(path);
    language = attachFileLanguage(editor.view, path, servers.source, {
      notify: notice,
      open: (to, { line, character }) => post({ type: 'open', path: to, line, character }),
      references: listReferences,
      renameFiles,
      list: servers.list,
      rendermime: async () => (await import('./lsp/hover-rendermime')).createHoverRendermime(),
    });
  };

  return {
    set(content) {
      const { unlessEditedAfter } = content;
      if (editor && unlessEditedAfter !== undefined && revision > unlessEditedAfter) {
        return { accepted: false, revision };
      }
      if (editor) {
        editor.setName(content.name);
        editor.setText(content.text);
        editor.setReadOnly(content.readOnly);
      } else {
        editor = createFileEditor(parent, {
          text: content.text,
          name: content.name,
          readOnly: content.readOnly,
          onEdit,
          onSave: () => post({ type: 'save' }),
          onHistory: (canUndo, canRedo) => {
            Object.assign(history, { canUndo, canRedo });
            tellHistory();
          },
        });
      }
      // Last: if the editor fails to show the text, the one it still has must
      // not pass for the new one.
      readOnly = content.readOnly;
      stopTimer();
      generation = content.generation;
      revision = 0;
      told = false;
      setPath(content.path);
      return { accepted: true, revision };
    },
    setName(name, path) {
      editor?.setName(name);
      setPath(path);
    },
    saved: () => language?.saved(),
    reveal: at => editor && showPosition(editor.view, at),
    setReadOnly(on) {
      readOnly = on;
      editor?.setReadOnly(on);
    },
    text() {
      if (!editor) return null;
      // The app has this text now: the next edit is told at once.
      told = false;
      return current();
    },
    command(name) {
      if (!editor || !Object.hasOwn(commands, name)) return false;
      commands[name as FileCommand](editor);
      return true;
    },
    editor: () => editor,
    dispose() {
      gone = true;
      stopTimer();
      closeReferences?.();
      parent.removeEventListener('focusin', tellHistory);
      parent.removeEventListener('focusout', tellHistory);
      language?.dispose();
      language = undefined;
      editor?.dispose();
      editor = undefined;
    },
  };
}
