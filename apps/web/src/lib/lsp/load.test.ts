/**
 * The handle `attachLanguageServers` returns, with the client's own module
 * held back so it can be disposed while that loads.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Notebook } from '@jupyterlab/notebook';
import { fakeSettings } from '../../test/fake-language-server';
import { attachLanguageServers } from './load';

const client = vi.hoisted(() => {
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  return { held, release: () => release(), asked: vi.fn(), attach: vi.fn() };
});
vi.mock('./cell-problems', async () => {
  client.asked();
  await client.held;
  return { attachCellProblems: client.attach };
});

const HOST = { list: () => Promise.resolve([]), open: () => {} };
const BODY = {
  rootUri: 'file:///root',
  virtualDocumentsUri: 'file:///root/.virtual_documents',
  specs: { pyright: { languages: ['python'] } },
};
const attach = () =>
  attachLanguageServers(
    {} as Notebook,
    fakeSettings({ fetch: () => Promise.resolve(new Response(JSON.stringify(BODY))) }),
    () => 'a.ipynb',
    HOST,
  );
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe('attachLanguageServers', () => {
  it('doesn’t start a client disposed while it loaded', async () => {
    const handle = attach();
    await vi.waitFor(() => expect(client.asked).toHaveBeenCalled());
    handle.dispose();
    client.release();
    await settle();
    expect(client.attach).not.toHaveBeenCalled();
  });

  it('disposes the client it started, and hands on its backend until then', async () => {
    const dispose = vi.fn();
    const backend = {};
    client.attach.mockReturnValue({ dispose, backend });
    const handle = attach();
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalled());
    expect(dispose).not.toHaveBeenCalled();
    expect(handle.backend()).toBe(backend);
    handle.dispose();
    expect(handle.backend()).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(handle.isDisposed).toBe(true);
  });

  const notebookOf = (name?: string) =>
    ({ model: { getMetadata: () => (name ? { name } : undefined) } }) as unknown as Notebook;
  const settingsFor = (body: object) =>
    fakeSettings({ fetch: () => Promise.resolve(new Response(JSON.stringify(body))) });

  it('settles once it knows the servers and they have connected', async () => {
    let connected!: () => void;
    const connecting = new Promise<void>(resolve => (connected = resolve));
    client.attach.mockReturnValue({ dispose: vi.fn(), backend: { connecting: () => connecting } });
    const handle = attachLanguageServers(notebookOf('python'), settingsFor(BODY), () => 'a', HOST);
    let settled = false;
    const settling = handle.settling()!.then(() => (settled = true));
    await settle();
    expect(settled).toBe(false);
    connected();
    await settling;
    handle.dispose();
    expect(handle.settling()).toBeUndefined();
  });

  it.each([['typescript'], ['javascript'], [undefined]])(
    'has nothing to wait for in a %s notebook',
    name => {
      const handle = attachLanguageServers(notebookOf(name), settingsFor(BODY), () => 'a', HOST);
      expect(handle.settling()).toBeUndefined();
      handle.dispose();
    },
  );
});
