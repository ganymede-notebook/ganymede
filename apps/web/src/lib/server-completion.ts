/**
 * Completion from the notebook's language servers (#1486), beside the
 * kernel's and the notebook's own words in JupyterLab's completer: a
 * provider, and the completer model that does what JupyterLab's doesn't
 * with a server's items. The protocol is `lsp/features.ts`, which loads on
 * demand behind `LanguageBackend.completion`.
 *
 * The model keeps JupyterLab's way for a list without a server's items.
 * For one with them it
 *
 * - narrows by an item's `filterText`, and keeps the server's order among
 *   items that match equally well;
 * - replaces what the chosen item says it replaces, and makes its edits
 *   elsewhere (an automatic import), all of them or none, saying so when
 *   the name goes in without them;
 * - gives a kernel's item without documentation the server's.
 *
 * With both a kernel and a server to ask, neither holds the other's list
 * back for long (`beside`).
 *
 * The notebook also hears when its kernel answered and when a list was
 * given names (`Host`), to ask once more after a kernel that was still
 * loading TypeScript (`attachEditing`).
 */
import {
  type Completer,
  CompleterModel,
  type CompletionHandler,
  type ICompletionContext,
  type ICompletionProvider,
} from '@jupyterlab/completer';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import { Text } from '@jupyterlab/coreutils';
import type { Notebook } from '@jupyterlab/notebook';
import { StringExt } from '@lumino/algorithm';
import type { Widget } from '@lumino/widgets';
import {
  applyEdits,
  type CellEdit,
  type CompletionEntry,
  isLocked,
  type LanguageBackend,
  type Query,
} from './language-service';

export const SERVER_PROVIDER_ID = 'CompletionProvider:language-servers';
/** How long the server has to answer once the kernel has with items. */
export const LATE_MS = 150;
/** The same for the kernel, longer: only it knows names made at run time. */
export const KERNEL_LATE_MS = 500;
/** How long choosing an item waits for a resolve under way, which may add its import. */
export const RESOLVE_WAIT_MS = 300;

/** A server's item in the completer, and what it was asked about. */
type ServerItem = CompletionHandler.ICompletionItem & {
  server?: CompletionEntry['server'] &
    Pick<Query, 'cells' | 'cell' | 'cursor'> & {
      /** The resolve under way. */
      pending?: Promise<void>;
    };
};
type Server = NonNullable<ServerItem['server']>;

/** What a notebook gives the completer: its servers, and its notice. */
type Host = {
  backend(): LanguageBackend | undefined;
  notify(message: string): void;
  /**
   * The kernel is being asked for completions: what is returned hears its own
   * reply, empty when it has no names or failed.
   */
  asked?(): (empty: boolean) => void;
  /** The completer was given names to list. */
  listed?(): void;
};
const hosts = new WeakMap<Widget, Host>();
/** By notebook: the server items of its last answer by name. */
const answered = new WeakMap<Widget, Map<string, ServerItem>>();

export function setServerBackend(notebook: Notebook, host: Host): void {
  hosts.set(notebook, host);
}

/** Tell the notebook `widget` what its kernel says to `answer`, the request just made. */
export function heardFromKernel(
  widget: Widget,
  answer: Promise<CompletionHandler.ICompletionItemsReply>,
): void {
  const heard = hosts.get(widget)?.asked?.();
  if (!heard) return;
  void answer.then(
    reply => heard(!reply.items.length),
    () => heard(true),
  );
}

/** Per request, for the kernel (0) and the servers (1): that it has waited long enough. */
const races = new WeakMap<CompletionHandler.IRequest, ReturnType<typeof deadline>[]>();

function deadline() {
  let pass!: () => void;
  const passed = new Promise<void>(resolve => (pass = resolve));
  return { passed, pass };
}

/**
 * `answer`, or `none` when the other of the two answered `request` with
 * items `LATE_MS` ago (`KERNEL_LATE_MS` for the kernel's). The completer's model can't add to a list and keep
 * its selection, so an answer that comes later is dropped.
 */
