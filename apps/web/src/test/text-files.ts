/**
 * A contents API over files held in memory, for the text editor's tests
 * (#1488): what the server answers for `get` and `save`, with its 404, its
 * 409 for a save over a newer file, and `last_modified` moving on each write.
 */
import type { Contents } from '@jupyterlab/services';
import { vi } from 'vitest';

type File = { bytes: Uint8Array; modified: number; writable: boolean };

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { response: { status } });

export function textFiles(initial: Record<string, string | Uint8Array> = {}) {
  const files = new Map<string, File>();
  let clock = 0;
  const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
  /** Writes a file as another program would. */
  const write = (path: string, text: string | Uint8Array, writable = true) => {
    const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    files.set(path, { bytes, modified: ++clock, writable });
  };
  for (const [path, text] of Object.entries(initial)) write(path, text);

  const model = (path: string, file: File): Contents.IModel => ({
    name: path.split('/').pop()!,
    path,
    type: 'file',
    writable: file.writable,
    created: stamp(0),
    last_modified: stamp(file.modified),
    size: file.bytes.length,
    mimetype: 'text/plain',
    content: null,
    format: null,
  });
  const found = (path: string) => {
    const file = files.get(path);
    if (!file) throw httpError(404, `No such file: ${path}`);
    return file;
  };

  const contents = {
    // As a server does: the first free `untitled` name in the folder.
    newUntitled: vi.fn(async ({ path: dir = '', ext = '' }: Contents.ICreateOptions) => {
      let name = `untitled${ext}`;
      for (let n = 1; files.has(dir ? `${dir}/${name}` : name); n++) name = `untitled${n}${ext}`;
      const path = dir ? `${dir}/${name}` : name;
      write(path, '');
      return model(path, files.get(path)!);
    }),
    // Ganymede's rename, which never replaces.
    rename: vi.fn(async (from: string, to: string) => {
      if (files.has(to)) throw httpError(409, `File already exists: ${to}`);
      files.set(to, found(from));
      files.delete(from);
      return model(to, files.get(to)!);
    }),
    delete: vi.fn(async (path: string) => {
      found(path);
      files.delete(path);
    }),
    get: vi.fn(async (path: string, options?: Contents.IFetchOptions) => {
      const file = found(path);
      const out = model(path, file);
      if (!options?.content) return out;
      if (options.format === 'base64') {
        let binary = '';
        for (const b of file.bytes) binary += String.fromCharCode(b);
        return { ...out, format: 'base64' as const, content: btoa(binary) };
      }
      const content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(file.bytes);
      return { ...out, format: 'text' as const, content };
    }),
    save: vi.fn(async (path: string, body: Partial<Contents.IModel>) => {
      const file = files.get(path);
      if (file && !file.writable) throw httpError(403, 'Permission denied');
      if (file && body.last_modified && stamp(file.modified) > body.last_modified) {
        throw httpError(409, 'The file changed on disk.');
      }
      write(path, body.content as string);
      return model(path, files.get(path)!);
    }),
  };

  return {
    contents,
    write,
    /** A change of permissions, which leaves the file's time alone. */
    chmod: (path: string, writable: boolean) => void (found(path).writable = writable),
    remove: (path: string) => void files.delete(path),
    move: (from: string, to: string) => {
      files.set(to, found(from));
      files.delete(from);
    },
    /** The file's text on "disk", byte order mark included. */
    read: (path: string) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(found(path).bytes),
    exists: (path: string) => files.has(path),
  };
}
