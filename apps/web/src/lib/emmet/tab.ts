/**
 * Tab and the two commands for Emmet (#1526). Tab goes to a snippet's next
 * field, an open completion list, Emmet, then what it did before; Emmet's
 * library loads the first time there is somewhere to use it.
 */
import { completionStatus, hasNextSnippetField, snippet } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { Prec, type EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { askNameNear } from '../language-editor';
import { emmetContext, wrapContext, type EmmetContext } from './context';
import type { Expansion } from './expand';
import { emmetTabEnabled, historyBreak } from './settings';

type Expander = typeof import('./expand');

/** How long a first Tab waits for the library before it does what it did. */
export const LOAD_WAIT_MS = 2000;

let loaded: Expander | undefined;
let loading: Promise<Expander> | undefined;
let importExpander = (): Promise<Expander> => import('./expand');

export function loadEmmet(): Promise<Expander> {
  loading ??= importExpander().then(
    module => (loaded = module),
    (e: unknown) => {
      // The next need asks again.
      loading = undefined;
      throw e;
    },
  );
  return loading;
}

/** For tests: forget the library, and load it with `load`. */
export function resetEmmetForTests(load?: () => Promise<Expander>): void {
  loaded = undefined;
  loading = undefined;
  importExpander = load ?? (() => import('./expand'));
}

const failed = (e: unknown) => console.warn('Couldn’t expand an Emmet abbreviation:', e);

/** The library, or undefined where it can't be fetched; the next need asks again. */
const tryLoad = () =>
  loadEmmet().catch((e: unknown) => {
    console.warn('Couldn’t load Emmet:', e);
    return undefined;
  });

/** Fetches the library once the cursor is somewhere Tab could expand. */
export function emmetPreload(): Extension {
  return EditorView.updateListener.of(update => {
    if (loaded || loading || !update.docChanged || !emmetTabEnabled()) return;
    const { state } = update;
    const place = emmetContext(state, state.selection.main.head)?.place;
    if (place === 'markup' || place === 'declaration') tryLoad().catch(failed);
  });
}

/** Where Tab may ask Emmet; null leaves the key to what it did before. */
export function tabContext(state: EditorState): EmmetContext | null {
  const { main, ranges } = state.selection;
  if (!emmetTabEnabled() || state.readOnly || ranges.length > 1 || !main.empty) return null;
  if (hasNextSnippetField(state) || completionStatus(state) === 'active') return null;
  // Nothing, or a `<`, before the cursor.
  if (!/[^\s<]$/.test(state.sliceDoc(Math.max(0, main.head - 1), main.head))) return null;
  const found = emmetContext(state, main.head);
  return found?.place === 'markup' || found?.place === 'declaration' ? found : null;
}

/** An expansion into the editor, one step of undo. */
export function insertExpansion(view: EditorView, { from, to, template }: Expansion): void {
  const { state } = view;
  let made: ReturnType<EditorState['update']> | undefined;
  snippet(template)({ state, dispatch: tr => (made = tr) }, null, from, to);
  const breaks = state.facet(historyBreak);
  breaks.forEach(end => end());
  view.dispatch({
    changes: made!.changes,
    selection: made!.selection,
    effects: made!.effects,
    annotations: isolateHistory.of('full'),
    userEvent: 'input.complete',
    scrollIntoView: true,
  });
  breaks.forEach(end => end());
}

const tryExpand = (emmet: Expander, view: EditorView, ctx: EmmetContext): boolean => {
  const expansion = emmet.expandAt(view.state, view.state.selection.main.head, ctx);
  if (expansion) insertExpansion(view, expansion);
  return !!expansion;
};

/** Whether `view` can't be edited, or is gone: asked again after each wait. */
const locked = (view: EditorView, canEdit: () => boolean) =>
  view.state.readOnly || !view.dom.isConnected || !canEdit();

const always = () => true;

const within = <T>(promise: Promise<T>): Promise<T | undefined> =>
  Promise.race([promise, new Promise<undefined>(resolve => setTimeout(resolve, LOAD_WAIT_MS))]);

/**
 * Tab: true when Emmet takes the key. While the library isn't there yet the
 * key is held, and `otherwise` does what it would have if nothing expands;
 * it is dropped when the text or the cursor moved on meanwhile, or the
 * document can no longer be edited (`canEdit`, beside the editor's own state).
 */
export function emmetTab(
  view: EditorView,
  otherwise: () => void,
  canEdit: () => boolean = always,
): boolean {
  const ctx = tabContext(view.state);
  if (!ctx) return false;
  if (loaded) return tryExpand(loaded, view, ctx);
  const { doc, selection } = view.state;
  within(tryLoad())
    .then(emmet => {
      const moved = view.state.doc !== doc || !view.state.selection.eq(selection);
      if (moved || locked(view, canEdit)) return;
      if (!emmet || !tryExpand(emmet, view, ctx)) otherwise();
    })
    .catch(failed);
  return true;
}

let replaying = false;

/** Whether the Tab under way is one handed on by `pressTab`. */
export const isReplayedTab = () => replaying;

/** Tab again, past Emmet, for the key's other bindings. */
export function pressTab(view: EditorView): void {
  replaying = true;
  try {
    view.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Tab',
        code: 'Tab',
        keyCode: 9,
        bubbles: true,
        cancelable: true,
      }),
    );
  } finally {
    replaying = false;
  }
}

