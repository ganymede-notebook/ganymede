/**
 * The part of language server support every notebook loads: ask the server
 * what it has, and only then load the client (`cell-problems.ts`).
 */
import type { ServerConnection } from '@jupyterlab/services';
import type { Notebook } from '@jupyterlab/notebook';
import type { IDisposable } from '@lumino/disposable';
import type { LanguageBackend } from '../language-service';
import { fetchLanguageServers } from './status';

export function attachLanguageServers(
  notebook: Notebook,
  settings: ServerConnection.ISettings,
  path: () => string,
): IDisposable & {
  /** What answers hover and the rest (#1476), once the client has loaded. */
  backend(): LanguageBackend | undefined;
} {
  let attached: (IDisposable & { backend: LanguageBackend }) | undefined;
  let disposed = false;
  void fetchLanguageServers(settings)
    .then(async status => {
      if (!status || disposed) return;
      const { attachCellProblems } = await import('./cell-problems');
      // Disposed while the client loaded.
      if (!(disposed as boolean)) {
        attached = attachCellProblems(notebook, settings, status, path);
      }
    })
    .catch((e: unknown) => console.warn('Couldn’t start the language servers:', e));
  return {
    backend: () => (disposed ? undefined : attached?.backend),
    get isDisposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      attached?.dispose();
    },
  };
}
