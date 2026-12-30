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

/** A change older than this is not the key's: dictation, say, has no `keydown`. */
const STALE_MS = 2000;

interface Press {
  down: KeyboardEvent;
  /** CodeMirror's own `keydown` for this press, once it has run the key. */
  ran?: KeyboardEvent;
  /** WebKit's change came first and was let through. */
  passed?: boolean;
}

const settings = Facet.define<Options, Options>({ combine: values => values[0] ?? {} });

export const lateIOSKeysPlugin = ViewPlugin.define((view: EditorView) => {
  const { ios = isIOS(), trusted = (e: KeyboardEvent) => e.isTrusted } = view.state.facet(settings);
  if (!ios) return {};

  // Oldest first: with a held key, or Return twice quickly, several presses can
  // wait for their changes, which come in the order of the presses.
  let presses: Press[] = [];

  // `defaultPrevented` is read later, not at the `keydown`: listeners after
  // this one may prevent the key, and then WebKit makes no change for it.
  const prune = (now: number) => {
    presses = presses.filter(p => !p.down.defaultPrevented && now - p.down.timeStamp <= STALE_MS);
  };

  const keydown = (event: KeyboardEvent & { synthetic?: boolean }) => {
    if (!(event.keyCode in HELD)) return;
    prune(event.timeStamp);
    if (event.synthetic) {
      // When a change that was let through makes CodeMirror run the key, this
      // is that run, even if it names a later press: the oldest without one.
      const press = presses.find(p => !p.ran && p.down.keyCode === event.keyCode);
      if (!press) return;
      if (press.passed) presses = presses.filter(p => p !== press);
      else press.ran = event;
      return;
    }
    // A change that was let through has been read by now.
    presses = presses.filter(p => !p.passed);
    // A constructed `keydown` (the keyboard bar's) is followed by no change.
    if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || !trusted(event)) {
      return;
    }
    presses.push({ down: event });
  };

  const beforeinput = (event: InputEvent) => {
    prune(event.timeStamp);
    presses = presses.filter(p => !p.passed);
    // An autocorrection before Return (`insertReplacementText`) matches no key.
    const press = presses.find(p => HELD[p.down.keyCode]!.test(event.inputType));
    if (!press) return;
    // Run and handled (a completion accepted by Return included): the change
    // would be a second one. A run that no handler took changed nothing, so
    // WebKit's change is still wanted.
    if (press.ran?.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
    } else if (!press.ran) {
      // CodeMirror runs the key when it reads the change.
      press.passed = true;
      return;
    }
    presses = presses.filter(p => p !== press);
  };
  // A press whose change never comes stays until it is stale. The next press's
  // change is then stopped in its place, and CodeMirror's timer runs that
  // press: still one line each.

  // Native listeners, in the capture phase: CodeMirror's `domEventHandlers`
  // never see the first `keydown`, which it keeps to itself.
  const dom = view.contentDOM;
  dom.addEventListener('keydown', keydown, true);
  dom.addEventListener('beforeinput', beforeinput, true);
  return {
    destroy() {
      dom.removeEventListener('keydown', keydown, true);
      dom.removeEventListener('beforeinput', beforeinput, true);
    },
  };
});

/** For every editor the app makes. It does nothing unless the browser is iOS. */
export function lateIOSKeys(options: Options = {}): Extension {
  return [settings.of(options), lateIOSKeysPlugin];
}