export function beside<T extends CompletionHandler.ICompletionItemsReply>(
  request: CompletionHandler.IRequest,
  side: 0 | 1,
  answer: Promise<T>,
  none: T,
): Promise<T> {
  let race = races.get(request);
  if (!race) {
    race = [deadline(), deadline()];
    races.set(request, race);
  }
  const other = race[1 - side]!;
  void answer.then(
    reply => {
      if (reply.items.length) setTimeout(other.pass, side === 1 ? KERNEL_LATE_MS : LATE_MS);
    },
    () => {
      // The completer hears of it from the race below.
    },
  );
  return Promise.race([answer, race[side]!.passed.then(() => none)]);
}

const codeCells = (notebook: Notebook) => notebook.widgets.filter(w => w.model.type === 'code');

/** The question for `cursor` of the active code cell, which reads `text`. */
export function queryAt(notebook: Notebook, text: string, cursor: number): Query | null {
  const cells = codeCells(notebook);
  const cell = cells.indexOf(notebook.activeCell!);
  if (cell < 0) return null;
  return {
    cells: cells.map((c, i) => ({
      id: c.model.id,
      source: i === cell ? text : c.model.sharedModel.getSource(),
    })),
    cell,
    cursor,
  };
}

export class ServerCompleterProvider implements ICompletionProvider<ServerItem> {
  readonly identifier = SERVER_PROVIDER_ID;
  readonly renderer = null;

  async isApplicable({ widget }: ICompletionContext): Promise<boolean> {
    const applies = !!hosts.get(widget)?.backend()?.offers?.('completion');
    // An earlier list's documentation isn't this one's.
    if (!applies) answered.delete(widget);
    return applies;
  }

  async fetch(
    request: CompletionHandler.IRequest,
    context: ICompletionContext,
  ): Promise<CompletionHandler.ICompletionItemsReply<ServerItem>> {
    const none = { start: request.offset, end: request.offset, items: [] };
    answered.delete(context.widget);
    const reply = await beside(request, 1, this.ask(request, context), none);
    const names = reply.items.map(item => [item.insertText!.trim(), item] as const);
    answered.set(context.widget, new Map(names));
    return reply;
  }

  private async ask(
    request: CompletionHandler.IRequest,
    { widget, editor }: ICompletionContext,
  ): Promise<CompletionHandler.ICompletionItemsReply<ServerItem>> {
    const notebook = widget as Notebook;
    const none = { start: request.offset, end: request.offset, items: [] };
    const backend = hosts.get(widget)?.backend();
    if (!backend?.completion || !editor || notebook.activeCell?.editor !== editor) return none;
    const cursor = Text.charIndexToJsIndex(request.offset, request.text);
    const query = queryAt(notebook, request.text, cursor);
    const found = query && (await backend.completion(query));
    if (!found) return none;
    // The lists compare by `insertText`, so a cut `sqrt()` goes by its name:
    // one row with the kernel's `sqrt`, which is what is then inserted.
    const items = found.items.map(({ name, ...item }): ServerItem => ({
      ...item,
      insertText: name ?? item.insertText,
      server: { ...item.server, ...query },
    }));
    return {
      start: Text.jsIndexToCharIndex(found.start, request.text),
      end: request.offset,
      items,
    };
  }

  async resolve(item: ServerItem): Promise<ServerItem> {
    const { server } = item;
    const resolving = server?.resolve?.();
    if (server && resolving) {
      const over = () => {
        server.pending = undefined;
      };
      server.pending = resolving.then(over, over);
    }
    const resolved = await resolving;
    return resolved?.documentation ? { ...item, documentation: resolved.documentation } : item;
  }
}

const escaped = (text: string) => {
  const node = document.createElement('span');
  node.textContent = text;
  return node.innerHTML;
};

const mark = (text: string) => `<mark>${text}</mark>`;

/** What typing narrows an item by. */
const filterText = (item: ServerItem) => item.server?.filterText ?? item.label.split('(')[0]!;

/**
 * The patch that inserts a server's item, for the completer to make; none
 * when it is made here (edits elsewhere, the lot as one change per cell)
 * or can't be. `waited` says the completer is no longer there to make it,
 * and `keep` that the cursor has moved on.
 */
