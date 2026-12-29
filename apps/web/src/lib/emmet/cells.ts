/**
 * Tab for Emmet in a notebook's cells (#1526). A cell's Tab is JupyterLab's
 * commands', bound ahead of CodeMirror, so the one place this decides is a
 * key listener before them: a snippet's fields, then Emmet; anything else,
 * and a Tab with the completion list open, goes on as before (#1454).
 */
import {
  clearSnippet,
  nextSnippetField,
  prevSnippetField,
  hasNextSnippetField,
  hasPrevSnippetField,
} from '@codemirror/autocomplete';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type { Notebook } from '@jupyterlab/notebook';
import { DisposableDelegate, type IDisposable } from '@lumino/disposable';
import { emmetTab, isReplayedTab, pressTab } from './tab';

export function attachCellEmmet(notebook: Notebook, canEdit: () => boolean): IDisposable {
  const onKey = (e: KeyboardEvent) => {
    const tab = e.key === 'Tab';
    if (!tab && e.key !== 'Escape') return;
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    if (isReplayedTab() || notebook.isDisposed) return;
    const cell = notebook.activeCell;
    const editor = cell?.editor as CodeMirrorEditor | null | undefined;
    const view = editor?.editor;
    if (!editor || !view || !view.contentDOM.contains(e.target as Node)) return;
    const listed = editor.host.classList.contains('jp-mod-completer-active');
    const { state } = view;
    let run: (() => unknown) | undefined;
    // With the completion list open, the keys are its.
    if (!listed) {
      if (tab && e.shiftKey) {
        if (hasPrevSnippetField(state)) run = () => prevSnippetField(view);
      } else if (tab && hasNextSnippetField(state)) {
        run = () => nextSnippetField(view);
      } else if (!tab && (hasNextSnippetField(state) || hasPrevSnippetField(state))) {
        run = () => clearSnippet(view);
      }
    }
    if (run) run();
    else if (!tab || e.shiftKey || listed || !canEdit()) return;
    else if (!emmetTab(view, () => pressTab(view))) return;
    e.preventDefault();
    // Nor the notebook's commands, nor the editor's own keys.
    e.stopImmediatePropagation();
  };
  document.addEventListener('keydown', onKey, true);
  return new DisposableDelegate(() => document.removeEventListener('keydown', onKey, true));
}
