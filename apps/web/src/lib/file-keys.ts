/**
 * The row of keys over the on-screen keyboard in the Apple apps' text editor
 * (ganymede#1624): the browser app's `KeyRow`, in `file.html`, which has no
 * React of its own. Loaded on a touch screen only.
 */
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { KeyRow } from '../components/KeyboardBar';
import type { FileEditor } from './file-editor';
import { fileEditor } from './keyboard-bar';

export function showKeys({
  editor,
  host,
  onEditingChange,
  onTop,
}: {
  /** The page's editor, once it has one. */
  editor: () => FileEditor | undefined;
  /** What the editor is made in. */
  host: HTMLElement;
  onEditingChange: (editing: boolean) => void;
  onTop: (top: number | undefined) => void;
}): () => void {
  const parent = document.createElement('div');
  document.body.append(parent);
  const root = createRoot(parent);
  const bar = fileEditor(editor, () => host);
  root.render(createElement(KeyRow, { editor: bar, onEditingChange, onTop }));
  return () => {
    root.unmount();
    parent.remove();
  };
}