/** Tab for an editor whose keys are CodeMirror's: a text file's. */
export function emmetKeys(): Extension {
  return [
    // Ahead of completion's Tab, which opens a list after any text.
    Prec.highest(
      keymap.of([{ key: 'Tab', run: view => !replaying && emmetTab(view, () => pressTab(view)) }]),
    ),
    emmetPreload(),
  ];
}

export const NOTHING = 'There is no Emmet abbreviation at the cursor.';

/** The Expand Abbreviation command: asked for, so JSX expands where code could be. */
export async function expandAbbreviationIn(
  view: EditorView,
  notify: (message: string) => void,
  canEdit: () => boolean = always,
): Promise<boolean> {
  if (locked(view, canEdit)) return false;
  const { doc, selection } = view.state;
  // What is selected isn't an abbreviation, and would be written over.
  if (!selection.main.empty) {
    notify(NOTHING);
    return false;
  }
  const emmet = await tryLoad();
  if (!emmet) {
    notify('Couldn’t load Emmet.');
    return false;
  }
  if (view.state.doc !== doc || locked(view, canEdit)) return false;
  const pos = selection.main.head;
  const ctx = emmetContext(view.state, pos);
  const expansion = ctx && emmet.expandAt(view.state, pos, ctx);
  if (!expansion) {
    notify(NOTHING);
    return false;
  }
  insertExpansion(view, expansion);
  view.focus();
  return true;
}

/**
 * The Wrap with Abbreviation command: the selection, or else the cursor's
 * line, asking for the abbreviation unless it is `given`.
 */
export async function wrapWithAbbreviationIn(
  view: EditorView,
  notify: (message: string) => void,
  { given, canEdit = always }: { given?: string | undefined; canEdit?: () => boolean } = {},
): Promise<boolean> {
  if (locked(view, canEdit)) return false;
  const { doc, selection } = view.state;
  let { from, to } = selection.main;
  if (from === to) {
    const line = doc.lineAt(from);
    from = line.from + /^\s*/.exec(line.text)![0].length;
    to = line.from + line.text.trimEnd().length;
  }
  // A selection of whole lines, its indentation and last newline aside.
  from += /^\s*/.exec(doc.sliceString(from, to))![0].length;
  to = from + doc.sliceString(from, to).trimEnd().length;
  const ctx = from < to ? wrapContext(view.state, from, to) : null;
  if (ctx === 'apart') {
    notify('Select whole elements, or text, in one element.');
    return false;
  }
  if (!ctx) {
    notify('Only HTML and JSX can be wrapped.');
    return false;
  }
  const loading = tryLoad();
  const abbreviation = (given ?? (await askNameNear(view, '', 'Abbreviation').result))?.trim();
  if (!abbreviation) return false;
  const emmet = await loading;
  if (!emmet) {
    notify('Couldn’t load Emmet.');
    return false;
  }
  if (view.state.doc !== doc) {
    notify('The text changed meanwhile, so nothing was wrapped.');
    return false;
  }
  if (locked(view, canEdit)) {
    notify('This can’t be edited now, so nothing was wrapped.');
    return false;
  }
  const expansion = emmet.wrapWith(view.state, from, to, ctx, abbreviation);
  if (!expansion) {
    notify(`Emmet can’t wrap with “${abbreviation}”.`);
    return false;
  }
  insertExpansion(view, expansion);
  view.focus();
  return true;
}
