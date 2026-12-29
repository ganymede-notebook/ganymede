/**
 * Which language servers the notebook's server has (`GET lsp/status`, as
 * `jupyter-lsp` answers it, with Ganymede's `rootUri` and
 * `workspaceFolders`). A server without
 * them (none configured, an older Ganymede, a stock Jupyter server) answers
 * something else, or nothing: that is `null`, not an error.
 */
import { URLExt } from '@jupyterlab/coreutils';
import type { ServerConnection } from '@jupyterlab/services';
import { serverGet } from '../server-request';

export interface ServerSpec {
  name: string;
  languages: string[];
  mimeTypes: string[];
}

export interface LanguageServerStatus {
  /** In name order. */
  servers: ServerSpec[];
  rootUri: string;
  virtualDocumentsUri: string;
  /**
   * The relay shares workspace folders between clients, so a client may name
   * them. An older one, as a connected machine may run, passes each change
   * straight to the server, and one editor's removal takes another's folder.
   */
  workspaceFolders?: boolean;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function parseStatus(body: unknown): LanguageServerStatus | null {
  const status = record(body);
  const specs = record(status?.specs);
  const { rootUri, virtualDocumentsUri } = status ?? {};
  if (!specs || typeof rootUri !== 'string' || typeof virtualDocumentsUri !== 'string') {
    return null;
  }
  const servers = Object.keys(specs)
    // Dots would climb out of `lsp/ws/`.
    .filter(name => name !== '.' && name !== '..')
    .sort((a, b) => a.localeCompare(b))
    .map(name => ({
      name,
      languages: strings(record(specs[name])?.languages),
      mimeTypes: strings(record(specs[name])?.mime_types),
    }));
  const workspaceFolders = status!.workspaceFolders === true;
  return servers.length ? { servers, rootUri, virtualDocumentsUri, workspaceFolders } : null;
}

export async function fetchLanguageServers(
  settings: ServerConnection.ISettings,
): Promise<LanguageServerStatus | null> {
  try {
    const url = URLExt.join(settings.baseUrl, 'lsp/status');
    return parseStatus(await serverGet(settings, url, res => res.json() as Promise<unknown>));
  } catch {
    // No servers here, or no server: nothing to show either way.
    return null;
  }
}

/** The names of the servers for a notebook's language or MIME type. */
export function serversFor(
  status: LanguageServerStatus,
  language: string,
  mimeType: string | undefined,
): string[] {
  const wanted = language.toLowerCase();
  return status.servers
    .filter(
      s =>
        s.languages.some(l => l.toLowerCase() === wanted) ||
        (!!mimeType && s.mimeTypes.includes(mimeType)),
    )
    .map(s => s.name);
}
