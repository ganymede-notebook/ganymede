/**
 * A text file's own `file://` URI under the server's root (`rootUri` of
 * `lsp/status`), and back: what a definition elsewhere opens. The root may
 * be `/` (the Mac app's), a Windows drive or a share.
 */
import { decodedUri } from './workspace';

const withSlash = (uri: string) => (uri.endsWith('/') ? uri : `${uri}/`);

export function fileUri(rootUri: string, path: string): string {
  return withSlash(rootUri) + path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

/** The contents path of the file `uri` names under `rootUri`; null when it isn't under it. */
export function pathUnder(rootUri: string, uri: string): string | null {
  const root = withSlash(decodedUri(rootUri));
  const file = decodedUri(uri);
  if (!file.startsWith(root)) return null;
  const parts = file.slice(root.length).split('/').filter(Boolean);
  // A way out of the root written as if inside it.
  return parts.length && !parts.some(p => p === '.' || p === '..') ? parts.join('/') : null;
}

/**
 * Whether the page won't open the file at `path` in an editor: a notebook, or
 * anything hidden (a `.venv`), which the contents API doesn't serve.
 */
export const unopened = (path: string) =>
  path.split('/').some(part => part.startsWith('.')) || /\.ipynb$/i.test(path);
