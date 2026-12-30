/**
 * The language servers of the page's own server. Apart from `file-load.ts`,
 * so that the Apple apps' editor page, which has no server, doesn't load
 * JupyterLab's services.
 */
import { URLExt } from '@jupyterlab/coreutils';
import type { ServerConnection } from '@jupyterlab/services';
import { serverGet } from '../server-request';
import type { ServerSource } from './file-load';
import type { LanguageSocket, OpenSocket } from './socket';
import { parseStatus, type LanguageServerStatus } from './status';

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

export function socketUrl(settings: ServerConnection.ISettings, name: string): string {
  let url = URLExt.join(settings.wsUrl, 'lsp/ws', encodeURIComponent(name));
  // As JupyterLab's kernel sockets do.
  if (settings.appendToken && settings.token !== '') {
    url += `?token=${encodeURIComponent(settings.token)}`;
  }
  return url;
}

/** Opens sockets to the page's own server. */
export const pageSockets =
  (settings: ServerConnection.ISettings): OpenSocket =>
  name =>
    // Its handlers take an event, which these leave out.
    new settings.WebSocket(socketUrl(settings, name)) as LanguageSocket;

export const pageServers = (settings: ServerConnection.ISettings): ServerSource => ({
  status: () => fetchLanguageServers(settings),
  open: pageSockets(settings),
});
