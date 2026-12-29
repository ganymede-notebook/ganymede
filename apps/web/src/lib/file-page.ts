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
import { createFileEditor, type FileEditor } from './file-editor';

/** How long after an edit the page sends the text, at the most. */
export const TEXT_DELAY_MS = 300;

export type FileContent = {
  text: string;
  name: string;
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
  | { type: 'history'; canUndo: boolean; canRedo: boolean };

export type FileCommand = 'undo' | 'redo' | 'find' | 'find-next' | 'find-previous' | 'focus';

export type FileBridge = {
  /** Takes a text; `accepted` is false when it was refused (`unlessEditedAfter`). */
  set(content: FileContent): { accepted: boolean; revision: number };
  setName(name: string): void;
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
): FilePage {
  let editor: FileEditor | undefined;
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
      stopTimer();
      generation = content.generation;
      revision = 0;
      told = false;
      return { accepted: true, revision };
    },
    setName: name => editor?.setName(name),
    setReadOnly: readOnly => editor?.setReadOnly(readOnly),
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
      stopTimer();
      parent.removeEventListener('focusin', tellHistory);
      parent.removeEventListener('focusout', tellHistory);
      editor?.dispose();
      editor = undefined;
    },
  };
}
