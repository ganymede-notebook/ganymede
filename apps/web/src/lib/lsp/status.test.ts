import { describe, expect, it, vi } from 'vitest';
import { fakeSettings } from '../../test/fake-language-server';
import { fetchLanguageServers } from './page-servers';
import { serversFor } from './status';

const STATUS = {
  version: 2,
  rootUri: 'file:///root',
  virtualDocumentsUri: 'file:///root/.virtual_documents',
  specs: {
    ruff: { languages: ['Python'] },
    'by-mime': { languages: [], mime_types: ['text/x-python'] },
    pyright: { languages: ['python'], mime_types: ['text/x-python'] },
    ts: { languages: ['typescript'] },
    '..': { languages: ['python'] },
  },
};

const answering = (answer: () => Promise<Response>) => {
  const fetch = vi.fn((_: RequestInfo, _init?: RequestInit) => answer());
  return { fetch, settings: fakeSettings({ fetch: fetch as typeof globalThis.fetch }) };
};
const json =
  (body: unknown, status = 200) =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('language server status', () => {
  it('asks the server of the settings, with their token', async () => {
    const { fetch, settings } = answering(json(STATUS));
    const status = (await fetchLanguageServers(settings))!;
    expect(status.servers.map(s => s.name)).toEqual(['by-mime', 'pyright', 'ruff', 'ts']);
    const request = fetch.mock.calls[0]![0] as Request;
    expect(request.url).toContain('http://test.invalid/lsp/status');
    expect(request.headers.get('Authorization')).toBe('token t k&n');
  });

  it('says folders are shared only where the server does', async () => {
    const read = async (body: object) =>
      (await fetchLanguageServers(answering(json(body)).settings))!.workspaceFolders;
    expect(await read({ ...STATUS, workspaceFolders: true })).toBe(true);
    expect(await read(STATUS)).toBe(false);
  });

  it('matches by language name, in any case, or MIME type, in name order', async () => {
    const status = (await fetchLanguageServers(answering(json(STATUS)).settings))!;
    expect(serversFor(status, 'python', undefined)).toEqual(['pyright', 'ruff']);
    expect(serversFor(status, 'PYTHON', 'text/x-python')).toEqual(['by-mime', 'pyright', 'ruff']);
    expect(serversFor(status, 'r', 'text/x-rsrc')).toEqual([]);
  });

  it.each([
    ['a 404 (no extension)', json({ message: 'Not Found' }, 404)],
    ['an older Ganymede, without rootUri', json({ version: 2, specs: STATUS.specs })],
    ['no servers configured', json({ ...STATUS, specs: {} })],
    ['a page instead', () => Promise.resolve(new Response('<html>'))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('is null, and logs no error, for %s', async (_, answer) => {
    const error = vi.spyOn(console, 'error');
    const warn = vi.spyOn(console, 'warn');
    await expect(fetchLanguageServers(answering(answer).settings)).resolves.toBeNull();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
