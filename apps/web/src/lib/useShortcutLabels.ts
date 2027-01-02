import { useSyncExternalStore } from 'react';
import { shortcutsRevision, subscribe, withKeys } from './shortcuts';

/** `withKeys`, re-rendering the component when a shortcut changes. */
export function useShortcutLabels(): typeof withKeys {
  useSyncExternalStore(subscribe, shortcutsRevision, shortcutsRevision);
  return withKeys;
}
