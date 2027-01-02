/**
 * Signature help, go to definition and rename across cells (#676):
 * cdp-kernel's language service answers them over the
 * `cdp-kernel.language.v1` comm (its `docs/notebooks.md`, "Signatures,
 * definitions and renames for frontends"). A request carries `request` (an
 * id the answer echoes) and `op`; every offset in either direction is in
 * code points.
 *
 * - `signature`: `{ code, cursor }` answers `{ signature }`, null when the
 *   cursor isn't inside a call or the kernel can't tell.
 * - `definition`: `{ cells, cell, cursor }` answers `{ locations }`.
 * - `rename`: `{ cells, cell, cursor, newName }` answers `{ edits }` or
 *   `{ error }`.
 *
 * `cells` is the notebook's code cells, in order, as they read now; `cell`
 * an index into it. The comm's lifecycle is the one of type errors
 * (`kernel-comm.ts`).
 *
 * What is asked sits behind `LanguageBackend`: the kernel while its comm is
 * open, else the notebook's language servers when one is ready (#1476,
 * `lsp/features.ts`, which loads on demand). With neither, nothing is asked
 * and nothing shows. Only code cells are served.
 *
 * The first request of a kernel starts the worker that loads TypeScript, and
 * gets no signature and no declared names: `loaded` waits until the kernel
 * can give what was asked for. Completions need TypeScript alone, signatures
 * its type packages too, which come later, or not at all without a registry.
 */
import type { ISessionContext } from '@jupyterlab/apputils';
import type { Cell } from '@jupyterlab/cells';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type { Notebook } from '@jupyterlab/notebook';
import type { IDisposable } from '@lumino/disposable';
import type { DefinitionSpot } from '@ganymede-ui/agent/types';
import { codePointLength, codePointToOffset, offsetToCodePoint } from './code-points';
import { attachKernelComm } from './kernel-comm';

/** The comm target cdp-kernel answers these requests on. */
export const LANGUAGE_TARGET = 'cdp-kernel.language.v1';
/** How long a request waits for its answer before it counts as unanswered. */
export const LANGUAGE_TIMEOUT_MS = 10_000;
/** How long `loaded` waits between asking a kernel still loading TypeScript. */
export const LANGUAGE_RETRY_MS = 1000;
/** How long one `loaded` call goes on asking. */
export const LANGUAGE_LOAD_MS = 30_000;
/**
 * A call that has a signature whenever TypeScript and its type packages are
 * in: plain JavaScript, no library types.
 */
const PROBE = 'function ready(value) {}\nready(';
/**
 * A completion that only TypeScript can type: nothing has run `ready`, so the
 * runtime has no names for it.
 */
const COMPLETION_PROBE = 'const ready = { loaded: 1 };\nready.';

export type SignatureHelp = {
  label: string;
  documentation: string;
  parameters: {
    label: string;
    documentation: string;
    /** Where it is in the signature's label, when the answer says. */
    span?: [number, number];
  }[];
  /** The index in `parameters` of the argument at the cursor; may be past the end. */
  activeParameter: number;
};

/** A span of one code cell, in UTF-16 units of that cell's text. */
export type Span = { cell: number; from: number; to: number };
export type CellEdit = Span & { text: string };

/** A change to a file that isn't open, its places as the server counts them: from zero. */
export type FileEdit = {
  start: { line: number; character: number };
  end: { line: number; character: number };
  text: string;
};

export type RenameAnswer =
  /** `files`: what a text file's rename changes in other files, by URI. */
  | { kind: 'edits'; edits: CellEdit[]; files?: { uri: string; edits: FileEdit[] }[] }
  | { kind: 'error'; message: string }
  | null;

/** The code cells as they read now, one of them, and a UTF-16 cursor in it. */
export type Query = {
  cells: { id: string; source: string }[];
  cell: number;
  cursor: number;
  /**
   * The character a completion was asked by, when typing it asked and not a
   * word or a press: only the servers that list it are asked.
   */
  trigger?: string;
};

/**
 * Where a name is defined: places in cells, and the file it is in elsewhere.
 * A text file's editor is also given the places in other files, to open.
 */
