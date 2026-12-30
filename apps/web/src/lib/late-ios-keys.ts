/**
 * One Return adds one line on a slow iPhone or iPad (#1567).
 *
 * On iOS, CodeMirror doesn't prevent Enter, Backspace or Delete: WebKit makes
 * its own change, and CodeMirror runs its key handlers in its place, through a
 * `keydown` it dispatches itself (`synthetic`), when that change arrives or
 * after 50 ms. On a slow device the change can come after those 50 ms. The key
 * has then run already, and WebKit's change is read as a second one: two lines
 * for one Return. This stops such a late change at its `beforeinput`.
 *
 * CodeMirror holds back ⌃D, ⌃T, ⌃H, ⌃K and ⌃O too. They are left out: they
 * come from a hardware keyboard only, and their changes have no input type of
 * their own to tell them from another key's.
 */
import { Facet, type Extension } from '@codemirror/state';
import { ViewPlugin, type EditorView } from '@codemirror/view';

interface Options {
  /** Whether CodeMirror takes this browser for iOS. */
  ios?: boolean;
  /** Whether WebKit will follow this `keydown` with a change of its own. */
  trusted?: (event: KeyboardEvent) => boolean;
}

/** As `@codemirror/view` decides it. */
function isIOS(): boolean {
  return (
    /Apple Computer/.test(navigator.vendor) &&
    (/Mobile\/\w+/.test(navigator.userAgent) || navigator.maxTouchPoints > 2)
  );
}

/** The keys CodeMirror holds back, and the changes WebKit makes for them. */
const HELD: Record<number, RegExp> = {
  8: /^delete\w*Backward$/, // Backspace
  13: /^insert(Paragraph|LineBreak)$/, // Enter
  46: /^delete\w*Forward$/, // Delete
};

/**
 * How long after CodeMirror ran a key its change is still looked for. An older
 * run no longer takes a change that came with no `keydown`: dictation, say.
 */
const STALE_MS = 2000;

const settings = Facet.define<Options, Options>({ combine: values => values[0] ?? {} });

// When in doubt, WebKit's change is let through, which is what happens without
// this extension.
export const lateIOSKeysPlugin = ViewPlugin.define((view: EditorView) => {
  const { ios = isIOS(), trusted = (e: KeyboardEvent) => e.isTrusted } = view.state.facet(settings);
  if (!ios) return {};

  /** WebKit follows the last `keydown` of a held key with a change. */
  let real = false;
  /** A change was let through, and CodeMirror hasn't read it yet. */
  let unread = false;
  /** CodeMirror's `keydown`s for the keys its timer ran: their changes are still to come. */
  let owed: KeyboardEvent[] = [];

  const keydown = (event: KeyboardEvent & { synthetic?: boolean }) => {
    if (!(event.keyCode in HELD)) return;
    // A constructed `keydown` (the keyboard bar's) is followed by no change.
    if (!event.synthetic) real = trusted(event);
    // CodeMirror is reading a change that was let through: nothing is owed.
    else if (unread) unread = false;
    else if (real) owed.push(event);
  };

  const beforeinput = (event: InputEvent) => {
    // An autocorrection before Return (`insertReplacementText`) is no key's change.
    if (!Object.values(HELD).some(types => types.test(event.inputType))) return;
    owed = owed.filter(run => event.timeStamp - run.timeStamp <= STALE_MS);
    const run = owed.shift();
    // Another key's run is first: its change never came. CodeMirror holds one
    // key at a time, so of two different keys pressed quickly only one runs.
    if (run && !HELD[run.keyCode]!.test(event.inputType)) owed = [];
    // Run and handled (a completion accepted by Return included): the change
    // would be a second one. A run that no handler took changed nothing, so
    // WebKit's change is still wanted.
    else if (run?.defaultPrevented) {
      // CodeMirror ignores a prevented event.
      event.preventDefault();
      return;
    }
    unread = true;
  };

  // Native listeners: CodeMirror's `domEventHandlers` never see the first
  // `keydown`, which it keeps to itself. That one in the capture phase, to run
  // before CodeMirror's even when the extension is added to a live editor.
  const dom = view.contentDOM;
  dom.addEventListener('keydown', keydown, true);
  dom.addEventListener('beforeinput', beforeinput);
  return {
    // CodeMirror has read a change and had no key to run for it (dictation,
    // say): it dispatches the change itself, as input, deletions included.
    update(update) {
      if (update.transactions.some(tr => tr.isUserEvent('input'))) unread = false;
    },
    destroy() {
      dom.removeEventListener('keydown', keydown, true);
      dom.removeEventListener('beforeinput', beforeinput);
    },
  };
});

/** For every editor the app makes. It does nothing unless the browser is iOS. */
export function lateIOSKeys(options: Options = {}): Extension {
  return [settings.of(options), lateIOSKeysPlugin];
}
