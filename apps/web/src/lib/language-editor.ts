/**
 * The editor side of hover, signature help, go to definition and rename
 * (#676, #1476): what each code cell's CodeMirror adds, and the little input
 * that asks for a new name. The requests are `language-service.ts`.
 *
 * - Signature help is a tooltip above the cursor: it opens when `(` or `,`
 *   is typed, asks again as the cursor or text moves while it shows, and
 *   closes on Escape, on losing focus, or when the cursor leaves the call
 *   (the answer is null). While the kernel still loads TypeScript the answer
 *   is null too: the editor waits for it to load and asks once more, unless
 *   the cursor was moved or the help dismissed meanwhile.
 * - Resting the pointer on a name shows what a language server says about
 *   it. The kernel has no hover.
 * - Cmd-click (Ctrl-click elsewhere) and F12 go to the definition. Where
 *   one is answered, the click replaces CodeMirror's add-a-cursor click;
 *   Alt-drag still selects a rectangle.
 * - F2 renames the symbol. F12 and F2 are the defaults of the shortcuts
 *   table's `go-to-definition` and `rename-symbol`, so a rebinding applies.
 */
import { Prec, StateEffect, StateField } from '@codemirror/state';
import { EditorView, hoverTooltip, keymap, showTooltip, type Tooltip } from '@codemirror/view';
import type { ISessionContext } from '@jupyterlab/apputils';
import type { Cell } from '@jupyterlab/cells';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type { Notebook } from '@jupyterlab/notebook';
import { MimeModel, type IRenderMimeRegistry } from '@jupyterlab/rendermime';
import { type IDisposable } from '@lumino/disposable';
import {
  createLanguageService,
  LANGUAGE_TIMEOUT_MS,
  signatureParts,
  type Hover,
  type LanguageBackend,
  type LanguageHooks,
  type LanguageService,
  type SignatureHelp,
} from './language-service';
import { IS_MAC, matches } from './shortcuts';

/** The tooltip's content: the label with the active parameter marked, then the documentation. */
export function signatureDom(sig: SignatureHelp): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'cm-signature-help';
  const label = document.createElement('div');
  label.className = 'cm-signature-label';
  const { before, active, after } = signatureParts(sig);
  label.append(before);
  if (active) {
    const mark = document.createElement('strong');
    mark.className = 'cm-signature-active';
    mark.textContent = active;
    label.append(mark);
  }
  label.append(after);
  dom.append(label);
  const parameter = sig.parameters[sig.activeParameter];
  for (const [className, text] of [
    ['cm-signature-parameter-doc', parameter?.documentation],
    ['cm-signature-doc', sig.documentation],
  ] as const) {
    if (!text) continue;
    const doc = document.createElement('div');
    doc.className = className;
    doc.textContent = text;
    dom.append(doc);
  }
  return dom;
}

/**
 * A hover's content: Markdown through the renderer Markdown cells use, which
 * sanitizes it, and plain text as text.
 */
export function hoverDom(
  hover: Hover,
  rendermime: IRenderMimeRegistry,
): { dom: HTMLElement; destroy(): void } {
  const dom = document.createElement('div');
  dom.className = 'cm-hover-help';
  if (!hover.markdown) {
    const text = document.createElement('div');
    text.className = 'cm-hover-text';
    text.textContent = hover.text;
    dom.append(text);
    return { dom, destroy: () => {} };
  }
  const renderer = rendermime.createRenderer('text/markdown');
  dom.append(renderer.node);
  renderer
    .renderModel(new MimeModel({ data: { 'text/markdown': hover.text }, trusted: false }))
    .catch((e: unknown) => console.warn('Couldn’t show a hover:', e));
  return { dom, destroy: () => renderer.dispose() };
}

const setSignature = StateEffect.define<Tooltip | null>();

/** Closes the signature tooltip from outside the editor's own keymap. */
const closeSignature = StateEffect.define<null>();

const signatureField = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setSignature)) return e.value;
      if (e.is(closeSignature)) return null;
    }
    // The text moved under the tooltip (an edit, a rename): it stays at its place in the text.
    return value && tr.docChanged ? { ...value, pos: tr.changes.mapPos(value.pos) } : value;
  },
  provide: f => [
    showTooltip.from(f),
    // Marks the editor while the tooltip shows, so the notebook's Escape
    // binding (which runs first, in the capture phase) can yield to it.
    EditorView.editorAttributes.of(view =>
      view.state.field(f) ? { class: SIGNATURE_OPEN } : null,
    ),
  ],
});

/** The class an editor has while it shows signature help. */
export const SIGNATURE_OPEN = 'gm-mod-signature-help';

/**
 * Closes the signature help shown in an editor under `root`; the
 * notebook's Escape binding for an editor with SIGNATURE_OPEN.
 */
export function dismissSignatureHelp(root: Element): boolean {
  const el = root.querySelector(`.cm-editor.${SIGNATURE_OPEN}`);
  const view = el instanceof HTMLElement ? EditorView.findFromDOM(el) : null;
  if (!view) return false;
  view.dispatch({ effects: closeSignature.of(null) });
  return true;
}