export type Definition = {
  spots: Span[];
  outside?: string;
  elsewhere?: { uri: string; line: number; character: number }[];
  /** Opens the file the definition is in, where it isn't a cell and can be. */
  open?(): void;
};

/** What a server says about `from`..`to` of the cell asked about. */
export type Hover = { markdown: boolean; text: string; from: number; to: number };

/** Before a rename: the name it would change, why it can't, or nothing to say. */
export type Prepared = { name: string } | { error: string } | 'unanswered' | null;

export type Feature = 'hover' | 'signature' | 'definition' | 'rename' | 'completion';

/**
 * What choosing a server's completion item does. Offsets are UTF-16 units
 * of the query's cell as it read when it was asked.
 */
export type ServerCompletion = {
  /** What the server said `text` replaces. */
  from: number;
  to: number;
  text: string;
  /** What typing narrows the list by. */
  filterText: string;
  /** The snippet `text` is the plain text of, for an editor that fills it in. */
  snippet?: string;
  /** Where in `text` the cursor goes, when not after it: a cell's cut snippet. */
  caret?: number;
  /** The server's `detail`: what tells two items of one name apart. */
  detail?: string;
  /**
   * The edits that go with it elsewhere (an automatic import), in the
   * query's cells; null when they can't all be made.
   */
  edits(): CellEdit[] | null;
  /**
   * `completionItem/resolve`, when the server offers it: null when nothing
   * answered, with `error` when the answer was one.
   */
  resolve?(): Promise<{ documentation: string; error?: { code?: number } } | null>;
};

/** A completion item as JupyterLab's completer takes it, with the server's part. */
export type CompletionEntry = {
  label: string;
  /** The name, as it reads from `Completions.start`. */
  insertText: string;
  /**
   * The name alone, where `insertText` is a cut snippet's `name()`: what a
   * cell's lists compare it by, with the kernel's and other servers'.
   */
  name?: string;
  type?: string;
  documentation?: string;
  deprecated?: boolean;
  server: ServerCompletion;
};

/** `start` is the UTF-16 offset in the cell where the word at the cursor starts. */
export type Completions = { start: number; items: CompletionEntry[] };