function insert(
  notebook: Notebook,
  server: Server,
  { waited = false, keep = false } = {},
): Completer.IPatch | undefined {
  const notify = (message: string) => hosts.get(notebook)?.notify(message);
  const cells = codeCells(notebook);
  const at = cells.findIndex(c => c.model.id === server.cells[server.cell]!.id);
  const before = server.cells[server.cell]!.source;
  const now = cells[at]?.model.sharedModel.getSource() ?? '';
  // What was typed since it was asked, at the cursor.
  const typed = now.length - before.length;
  const patch = { start: server.from, end: server.to + typed, value: server.text };
  const edits = server.edits();
  const { caret } = server;
  // The cursor inside a call: signature help is asked, as after a typed `(`.
  const userEvent =
    caret !== undefined && server.text[caret - 1] === '('
      ? 'input.complete.call'
      : 'input.complete';
  const own =
    typed >= 0 &&
    now.slice(0, server.cursor) === before.slice(0, server.cursor) &&
    now.slice(server.cursor + typed) === before.slice(server.cursor);
  if (!own) {
    notify(`Nothing was inserted: the cell changed while the list was open.`);
    return undefined;
  }
  if (edits && !edits.length && !waited) {
    // The completer leaves the cursor after the text: elsewhere it is made here.
    if (caret === undefined) return patch;
    const change = { cell: at, from: patch.start, to: patch.end, text: patch.value };
    const to = patch.start + caret;
    applyEdits(cells, [change], { userEvent, cursor: { cell: at, from: to, to } });
    return undefined;
  }
  const main: CellEdit = { cell: at, from: patch.start, to: patch.end, text: patch.value };
  const unchanged =
    cells.length === server.cells.length &&
    cells.every(
      (c, i) =>
        c.model.id === server.cells[i]!.id &&
        (i === server.cell || c.model.sharedModel.getSource() === server.cells[i]!.source),
    );
  const locked = !!edits?.some(e => isLocked(cells[e.cell]));
  let others: CellEdit[] = [];
  if (edits?.length === 0) {
    // Nothing elsewhere to make.
  } else if (edits && unchanged && !locked) {
    others = edits.map(e =>
      e.cell === server.cell && e.from >= server.to
        ? { ...e, from: e.from + typed, to: e.to + typed }
        : e,
    );
  } else {
    notify(
      `Inserted ${server.text} without its import: ` +
        (!edits
          ? 'the edit it needs can’t be made.'
          : unchanged
            ? 'it goes in a locked cell.'
            : 'the notebook changed while the list was open.'),
    );
    if (!waited && caret === undefined) return patch;
  }
  const cursor = others
    .filter(e => e.cell === at && e.to <= server.from)
    .reduce(
      (to, e) => to + e.text.length - (e.to - e.from),
      server.from + (caret ?? server.text.length),
    );
  applyEdits(
    cells,
    [...others, main].sort((a, b) => a.cell - b.cell || a.from - b.from || a.to - b.to),
    {
      userEvent,
      ...(keep ? {} : { cursor: { cell: at, from: cursor, to: cursor } }),
    },
  );
  return undefined;
}

/** `insert` once the resolve under way is over, or has taken too long. */
async function insertResolved(notebook: Notebook, server: Server): Promise<void> {
  const head = () =>
    (notebook.activeCell?.editor as CodeMirrorEditor | null | undefined)?.editor.state.selection
      .main.head;
  const cell = notebook.activeCell;
  const at = head();
  await Promise.race([server.pending, new Promise(r => setTimeout(r, RESOLVE_WAIT_MS))]);
  if (notebook.isDisposed) return;
  insert(notebook, server, { waited: true, keep: notebook.activeCell !== cell || head() !== at });
}

export class ServerCompleterModel extends CompleterModel {
  private items: ServerItem[] = [];
  /**
   * The query as typing last set it. The completer also sets one itself,
   * the prefix the inserted texts share, which needn't be part of any name.
   */
  private typed = '';
  /** The listed copies of `items`, while a query narrows them. */
  private originals = new WeakMap<ServerItem, ServerItem>();
  private resolving = false;
  private resolves = 0;

