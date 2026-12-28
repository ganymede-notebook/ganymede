// Stands in for the PWA plugin's `virtual:pwa-register` under Vitest.
import type { RegisterSWOptions } from 'vite-plugin-pwa/types';

/** What the page last registered with, for a test to call its hooks. */
export let registered: RegisterSWOptions | undefined;

export function registerSW(options?: RegisterSWOptions): () => Promise<void> {
  registered = options;
  return async () => {};
}
