/**
 * Emmet's page setting (#1526): whether Tab expands abbreviations, on unless
 * the person turned it off; and how an editor ends an undo step around an
 * expansion. Kept like Wrap Code's switch (`wrap-code.ts`).
 */
import { Facet } from '@codemirror/state';

const KEY = 'ganymede-ui:emmet-tab';
/** The switch for this page when local storage can't hold it. */
let fallback: boolean | undefined;

export function emmetTabEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return fallback ?? true;
  }
}

export function setEmmetTabEnabled(on: boolean): void {
  try {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, 'off');
    fallback = undefined;
  } catch {
    // Private mode: for this page only.
    fallback = on;
  }
}

/** For tests: forget a switch kept only in this page. */
export function resetEmmetTabForTests(): void {
  fallback = undefined;
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

/**
 * Ends the current undo step of an editor whose undo isn't CodeMirror's (a
 * cell's, in Yjs), so an expansion is undone on its own.
 */
export const historyBreak = Facet.define<() => void>();
