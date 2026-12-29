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
});
