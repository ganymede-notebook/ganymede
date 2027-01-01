/**
 * JupyterLite's real browser drive, over an in-memory localforage driver
 * (jsdom has no IndexedDB), so a test reads what the browser backend stores.
 */
import { ContentsManager } from '@jupyterlab/services';
import { BrowserStorageDrive } from '@jupyterlite/services';
import localforage from 'localforage';

/** A contents manager over a new drive; `name` keeps one test file's apart. */
export async function memoryBrowserContents(name: string): Promise<ContentsManager> {
  const stores = new Map<string, Map<string, unknown>>();
  const driver = {
    _driver: 'memory',
    _support: true,
    _initStorage(options: { storeName: string }) {
      const store = stores.get(options.storeName) ?? new Map<string, unknown>();
      stores.set(options.storeName, store);
      (this as unknown as { _store: Map<string, unknown> })._store = store;
    },
    clear: async () => {},
    getItem: async function (this: { _store: Map<string, unknown> }, key: string) {
      return this._store.get(key) ?? null;
    },
    setItem: async function (this: { _store: Map<string, unknown> }, key: string, v: unknown) {
      this._store.set(key, v);
      return v;
    },
    removeItem: async function (this: { _store: Map<string, unknown> }, key: string) {
      this._store.delete(key);
    },
    length: async function (this: { _store: Map<string, unknown> }) {
      return this._store.size;
    },
    key: async () => null,
    keys: async function (this: { _store: Map<string, unknown> }) {
      return [...this._store.keys()];
    },
    iterate: async function (
      this: { _store: Map<string, unknown> },
      fn: (v: unknown, k: string, n: number) => unknown,
    ) {
      let n = 1;
      for (const [k, v] of this._store) {
        const r = fn(v, k, n++);
        if (r !== undefined) return r;
      }
    },
  };
  await localforage.defineDriver(driver as never);
  const drive = new BrowserStorageDrive({
    localforage,
    storageName: name,
    storageDrivers: ['memory'],
  });
  await drive.initialize();
  return new ContentsManager({ defaultDrive: drive });
}
