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
 *   elsewhere (an automatic import), all of them or nothing;
 * - gives a kernel's item without documentation the server's.
 */
import {
  CompleterModel,
  type CompletionHandler,
  type ICompletionContext,
  type ICompletionProvider,
} from '@jupyterlab/completer';
import { Text } from '@jupyterlab/coreutils';
import type { Notebook } from '@jupyterlab/notebook';
import { StringExt } from '@lumino/algorithm';
import type { Widget } from '@lumino/widgets';
import {
  applyEdits,
  type CellEdit,
  type CompletionEntry,
  type LanguageBackend,
  type Query,
} from './language-service';

export const SERVER_PROVIDER_ID = 'CompletionProvider:language-servers';

/** A server's item in the completer, and the cells it was asked about. */
type ServerItem = CompletionHandler.ICompletionItem & {
  server?: CompletionEntry['server'] & Pick<Query, 'cells' | 'cell'>;
};

/** By notebook: its servers, and the server items of its last answer by name. */
const backends = new WeakMap<Widget, () => LanguageBackend | undefined>();
const answered = new WeakMap<Widget, Map<string, ServerItem>>();

export function setServerBackend(
  notebook: Notebook,
  backend: () => LanguageBackend | undefined,
): void {
  backends.set(notebook, backend);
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
    return !!backends.get(widget)?.()?.offers?.('completion');
  }

  async fetch(
    request: CompletionHandler.IRequest,
    { widget, editor }: ICompletionContext,
  ): Promise<CompletionHandler.ICompletionItemsReply<ServerItem>> {
    const notebook = widget as Notebook;
    const none = { start: request.offset, end: request.offset, items: [] };
    answered.delete(widget);
    const backend = backends.get(widget)?.();
    if (!backend?.completion || !editor || notebook.activeCell?.editor !== editor) return none;
    const cursor = Text.charIndexToJsIndex(request.offset, request.text);
    const query = queryAt(notebook, request.text, cursor);
    const found = query && (await backend.completion(query));
    if (!found) return none;
    const items = found.items.map((item): ServerItem => ({
      ...item,
      server: { ...item.server, cells: query.cells, cell: query.cell },
    }));
    answered.set(widget, new Map(items.map(item => [item.insertText!.trim(), item])));
    return {
      start: Text.jsIndexToCharIndex(found.start, request.text),
      end: request.offset,
      items,
    };
  }

  async resolve(item: ServerItem): Promise<ServerItem> {
    const resolved = await item.server?.resolve?.();
    return resolved?.documentation ? { ...item, documentation: resolved.documentation } : item;
  }
}

const escaped = (text: string) => {
  const node = document.createElement('span');
  node.textContent = text;
  return node.innerHTML;
};

const mark = (text: string) => `<mark>${text}</mark>`;

export class ServerCompleterModel extends CompleterModel {
  private items: ServerItem[] = [];
  /** The listed copies of `items`, while a query narrows them. */
  private originals = new WeakMap<ServerItem, ServerItem>();
  private resolving = false;
  private resolves = 0;

  constructor(private readonly context: ICompletionContext) {
    super();
  }

  setCompletionItems(items: CompletionHandler.ICompletionItems): void {
    this.items = [...items];
    super.setCompletionItems(items);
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
        const name = item.label.split('(')[0]!;
        const by = item.server?.filterText ?? name;
        const match = StringExt.matchSumOfSquares(escaped(by), query);
        if (!match) return [];
        const label = item.label.startsWith(by)
          ? StringExt.highlight(escaped(item.label), match.indices, mark).join('')
          : escaped(item.label);
        const copy = { ...item, label, insertText: item.insertText ?? item.label };
        this.originals.set(copy, item);
        return [{ copy, score: match.score, index }];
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
    // Resolving and a common prefix ask for a patch too; neither chooses.
    if (!this.resolving && !this.subsetMatch) {
      const chosen: ServerItem | undefined = this.completionItems().find(
        item => (item.insertText || item.label) === value,
      );
      if (chosen?.server) return this.choose(chosen.server);
    }
    return super.createPatch(value);
  }

  /**
   * The patch for a server's item. One with edits elsewhere is applied
   * here, the lot as one change per cell, and leaves nothing to patch.
   */
  private choose(server: NonNullable<ServerItem['server']>) {
    const { original, current } = this;
    if (!original || !current) return undefined;
    // What was typed since it was asked, at the cursor.
    const typed = current.text.length - original.text.length;
    const patch = { start: server.from, end: server.to + typed, value: server.text };
    const edits = server.edits();
    if (edits && !edits.length) return patch;
    const notebook = this.context.widget as Notebook;
    const cells = codeCells(notebook);
    const unchanged =
      cells.length === server.cells.length &&
      cells.every(
        (c, i) =>
          c.model.id === server.cells[i]!.id &&
          (i === server.cell || c.model.sharedModel.getSource() === server.cells[i]!.source),
      );
    if (!edits || !unchanged) {
      console.warn(`Couldn’t make the edits that go with ${server.text}: nothing was inserted.`);
      return undefined;
    }
    const main: CellEdit = {
      cell: server.cell,
      from: patch.start,
      to: patch.end,
      text: patch.value,
    };
    const moved = edits.map(e =>
      e.cell === server.cell && e.from >= server.to
        ? { ...e, from: e.from + typed, to: e.to + typed }
        : e,
    );
    const cursor = moved
      .filter(e => e.cell === server.cell && e.to <= server.from)
      .reduce((at, e) => at + e.text.length - (e.to - e.from), server.from + server.text.length);
    applyEdits(
      cells,
      [...moved, main].sort((a, b) => a.cell - b.cell || a.from - b.from || a.to - b.to),
      { userEvent: 'input.complete', cursor: { cell: server.cell, from: cursor, to: cursor } },
    );
    return undefined;
  }
}
