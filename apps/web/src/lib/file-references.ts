/**
 * The list of a name's uses under the Apple apps' text editor (ganymede#1573):
 * the browser app's panel, held by `file-page.ts`, which has no React of its
 * own. Loaded for the first list.
 */
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { FileReferences, type ReferencesHost } from '../components/FileReferences';
import type { FoundReferences } from './lsp/file-load';

/** Shows the list in `parent`; what it gives takes it away. */
export function showReferences(
  parent: HTMLElement,
  found: FoundReferences,
  host: ReferencesHost,
): () => void {
  const root = createRoot(parent);
  root.render(createElement(FileReferences, { found, host }));
  return () => root.unmount();
}