/** What answers the service's questions: the kernel, or the language servers. */
export interface LanguageBackend {
  readonly available: boolean;
  /** Whether it has the feature at all; taken to when this is left out. */
  offers?(feature: Feature): boolean;
  signature(query: Query): Promise<SignatureHelp | null>;
  definition(query: Query, signal?: AbortSignal): Promise<Definition | null>;
  prepareRename?(query: Query): Promise<Prepared>;
  /** `'unanswered'` when nothing came back, null when it can't tell. */
  rename(query: Query & { newName: string }): Promise<RenameAnswer | 'unanswered'>;
  hover?(query: Query): Promise<Hover | null>;
  /** Whether a server would be asked to complete at the query's cursor. */
  completesAt?(query: Query): boolean;
  completion?(query: Query): Promise<Completions | null>;
  /** Settles once a server still on its first connection is; undefined when none is. */
  connecting?(): Promise<void> | undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** The signature the kernel answered, or null when it isn't one. */
export function toSignature(raw: unknown): SignatureHelp | null {
  if (!isObject(raw) || typeof raw.label !== 'string' || raw.label === '') return null;
  const parameters: SignatureHelp['parameters'] = [];
  if (Array.isArray(raw.parameters)) {
    for (const p of raw.parameters as unknown[]) {
      if (!isObject(p) || typeof p.label !== 'string') return null;
      parameters.push({
        label: p.label,
        documentation: typeof p.documentation === 'string' ? p.documentation : '',
      });
    }
  }
  return {
    label: raw.label,
    documentation: typeof raw.documentation === 'string' ? raw.documentation : '',
    parameters,
    activeParameter:
      typeof raw.activeParameter === 'number' && Number.isInteger(raw.activeParameter)
        ? raw.activeParameter
        : -1,
  };
}

/**
 * The signature's label in three parts, the active parameter in the
 * middle: each parameter's label is looked for in turn, after the one
 * before it, so a name that is also in the function's own name isn't
 * marked. All of it is `before` when the active parameter is past the end
 * or can't be found.
 */
export function signatureParts(sig: SignatureHelp): {
  before: string;
  active: string;
  after: string;
} {
  const whole = { before: sig.label, active: '', after: '' };
  const span = sig.parameters[sig.activeParameter]?.span;
  if (span) {
    return {
      before: sig.label.slice(0, span[0]),
      active: sig.label.slice(...span),
      after: sig.label.slice(span[1]),
    };
  }
  let at = Math.max(sig.label.indexOf('('), 0);
  for (let i = 0; i < sig.parameters.length; i++) {
    const found = sig.label.indexOf(sig.parameters[i]!.label, at);
    if (found < 0) return whole;
    if (i === sig.activeParameter) {
      const end = found + sig.parameters[i]!.label.length;
      return {
        before: sig.label.slice(0, found),
        active: sig.label.slice(found, end),
        after: sig.label.slice(end),
      };
    }
    at = found + sig.parameters[i]!.label.length;
  }
  return whole;
}

/** The text of the code cell in `cells` that `loc` names, when it is one and the offsets fit. */
function span(cells: string[], cell: unknown, start: unknown, end: unknown): Span | null {
  if (!Number.isInteger(cell) || !Number.isInteger(start) || !Number.isInteger(end)) return null;
  const code = cells[cell as number];
  if (code === undefined) return null;
  const length = codePointLength(code);
  if ((start as number) < 0 || (end as number) < (start as number) || (end as number) > length) {
    return null;
  }
  return {
    cell: cell as number,
    from: codePointToOffset(code, start as number),
    to: codePointToOffset(code, end as number),
  };
}

/**
 * The definition's locations, in UTF-16 units of their cells; null when
 * the kernel can't tell (`locations` null or not a list). A location that
 * doesn't fit its cell is left out.
 */
export function toLocations(cells: string[], raw: unknown): Span[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Span[] = [];
  for (const entry of raw as unknown[]) {
    if (!isObject(entry)) continue;
    const found = span(cells, entry.cell, entry.start, entry.end);
    if (found) out.push(found);
  }
  return out;
}

/**
 * The kernel's answer to a rename: the edits in UTF-16 units, the refusal's
 * message, or null when it can't tell or the answer can't be trusted. All
 * of the edits are used or none: one that doesn't fit its cell, or
 * overlaps another, makes the whole answer null, since a part of a rename
 * would leave the notebook half renamed.
 */
export function toRenameAnswer(cells: string[], data: Record<string, unknown>): RenameAnswer {
  if (typeof data.error === 'string') return { kind: 'error', message: data.error };
  if (!Array.isArray(data.edits)) return null;
  const edits: CellEdit[] = [];
  for (const entry of data.edits as unknown[]) {
    if (!isObject(entry) || typeof entry.text !== 'string') return null;
    const found = span(cells, entry.cell, entry.start, entry.end);
    if (!found) return null;
    edits.push({ ...found, text: entry.text });
  }
  edits.sort((a, b) => a.cell - b.cell || a.from - b.from || a.to - b.to);
  for (let i = 1; i < edits.length; i++) {
    const [a, b] = [edits[i - 1]!, edits[i]!];
    if (a.cell === b.cell && b.from < a.to) return null;
  }
  return { kind: 'edits', edits };
}

/** The word (a name, `$` and `_` included) at `offset` in `code`, '' when there is none. */
export function wordAt(code: string, offset: number): string {
  const part = /[\p{ID_Continue}$‌‍]/u;
  const chars = Array.from(code);
  let i = offsetToCodePoint(code, offset);
  let start = i;
  while (start > 0 && part.test(chars[start - 1]!)) start--;
  while (i < chars.length && part.test(chars[i]!)) i++;
  const word = chars.slice(start, i).join('');
  return /^\p{ID_Start}|^[$_]/u.test(word) ? word : '';
}

/** Whether the person may not edit the cell: `editable: false` in its metadata. */
export const isLocked = (cell: Cell | undefined): boolean =>
  cell?.model.getMetadata('editable') === false;

/**
 * Apply `edits` to the cells of `notebook`, one change per cell, so an
 * undo in a cell takes back that cell's part of the rename. `cells` are
 * the code cells the edits' indexes name. Through the cell's editor when it
 * has one (its undo history), through the model otherwise. `cursor` is put
 * at its place in the changed text.
 */
export function applyEdits(
  cells: Cell[],
  edits: CellEdit[],
  { userEvent = 'input.rename', cursor }: { userEvent?: string; cursor?: Span } = {},
): void {
  const byCell = new Map<number, CellEdit[]>();
  for (const edit of edits) byCell.set(edit.cell, [...(byCell.get(edit.cell) ?? []), edit]);
  for (const [index, list] of byCell) {
    const cell = cells[index];
    if (!cell || cell.isDisposed) continue;
    const view = (cell.editor as CodeMirrorEditor | null | undefined)?.editor;
    if (view) {
      // Positions of the text before any of the edits, as one change.
      view.dispatch({
        changes: list.map(e => ({ from: e.from, to: e.to, insert: e.text })),
        ...(cursor?.cell === index ? { selection: { anchor: cursor.from, head: cursor.to } } : {}),
        userEvent,
      });
    } else {
      const shared = cell.model.sharedModel;
      shared.transact(() => {
        for (const e of [...list].reverse()) shared.updateSource(e.from, e.to, e.text);
      });
    }
  }
}

/** What the notebook's UI gives the service: asking for a name, and saying why it can't. */
export type LanguageHooks = {
  /** The new name for the symbol at the cursor of `cell`, or null when it was cancelled. */
  askName(cell: Cell, current: string): Promise<string | null>;
  /**
   * A message for the person: a refusal, or that the answer can't be used;
   * with `info`, one that reports no failure.
   */
  notify(message: string, info?: boolean): void;
  /** Whether the notebook can be edited now; it can without this. */
  canEdit?(): boolean;
};

export interface LanguageService extends IDisposable {
  /** A kernel answers the comm now, or a language server is ready. */
  readonly available: boolean;
  /** Whether what answers now has the feature. */
  can(feature: Feature): boolean;
  /** What a language server says about `cursor` of `cell`; a kernel says nothing. */
  hover(cell: Cell, cursor: number): Promise<Hover | null>;
  /** The signature of the call the cursor of `cell` is in, null for none or no answer. */
  signature(cell: Cell, cursor: number): Promise<SignatureHelp | null>;
  /**
   * True once the kernel's language service can answer `by`, asking about
   * once a second until then; false when the kernel has none, when `wanted`
   * turns false, when disposed, or after about `LANGUAGE_LOAD_MS`. Once a
   * call has run that long, later ones for `by` ask only once, until one is
   * answered or the comm closes.
   */
  loaded(wanted: () => boolean, by: 'signature' | 'completion'): Promise<boolean>;
  /**
   * Jump to the definition of the name at the cursor of `cell` (the active
   * cell by default); false when nothing happened: no answer, or a
   * definition outside the notebook, which a language server's answer opens
   * or names in a message.
   */
  goToDefinition(cell?: Cell): Promise<boolean>;
  /**
   * Where the name at code-point `cursor` of `cell` is defined, for the
   * agent's `code_definition` (#1151): code-point positions and indexes
   * into the notebook's code cells. `'unavailable'` when there is no comm
   * and no ready server that offers definitions; `'changed'` when the code
   * cells changed while it looked; null when there is no answer or no
   * definition.
   */
  definitionAt(
    cell: Cell,
    cursor: number,
    signal?: AbortSignal,
  ): Promise<DefinitionSpot[] | null | 'unavailable' | 'changed'>;
  /**
   * Rename the name at the cursor of `cell` (the active cell by default),
   * asking for the new name unless `newName` is given; false when nothing
   * changed.
   */
  rename(newName?: string, cell?: Cell): Promise<boolean>;
}

/** Whether `cell` is one the service serves. */
const servable = (cell: Cell | null | undefined): cell is Cell =>
  !!cell && !cell.isDisposed && cell.model.type === 'code';

export function createLanguageService(
  notebook: Notebook,
  session: ISessionContext,
  hooks: LanguageHooks,
  timeout = LANGUAGE_TIMEOUT_MS,
  /** The language servers, once their client has loaded. */
  servers: () => LanguageBackend | undefined = () => undefined,
): LanguageService {
  let nextRequest = 0;
  const pending = new Map<
    number,
    {
      resolve: (data: Record<string, unknown> | null) => void;
      /** Drop the timer and the abort listener, once this request is over. */
      cancel: () => void;
    }
  >();
  let disposed = false;
  /** What a `loaded` call ran its whole time for, on this comm. */
  const gaveUp = { signature: false, completion: false };
  /** How many times the comm has been dropped. */
  let closes = 0;

  const settleAll = () => {
    for (const { resolve, cancel } of pending.values()) {
      cancel();
      resolve(null);
    }
    pending.clear();
  };

  const link = attachKernelComm(session, {
    target: LANGUAGE_TARGET,
    onMessage: data => {
      if (!isObject(data) || typeof data.request !== 'number') return;
      const wait = pending.get(data.request);
      if (!wait) return;
      pending.delete(data.request);
      wait.cancel();
      wait.resolve(data);
    },
    onClosed: () => {
      // The next comm's runtime loads TypeScript afresh.
      closes++;
      gaveUp.signature = gaveUp.completion = false;
      // A request that waits on a comm that went is never answered.
      settleAll();
    },
  });

  /**
   * The kernel's answer to `op`; null when it can't be asked, didn't
   * answer within `timeout`, or `signal` was aborted first.
   */
  const ask = (op: string, payload: Record<string, unknown>, signal?: AbortSignal) =>
    new Promise<Record<string, unknown> | null>(resolve => {
      if (signal?.aborted) {
        resolve(null);
        return;
      }
      const request = ++nextRequest;
      const onAbort = () => {
        if (pending.get(request) !== wait) return;
        pending.delete(request);
        wait.cancel();
        resolve(null);
      };
      const wait = {
        resolve,
        cancel() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      const timer = setTimeout(() => {
        if (pending.get(request) !== wait) return;
        pending.delete(request);
        wait.cancel();
        resolve(null);
      }, timeout);
      pending.set(request, wait);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (!link.send({ request, op, ...payload })) {
        pending.delete(request);
        wait.cancel();
        resolve(null);
      }
    });

  /** A query's text as the comm takes it: the sources, and code points. */
  const sent = ({ cells, cell, cursor }: Query) => ({
    cells: cells.map(c => c.source),
    cell,
    cursor: offsetToCodePoint(cells[cell]!.source, cursor),
  });

  const kernel: LanguageBackend = {
    get available() {
      return link.isOpen;
    },
    async signature(query) {
      const { cells, cell, cursor } = sent(query);
      const data = await ask('signature', { code: cells[cell]!, cursor });
      const found = data ? toSignature(data.signature) : null;
      if (found) gaveUp.signature = false;
      return found;
    },
    async definition(query, signal) {
      const payload = sent(query);
      const data = await ask('definition', payload, signal);
      const spots = data ? toLocations(payload.cells, data.locations) : null;
      return spots ? { spots } : null;
    },
    async rename(query) {
      const payload = sent(query);
      const data = await ask('rename', { ...payload, newName: query.newName });
      return data ? toRenameAnswer(payload.cells, data) : 'unanswered';
    },
  };

  /**
   * The kernel's own completion, not the comm's: whether its reply has types,
   * which cdp-kernel sends only when the language service answered.
   */
  const completes = () =>
    new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), timeout);
      const asked = async () => {
        // There is a kernel while its comm is open.
        const { content } = await session.session!.kernel!.requestComplete({
          code: COMPLETION_PROBE,
          cursor_pos: codePointLength(COMPLETION_PROBE),
        });
        if (content.status !== 'ok') return false;
        const types = content.metadata._jupyter_types_experimental;
        return Array.isArray(types) && types.length > 0;
      };
      const done = (found: boolean) => {
        clearTimeout(timer);
        resolve(found);
      };
      asked().then(done, () => done(false));
    });

  /** For each `loaded`: one question, and whether it was answered. */
  const probes = {
    async signature() {
      const data = await ask('signature', { code: PROBE, cursor: PROBE.length });
      return !!data && !!toSignature(data.signature);
    },
    completion: completes,
  };

  /** The kernel while its comm is open, else the servers when one is ready. */
  const backend = (): LanguageBackend | undefined => {
    if (link.isOpen) return kernel;
    const other = servers();
    return other?.available ? other : undefined;
  };

  /** The code cells, in order. */
  const codeCells = () => notebook.widgets.filter(w => w.model.type === 'code');
  const source = (cell: Cell) => cell.model.sharedModel.getSource();
  const viewOf = (cell: Cell) => (cell.editor as CodeMirrorEditor | null | undefined)?.editor;
  /** The notebook's code cells are still `cells`, in order, with `texts` as their text. */
  const sameSources = (cells: Cell[], texts: string[]) => {
    const current = codeCells();
    return (
      current.length === cells.length &&
      current.every((c, i) => c === cells[i] && !c.isDisposed && source(c) === texts[i])
    );
  };

  const query = (cells: Cell[], texts: string[], cell: number, cursor: number): Query => ({
    cells: cells.map((c, i) => ({ id: c.model.id, source: texts[i]! })),
    cell,
    cursor,
  });

  /** `cell` and the cells around it as they read now, for a question at `cursor`. */
  const read = (cell: Cell, cursor: number) => {
    const cells = codeCells();
    const index = cells.indexOf(cell);
    if (index < 0) return null;
    const texts = cells.map(source);
    return { cells, texts, query: query(cells, texts, index, cursor) };
  };

  /** What a definition or rename request sends, and what the answer is read against. */
  const snapshot = (cell: Cell | undefined) => {
    const target = cell ?? notebook.activeCell;
    const view = target && viewOf(target);
    const answering = backend();
    if (!answering || !servable(target) || !view) return null;
    const head = view.state.selection.main.head;
    const now = read(target, head);
    return now && { ...now, target, view, head, answering };
  };

  const service: LanguageService = {
    get available() {
      return !!backend();
    },
    get isDisposed() {
      return disposed;
    },

    can(feature) {
      const answering = backend();
      return !!answering && (answering.offers?.(feature) ?? true);
    },

    async signature(cell, cursor) {
      const answering = backend();
      if (!answering || !servable(cell)) return null;
      const now = read(cell, cursor);
      if (!now) return null;
      const found = await answering.signature(now.query);
      // The kernel's is about this cell's text alone, which the editor follows.
      if (answering !== kernel && !sameSources(now.cells, now.texts)) return null;
      return found;
    },

    async hover(cell, cursor) {
      const answering = backend();
      if (!answering?.hover || !servable(cell)) return null;
      const now = read(cell, cursor);
      if (!now) return null;
      const found = await answering.hover(now.query);
      return !disposed && sameSources(now.cells, now.texts) ? found : null;
    },

    async goToDefinition(cell) {
      const snap = snapshot(cell);
      if (!snap) return false;
      const answer = await snap.answering.definition(snap.query);
      if (!answer || disposed) return false;
      // The text moved on: the offsets are for what was sent.
      if (!sameSources(snap.cells, snap.texts)) return false;
      const found = answer.spots[0];
      if (!found) {
        if (answer.open) {
          answer.open();
          return true;
        }
        if (answer.outside !== undefined) {
          hooks.notify(`Defined in ${answer.outside}, outside this notebook.`, true);
        }
        return false;
      }
      const target = snap.cells[found.cell];
      const view = target && viewOf(target);
      if (!target || !view) return false;
      notebook.mode = 'command';
      notebook.deselectAll();
      notebook.activeCellIndex = notebook.widgets.indexOf(target);
      void notebook.scrollToCell(target, 'center');
      notebook.mode = 'edit';
      view.dispatch({
        selection: { anchor: found.from, head: found.to },
        scrollIntoView: true,
        userEvent: 'select.definition',
      });
      view.focus();
      return true;
    },

    async loaded(wanted, by) {
      const since = Date.now();
      const closesBefore = closes;
      const once = gaveUp[by];
      while (!disposed && wanted()) {
        const late = () => Date.now() - since >= LANGUAGE_LOAD_MS;
        if (link.isOpen) {
          if (await probes[by]()) {
            gaveUp[by] = false;
            return !disposed && wanted();
          }
          // A comm that went says nothing about the one after it.
          const same = closes === closesBefore;
          if (same && late()) gaveUp[by] = true;
          if (late() || (once && same)) return false;
        } else if (!link.isOpening || late()) {
          return false;
        }
        await new Promise(resolve => setTimeout(resolve, LANGUAGE_RETRY_MS));
      }
      return false;
    },

    async definitionAt(cell, cursor, signal) {
      const answering = backend();
      if (!answering || !service.can('definition')) return 'unavailable';
      if (!servable(cell)) return null;
      const code = source(cell);
      if (!Number.isInteger(cursor) || cursor < 0 || cursor > codePointLength(code)) return null;
      const now = read(cell, codePointToOffset(code, cursor));
      if (!now) return null;
      const answer = await answering.definition(now.query, signal);
      if (disposed) return null;
      // The text moved on: the offsets are for what was sent.
      if (!sameSources(now.cells, now.texts)) return 'changed';
      if (!answer) return null;
      return answer.spots.map(spot => ({
        cell: spot.cell,
        start: offsetToCodePoint(now.texts[spot.cell]!, spot.from),
        end: offsetToCodePoint(now.texts[spot.cell]!, spot.to),
      }));
    },

    async rename(newName, cell) {
      const snap = snapshot(cell);
      if (!snap) return false;
      let current = wordAt(snap.texts[snap.query.cell]!, snap.head);
      const unanswered = 'Nothing was renamed: the language service didn’t answer.';
      const changed = 'The notebook changed while renaming, so nothing was renamed.';
      // A server says first what it would rename, or why it can't.
      if (snap.answering.prepareRename) {
        const prepared = await snap.answering.prepareRename(snap.query);
        if (disposed) return false;
        if (prepared === 'unanswered') {
          hooks.notify(unanswered);
          return false;
        }
        if (prepared && 'error' in prepared) {
          hooks.notify(`Can’t rename: ${prepared.error}`);
          return false;
        }
        if (!sameSources(snap.cells, snap.texts)) {
          hooks.notify(changed);
          return false;
        }
        if (prepared) current = prepared.name;
      }
      let name = newName;
      if (name === undefined) {
        const asked = await hooks.askName(snap.target, current);
        if (asked === null) return false;
        name = asked;
      }
      name = name.trim();
      if (!name || name === current) return false;
      if (disposed) return false;
      // Where the cursor was when it was asked for, wherever it is now; but
      // only in the text that was there then.
      if (!sameSources(snap.cells, snap.texts)) {
        hooks.notify(changed);
        return false;
      }
      const answering = backend();
      if (!answering) {
        hooks.notify(unanswered);
        return false;
      }
      const answer = await answering.rename({ ...snap.query, newName: name });
      if (disposed) return false;
      if (answer === 'unanswered') {
        hooks.notify(unanswered);
        return false;
      }
      if (!answer) {
        hooks.notify('Rename isn’t available yet: the language service can’t tell.');
        return false;
      }
      if (answer.kind === 'error') {
        hooks.notify(`Can’t rename: ${answer.message}`);
        return false;
      }
      if (!sameSources(snap.cells, snap.texts)) {
        hooks.notify(changed);
        return false;
      }
      if (!answer.edits.length) return false;
      // It was when asked, but the name and the answer took a while.
      if (hooks.canEdit?.() === false) {
        hooks.notify('Nothing was renamed: the notebook can’t be edited now.');
        return false;
      }
      if (answer.edits.some(e => isLocked(snap.cells[e.cell]))) {
        hooks.notify('Can’t rename: the name is in a locked cell.');
        return false;
      }
      applyEdits(snap.cells, answer.edits);
      return true;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      link.dispose();
      // Defensive: disposing the link normally drops the comm, which calls
      // `onClosed` and settles these already. Settling here too keeps a
      // request's timer and promise from outliving the service if the
      // link does not.
      settleAll();
    },
  };
  return service;
}