/** Whether the edit typed the start of an argument list or the next argument. */
function typedArgument(update: {
  changes: {
    iterChanges: (
      f: (fa: number, ta: number, fb: number, tb: number, text: { toString(): string }) => void,
    ) => void;
  };
}): boolean {
  let typed = false;
  update.changes.iterChanges((_fa, _ta, _fb, _tb, text) => {
    // `(` with its closing bracket is two characters.
    if (/^(\(|,)/.test(text.toString())) typed = true;
  });
  return typed;
}

/** What an editor asks and does, about its own text: a cell's, or a text file's (#1513). */
export interface EditorAsks {
  signature(cursor: number): Promise<SignatureHelp | null>;
  /**
   * For a null signature: true once what answers has loaded, so it is worth
   * asking again (`LanguageService.loaded`). Left out, null is final.
   */
  loaded?(wanted: () => boolean): Promise<boolean>;
  hover(cursor: number): Promise<Hover | null>;
  can(feature: 'definition' | 'rename'): boolean;
  goToDefinition(): Promise<unknown>;
  rename(): Promise<unknown>;
  readonly isDisposed: boolean;
}

/**
 * What a code cell's editor gets: `service` answers for `cell`.
 * Exported for the tests.
 */
export function languageExtension(
  service: LanguageService,
  cell: Cell,
  /** Renders a hover's Markdown; without it there is no hover. */
  rendermime?: IRenderMimeRegistry,
) {
  return editorLanguageExtension(
    {
      signature: cursor => service.signature(cell, cursor),
      loaded: wanted => service.loaded(wanted, 'signature'),
      hover: cursor => service.hover(cell, cursor),
      can: feature => service.can(feature),
      goToDefinition: () => service.goToDefinition(cell),
      rename: () => service.rename(undefined, cell),
      get isDisposed() {
        return service.isDisposed;
      },
    },
    rendermime,
  );
}

/** Signature help, hover, go to definition and rename on an editor. */
export function editorLanguageExtension(asks: EditorAsks, rendermime?: IRenderMimeRegistry) {
  let epoch = 0;
  /** A request is out and its answer not read yet. */
  let pendingRequest = false;
  /** The request found nothing and waits for the language service to load. */
  let waiting = false;
  const cancel = () => {
    epoch++;
    pendingRequest = false;
    waiting = false;
  };
  const show = (view: EditorView, head: number, sig: SignatureHelp | null) => {
    // The pane or the cell went while the kernel answered (a cell that
    // went has its editor, and so its DOM, gone with it).
    if (asks.isDisposed || !view.dom.isConnected) return;
    view.dispatch({
      effects: setSignature.of(
        sig
          ? {
              pos: head,
              above: true,
              strictSide: true,
              arrow: false,
              create: () => ({ dom: signatureDom(sig) }),
            }
          : null,
      ),
    });
  };
  const signatureHelp = EditorView.updateListener.of(update => {
    const { view } = update;
    if (update.transactions.some(t => t.effects.some(e => e.is(closeSignature)))) {
      cancel();
      return;
    }
    if (!update.docChanged && !update.selectionSet) return;
    // What turns up later mustn't be for another call the cursor was put in.
    if (waiting && !update.docChanged) {
      if (!update.state.selection.eq(update.startState.selection)) cancel();
      return;
    }
    const open = update.state.field(signatureField) !== null;
    const wanted =
      open ||
      pendingRequest ||
      // A completion that left the cursor in a call's parentheses.
      update.transactions.some(t => t.isUserEvent('input.complete.call')) ||
      (update.docChanged &&
        update.transactions.some(t => t.isUserEvent('input.type')) &&
        typedArgument(update));
    if (!wanted) return;
    const mine = ++epoch;
    pendingRequest = true;
    waiting = false;
    const head = update.state.selection.main.head;
    // A null while the tooltip shows means the cursor left the call, and a
    // move alone is not a reason to have it turn up later.
    const mayWait = !open && update.docChanged;
    const current = () => mine === epoch && !asks.isDisposed && view.dom.isConnected;
    const answer = async () => {
      const sig = await asks.signature(head);
      if (sig || !mayWait || !asks.loaded || !current()) return sig;
      waiting = true;
      return (await asks.loaded(current)) && current() ? asks.signature(head) : null;
    };
    void answer().then(sig => {
      // The cursor or text moved on since: the later request answers.
      if (mine !== epoch) return;
      pendingRequest = false;
      waiting = false;
      show(view, head, sig);
    });
  });
  const hide = (view: EditorView) => {
    cancel();
    if (!view.state.field(signatureField)) return false;
    view.dispatch({ effects: setSignature.of(null) });
    return true;
  };

  return [
    signatureField,
    signatureHelp,
    hoverTooltip(
      async (_view, pos) => {
        if (!rendermime) return null;
        const hover = await asks.hover(pos);
        if (!hover) return null;
        return {
          pos: hover.from,
          end: hover.to,
          above: true,
          create: () => hoverDom(hover, rendermime),
        };
      },
      { hideOnChange: true },
    ),
    EditorView.domEventHandlers({
      blur: (_e, view) => {
        hide(view);
        return false;
      },
      mousedown: (e, view) => {
        if (e.button !== 0 || !(IS_MAC ? e.metaKey : e.ctrlKey) || !asks.can('definition'))
          return false;
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos === null) return false;
        e.preventDefault();
        view.dispatch({ selection: { anchor: pos } });
        void asks.goToDefinition();
        return true;
      },
    }),
    // The keys' bindings are the shortcuts table's, which a person can change.
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: e => {
          if (matches(e, 'go-to-definition') && asks.can('definition')) {
            void asks.goToDefinition();
            return true;
          }
          if (matches(e, 'rename-symbol') && asks.can('rename')) {
            // After the key's event has bubbled: the notebook's own keydown
            // handler puts the focus back in the editor, which would take it
            // from the input.
            setTimeout(() => void asks.rename(), 0);
            return true;
          }
          return false;
        },
      }),
    ),
    Prec.highest(keymap.of([{ key: 'Escape', run: view => hide(view) }])),
  ];
}

