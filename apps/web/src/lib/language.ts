import type * as nbformat from '@jupyterlab/nbformat';
import type { INotebookModel } from '@jupyterlab/notebook';

/**
 * Give the notebook a cell language before its kernel starts (#352).
 *
 * The editors take their language, and so their highlighting, from
 * `metadata.language_info`, which the kernel's info reply fills in. Kernels
 * start on the first run (or Tab or Shift+Tab), so until then a notebook
 * saved without it (or a new one) would edit as plain text. This sets
 * `{ name: language }` from the kernelspec instead; the kernel's full
 * `language_info` replaces it once the kernel starts.
 *
 * With `replace`, a known language is overwritten too: for a
 * kernel picked before one has started. Doesn't mark the model dirty.
 */
export function seedLanguage(
  model: INotebookModel,
  language: string | undefined,
  replace = false,
): void {
  if (!language || model.isDisposed) return;
  const before = model.getMetadata('language_info') as { name?: unknown } | undefined;
  // JupyterLab's model starts with `{ name: '' }`: no language yet.
  const known = typeof before?.name === 'string' && before.name !== '';
  if (known && (!replace || before.name === language)) return;
  const wasDirty = model.dirty;
  model.setMetadata('language_info', { name: language });
  model.dirty = wasDirty;
}

/**
 * `content` naming the cells' language, for a model about to read a file in
 * place of what it holds: the file's own, or else what the running `kernel`
 * reported, or else `{ name: seed }` as `seedLanguage` gives a file just
 * opened. Read without it, a model has no language for a moment, and what
 * follows the language (the language servers) starts over.
 */
export function withLanguage(
  content: nbformat.INotebookContent,
  kernel: nbformat.ILanguageInfoMetadata | undefined,
  seed: string | undefined,
): nbformat.INotebookContent {
  if (content.metadata.language_info?.name) return content;
  const info = kernel ?? (seed ? { name: seed } : undefined);
  return info ? { ...content, metadata: { ...content.metadata, language_info: info } } : content;
}