  constructor(private readonly context: ICompletionContext) {
    super();
    this.queryChanged.connect((_, { newValue, origin }) => {
      if (origin !== 'setter') this.typed = newValue;
    });
  }

  setCompletionItems(items: CompletionHandler.ICompletionItems): void {
    this.items = [...items];
    super.setCompletionItems(items);
    if (items.length) hosts.get(this.context.widget)?.listed?.();
  }

  completionItems(): CompletionHandler.ICompletionItems {
    const { query } = this;
    // An item without a server's part keeps JupyterLab's order and match.
    if (!query || !this.original || !this.items.some(item => item.server)) {
      return super.completionItems();
    }
    if (!this.processedItemsCache) {
      this.originals = new WeakMap();
      const found = this.items.flatMap((item, index) => {
        const by = filterText(item);
        const typed = this.typed ? StringExt.matchSumOfSquares(escaped(by), this.typed) : null;
        if (this.typed && !typed) return [];
        const match = StringExt.matchSumOfSquares(escaped(by), query) ?? typed;
        const label =
          match && item.label.startsWith(by)
            ? StringExt.highlight(escaped(item.label), match.indices, mark).join('')
            : escaped(item.label);
        const copy = { ...item, label, insertText: item.insertText ?? item.label };
        this.originals.set(copy, item);
        return [{ copy, score: match?.score ?? Number.MAX_SAFE_INTEGER, index }];
      });
      // As JupyterLab orders them, by match and then by name; then the
      // places a server's items took among equal matches go to them in the
      // order it gave.
      found.sort((a, b) => a.score - b.score || a.copy.insertText.localeCompare(b.copy.insertText));
      const served = found
        .filter(f => f.copy.server)
        .sort((a, b) => a.score - b.score || a.index - b.index);
      let next = 0;
      this.processedItemsCache = found.map(f => (f.copy.server ? served[next++]! : f).copy);
    }
    return this.processedItemsCache;
  }

  resolveItem(
    of: number | CompletionHandler.ICompletionItem,
  ): Promise<CompletionHandler.ICompletionItem | null> | undefined {
    const listed = typeof of === 'number' ? this.completionItems()[of] : of;
    if (!listed) return undefined;
    const item = this.originals.get(listed) ?? listed;
    // Resolving writes the provider's own item over the listed one, losing
    // how its name was fitted to the list's start.
    const names = this.items.map(i => [i, i.label, i.insertText] as const);
    const restore = () => {
      for (const [i, label, insertText] of names) Object.assign(i, { label, insertText });
    };
    const current = ++this.resolves;
    let resolved;
    this.resolving = true;
    try {
      resolved = super.resolveItem(item);
    } finally {
      this.resolving = false;
    }
    return resolved?.then(async found => {
      restore();
      if (!found || found.documentation || (item as ServerItem).server) return found;
      const same = answered.get(this.context.widget)?.get((item.insertText ?? item.label).trim());
      const late = await same?.server?.resolve?.();
      const documentation = late?.documentation || same?.documentation;
      if (current !== this.resolves) return null;
      if (!documentation) return found;
      item.documentation = documentation;
      return { ...found, documentation };
    });
  }

  createPatch(value: string) {
    // A shared prefix that isn't part of the names would leave none listed.
    if (this.subsetMatch && this.items.some(item => item.server)) {
      const fits = this.completionItems().every(item =>
        StringExt.matchSumOfSquares(escaped(filterText(this.originals.get(item) ?? item)), value),
      );
      if (!fits) return undefined;
    }
    // Resolving and a common prefix ask for a patch too; neither chooses.
    if (!this.resolving && !this.subsetMatch) {
      const chosen: ServerItem | undefined = this.completionItems().find(
        item => (item.insertText || item.label) === value,
      );
      const server = chosen?.server;
      if (server) {
        const notebook = this.context.widget as Notebook;
        if (server.pending && server.edits()?.length === 0) {
          insertResolved(notebook, server).catch((e: unknown) =>
            console.warn(`Couldn’t insert ${server.text}:`, e),
          );
          return undefined;
        }
        return insert(notebook, server);
      }
    }
    return super.createPatch(value);
  }
}