/** The input that asks for a new name next to the cursor: the name, Enter to rename, Escape to cancel. */
export function askNameNear(
  view: EditorView | undefined,
  current: string,
  asked = 'New name',
): { result: Promise<string | null>; cancel(): void } {
  const form = document.createElement('form');
  form.className = 'rename-prompt';
  const label = document.createElement('label');
  label.textContent = asked;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = current;
  input.spellcheck = false;
  input.autocomplete = 'off';
  label.append(input);
  form.append(label);
  let at: { left: number; bottom: number } | null | undefined;
  try {
    at = view?.coordsAtPos(view.state.selection.main.head);
  } catch {
    // Not laid out (hidden, or no layout): the corner.
  }
  form.style.left = `${Math.max(0, Math.round(at?.left ?? 24))}px`;
  form.style.top = `${Math.max(0, Math.round((at?.bottom ?? 24) + 4))}px`;
  document.body.append(form);
  let done!: (name: string | null) => void;
  const result = new Promise<string | null>(resolve => {
    done = name => {
      if (!form.isConnected) return;
      form.remove();
      resolve(name);
      view?.focus();
    };
  });
  form.addEventListener('submit', e => {
    e.preventDefault();
    done(input.value);
  });
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      done(null);
    }
  });
  // Deferred: the notebook's capture-phase keydown handler can take the
  // focus while Enter is on its way to the form, and the submit that
  // follows must still win.
  input.addEventListener('blur', () =>
    setTimeout(() => {
      if (document.activeElement !== input) done(null);
    }, 0),
  );
  input.focus();
  input.select();
  return { result, cancel: () => done(null) };
}

export interface LanguageFeatures extends IDisposable {
  readonly service: LanguageService;
}

/**
 * Give the code cells of `notebook` signature help, go to definition and
 * rename while their kernel answers the language comm, or else, with hover,
 * while one of `servers` is ready. `notify` shows a message the person should
 * see: a refusal, or where a definition is. `canEdit` says whether a rename
 * may change the notebook.
 */
export function attachLanguageFeatures(
  notebook: Notebook,
  session: ISessionContext,
  notify: LanguageHooks['notify'],
  servers?: () => LanguageBackend | undefined,
  canEdit?: LanguageHooks['canEdit'],
): LanguageFeatures {
  let prompt: { cancel(): void } | undefined;
  const hooks: LanguageHooks = {
    askName: (cell, current) => {
      prompt?.cancel();
      const asking = askNameNear((cell.editor as CodeMirrorEditor | null)?.editor, current);
      prompt = asking;
      return asking.result;
    },
    notify,
    canEdit,
  };
  const service = createLanguageService(notebook, session, hooks, LANGUAGE_TIMEOUT_MS, servers);
  const injected = new WeakSet<Cell>();
  let disposed = false;

  const inject = () => {
    if (disposed || notebook.isDisposed) return;
    for (const cell of notebook.widgets) {
      if (cell.model.type !== 'code' || injected.has(cell)) continue;
      injected.add(cell);
      void cell.ready.then(() => {
        if (disposed || cell.isDisposed) return;
        (cell.editor as CodeMirrorEditor | null)?.injectExtension(
          languageExtension(service, cell, notebook.rendermime),
        );
      });
    }
  };

  // The notebook connected to the model's cells before this did, so a new
  // cell's widget is there when `inject` runs. A model set after this is
  // attached is not watched: its first active cell is the signal.
  const onCells = () => inject();
  notebook.model?.cells.changed.connect(onCells);
  notebook.activeCellChanged.connect(inject);
  inject();

  return {
    service,
    get isDisposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      prompt?.cancel();
      service.dispose();
      notebook.activeCellChanged.disconnect(inject);
      if (!notebook.isDisposed) notebook.model?.cells.changed.disconnect(onCells);
    },
  };
}
