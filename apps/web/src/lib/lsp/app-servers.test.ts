// The way to language servers through the app (#1570), with a stand-in app.
import { describe, expect, it, vi } from 'vitest';
import { createAppServers, type AppQuestion } from './app-servers';

function start(answer: (q: AppQuestion) => unknown = () => undefined) {
  const asked: AppQuestion[] = [];
  const servers = createAppServers(q => {
    asked.push(q);
    return Promise.resolve().then(() => answer(q));
  });
  return { servers, asked };
}
const settled = () => new Promise(resolve => setTimeout(resolve));
const refuse = () => {
  throw new Error('refused');
};

describe('the servers through the app', () => {
  it('reads the status the app got, and takes a refusal for no servers', async () => {
    const { servers, asked } = start(() => ({
      rootUri: 'file:///root',
      workspaceFolders: true,
      specs: { ruff: { languages: ['python'], mime_types: [] } },
    }));
    expect(await servers.source.status()).toEqual({
      rootUri: 'file:///root',
      workspaceFolders: true,
      servers: [{ name: 'ruff', languages: ['python'], mimeTypes: [] }],
    });
    expect(asked).toEqual([{ ask: 'status' }]);
    expect(await start(refuse).servers.source.status()).toBeNull();
  });

  it('lists a folder, leaving out what is no entry', async () => {
    const { servers, asked } = start(() => [{ name: 'a.py', type: 'file' }, null, { name: 1 }]);
    expect(await servers.list('src')).toEqual([{ name: 'a.py', type: 'file' }]);
    expect(asked).toEqual([{ ask: 'list', path: 'src' }]);
    await expect(start(refuse).servers.list('src')).rejects.toThrow('refused');
  });

  it('reads a file’s text, and nothing else for it', async () => {
    const { servers, asked } = start(() => 'moon = 4\n');
    expect(await servers.read('src/a.py')).toBe('moon = 4\n');
    expect(asked).toEqual([{ ask: 'read', path: 'src/a.py' }]);
    await expect(start(() => null).servers.read('a')).rejects.toThrow();
    await expect(start(refuse).servers.read('a')).rejects.toThrow('refused');
  });

  it('carries each socket’s messages apart', () => {
    const { servers, asked } = start();
    const one = servers.source.open('ruff');
    const two = servers.source.open('pyright');
    const heard: unknown[] = [];
    one.onopen = () => heard.push('one open');
    one.onmessage = e => heard.push(['one', e.data]);
    two.onmessage = e => heard.push(['two', e.data]);
    expect(one.readyState).toBe(one.CONNECTING);

    servers.event({ id: 1, type: 'open' });
    expect(one.readyState).toBe(one.OPEN);
    expect(two.readyState).toBe(two.CONNECTING);
    one.send('hello');
    servers.event({ id: 2, type: 'message', data: 'b' });
    servers.event({ id: 1, type: 'message', data: 'a' });

    expect(heard).toEqual(['one open', ['two', 'b'], ['one', 'a']]);
    expect(asked).toEqual([
      { ask: 'connect', id: 1, server: 'ruff' },
      { ask: 'connect', id: 2, server: 'pyright' },
      { ask: 'send', id: 1, data: 'hello' },
    ]);
  });

  it('tells once of a socket the app closed, and hears nothing after', () => {
    const { servers } = start();
    const socket = servers.source.open('ruff');
    socket.onclose = vi.fn();
    socket.onmessage = vi.fn();
    servers.event({ id: 1, type: 'close' });
    servers.event({ id: 1, type: 'close' });
    servers.event({ id: 1, type: 'message', data: 'late' });
    expect(socket.onclose).toHaveBeenCalledOnce();
    expect(socket.onmessage).not.toHaveBeenCalled();
    expect(socket.readyState).not.toBe(socket.OPEN);
  });

  it('closes a socket once', () => {
    const { servers, asked } = start();
    const socket = servers.source.open('ruff');
    socket.close();
    socket.close();
    expect(asked.filter(q => q.ask === 'close')).toEqual([{ ask: 'close', id: 1 }]);
  });

  it.each(['connect', 'send'])('takes a refused %s for a closed socket', async refused => {
    const { servers } = start(q => (q.ask === refused ? refuse() : undefined));
    const socket = servers.source.open('ruff');
    socket.onclose = vi.fn();
    socket.send('x');
    await settled();
    expect(socket.onclose).toHaveBeenCalledOnce();
  });

  it('tells once of a socket whose connect and send were both refused', async () => {
    const socket = start(refuse).servers.source.open('ruff');
    socket.onclose = vi.fn();
    socket.send('x');
    await settled();
    expect(socket.onclose).toHaveBeenCalledOnce();
  });
});
