/**
 * The part of language server support every notebook loads: ask the server
 * what it has, and only then load the client (`cell-problems.ts`).
 */
import type { ServerConnection } from '@jupyterlab/services';
import type { Notebook } from '@jupyterlab/notebook';
import type { IDisposable } from '@lumino/disposable';
import { LANGUAGES } from '../kernel-comm';
import type { LanguageBackend } from '../language-service';
import type { NotebookHost } from './cell-problems';
import { fetchLanguageServers } from './page-servers';

export type LanguageServers = ReturnType<typeof attachLanguageServers>;

export function attachLanguageServers(
  notebook: Notebook,
  settings: ServerConnection.ISettings,
  path: () => string,
  host: NotebookHost,
): IDisposable & {
  /** What answers hover and the rest (#1476), once the client has loaded. */
  backend(): LanguageBackend | undefined;
  /**
   * While it isn't known what a server here can do: settles when it is.
   * Undefined otherwise, and for notebooks no server is asked about.
   */
  settling(): Promise<void> | undefined;
} {
  let attached: (IDisposable & { backend: LanguageBackend }) | undefined;
  let disposed = false;
  let loaded = false;
  const loading = fetchLanguageServers(settings)
    .then(async status => {
      if (!status || disposed) return;
      const { attachCellProblems } = await import('./cell-problems');
      // Disposed while the client loaded.
      if (!(disposed as boolean)) {
        attached = attachCellProblems(notebook, settings, status, path, host);
      }
    })
    .catch((e: unknown) => console.warn('Couldn’t start the language servers:', e))
    .finally(() => (loaded = true));
  const backend = () => (disposed ? undefined : attached?.backend);
  return {
    backend,
    settling() {
      const info = notebook.model?.getMetadata('language_info') as { name?: unknown } | undefined;
      const name = typeof info?.name === 'string' ? info.name.toLowerCase() : '';
      if (disposed || !name || LANGUAGES.test(name)) return undefined;
      return loaded ? backend()?.connecting?.() : loading.then(() => backend()?.connecting?.());
    },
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
