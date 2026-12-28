/**
 * Hover, signature help, go to definition and rename from the language
 * servers (#1476): the `LanguageBackend` `language-service.ts` asks in
 * notebooks whose kernel doesn't serve them. The requests go over the
 * connections `cell-problems.ts` holds, about its one document, and every
 * answer is read against the snapshot the question was made from.
 *
 * Each ready server that says it can is asked at once, and the first by
 * name with an answer is used. A server that couldn't say what it can do
 * is asked too, and its errors are no answer.
 */
import type {
  CellEdit,
  Definition,
  Hover,
  LanguageBackend,
  Prepared,
  Query,
  RenameAnswer,
  SignatureHelp,
  Span,
} from '../language-service';
import { LANGUAGE_TIMEOUT_MS, wordAt } from '../language-service';
import type { LanguageServerConnection, Reply } from './connection';
import type { DocumentCell, NotebookDocument, Position } from './notebook-document';
import { sameUri } from './workspace';

/** JSON-RPC: the server has no such method. */
const METHOD_NOT_FOUND = -32601;

const PROVIDERS = {
  hover: 'hoverProvider',
  signature: 'signatureHelpProvider',
  definition: 'definitionProvider',
  rename: 'renameProvider',
} as const;

/** The document as the servers now have it, and where it is. */
export interface Shown {
  uri: string;
  document: NotebookDocument;
}

export interface Servers {
  /** In name order. */
  connections(): LanguageServerConnection<NotebookDocument>[];
  /** Have the servers read `cells` now; null when there is nothing to read them. */
  show(cells: Query['cells']): Shown | null;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const position = (v: unknown): Position | undefined =>
  isObject(v) && Number.isInteger(v.line) && Number.isInteger(v.character)
    ? { line: v.line as number, character: v.character as number }
    : undefined;

/** The offsets in the document of a protocol range. */
function offsets(document: NotebookDocument, raw: unknown): [number, number] | undefined {
  if (!isObject(raw)) return undefined;
  const start = position(raw.start);
  const end = position(raw.end);
  if (!start || !end) return undefined;
  const from = document.offsetAt(start);
  const to = document.offsetAt(end);
  return to < from ? undefined : [from, to];
}

/** The cell the whole of `from`..`to` is in, with the range in its terms. */
function within(
  document: NotebookDocument,
  [from, to]: [number, number],
): { cell: DocumentCell; from: number; to: number } | undefined {
  const at = document.locate(from);
  if (!at) return undefined;
  const { cell } = at;
  if (from < cell.from || to > cell.from + cell.source.length) return undefined;
  return { cell, from: from - cell.from, to: to - cell.from };
}

const indexOf = (document: NotebookDocument, cell: DocumentCell) => document.cells.indexOf(cell);

/** The last part of a URI, as a file's name. */
function fileName(uri: string): string {
  const last = uri.split(/[?#]/)[0]!.replace(/\/+$/, '').split('/').pop() || uri;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** A file's name with its folder's: `__init__.pyi` alone says little. */
function fileAndFolder(uri: string): string {
  const path = uri.split(/[?#]/)[0]!.replace(/^[a-z][a-z0-9+.-]*:(\/\/[^/]*)?/i, '');
  const parts = path.split('/').filter(Boolean).slice(-2);
  return parts.length ? parts.map(fileName).join('/') : uri;
}

/** The refusal of a rename that would miss or change IPython syntax: the line it is on. */
function ipython(source: string, offset: number): RenameAnswer {
  const start = source.slice(0, offset).lastIndexOf('\n') + 1;
  const line = source.slice(start).split('\n', 1)[0]!.trim();
  return refusal(`it would change IPython syntax, which the language server doesn’t read: ${line}`);
}

/** A block of code in Markdown, in a fence its own backticks can't close. */
function fenced(language: string, value: string): string {
  const longest = Math.max(2, ...(value.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${value}\n${fence}`;
}

/** `Hover.contents` in any of its forms; null when it says nothing. */
export function hoverContents(contents: unknown): { markdown: boolean; text: string } | null {
  if (isObject(contents) && typeof contents.kind === 'string') {
    const { kind, value } = contents;
    if (typeof value !== 'string' || !value.trim()) return null;
    return { markdown: kind === 'markdown', text: value };
  }
  const parts = (Array.isArray(contents) ? contents : [contents]).flatMap(part => {
    if (typeof part === 'string') return part.trim() ? [part] : [];
    if (!isObject(part) || typeof part.value !== 'string' || !part.value.trim()) return [];
    return [fenced(typeof part.language === 'string' ? part.language : '', part.value)];
  });
  return parts.length ? { markdown: true, text: parts.join('\n\n') } : null;
}

const documentation = (v: unknown): string =>
  typeof v === 'string' ? v : isObject(v) && typeof v.value === 'string' ? v.value : '';

/** A server's signature help as the app's; null when it has no signature. */
export function toSignatureHelp(raw: unknown): SignatureHelp | null {
  if (!isObject(raw) || !Array.isArray(raw.signatures)) return null;
  const chosen = raw.activeSignature;
  const signature: unknown =
    raw.signatures[typeof chosen === 'number' ? chosen : 0] ?? raw.signatures[0];
  if (!isObject(signature) || typeof signature.label !== 'string' || !signature.label) return null;
  const label = signature.label;
  const parameters = (Array.isArray(signature.parameters) ? signature.parameters : []).map(
    (p: unknown): SignatureHelp['parameters'][number] => {
      const entry = isObject(p) ? p : {};
      const docs = documentation(entry.documentation);
      const at = entry.label;
      if (Array.isArray(at)) {
        const [from, to] = at as unknown[];
        const fits =
          Number.isInteger(from) &&
          Number.isInteger(to) &&
          (from as number) >= 0 &&
          (to as number) > (from as number) &&
          (to as number) <= label.length;
        return fits
          ? {
              label: label.slice(from as number, to as number),
              documentation: docs,
              span: [from as number, to as number],
            }
          : { label: '', documentation: docs };
      }
      return { label: typeof at === 'string' ? at : '', documentation: docs };
    },
  );
  // The signature's own, where it has one, else the answer's; left out it
  // is the first. Null, or one past the parameters, marks none.
  const active =
    signature.activeParameter !== undefined ? signature.activeParameter : raw.activeParameter;
  return {
    label,
    documentation: documentation(signature.documentation),
    parameters,
    activeParameter:
      active === undefined ? 0 : typeof active === 'number' && active >= 0 ? active : -1,
  };
}

/** `Location`, `Location[]` or `LocationLink[]`, as places; null when there are none. */
export function toDefinition(shown: Shown, raw: unknown): Definition | null {
  const spots: Span[] = [];
  let outside: string | undefined;
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    if (!isObject(entry)) continue;
    const link = typeof entry.targetUri === 'string';
    const uri = link ? entry.targetUri : entry.uri;
    const range = link ? (entry.targetSelectionRange ?? entry.targetRange) : entry.range;
    if (typeof uri !== 'string') continue;
    if (!sameUri(uri, shown.uri)) {
      outside ??= fileAndFolder(uri);
      continue;
    }
    const found = offsets(shown.document, range);
    const at = found && shown.document.locate(found[0]);
    if (!found || !at) continue;
    let from = at.offset;
    let to = Math.min(at.cell.source.length, from + found[1] - found[0]);
    // Text written over for the server isn't what it says it is: the line.
    if (at.cell.masked?.masks(from, to)) {
      from = to = at.cell.source.slice(0, from).lastIndexOf('\n') + 1;
    }
    spots.push({ cell: indexOf(shown.document, at.cell), from, to });
  }
  if (!spots.length && outside === undefined) return null;
  return { spots, ...(outside === undefined ? {} : { outside }) };
}

const refusal = (message: string): RenameAnswer => ({ kind: 'error', message });

const OPERATIONS: Record<string, string> = { create: 'create', rename: 'move', delete: 'delete' };

/**
 * A `WorkspaceEdit` as edits of cells, all of them or none: a change to
 * another file, a file operation, an edit past a cell's end or on text
 * the server didn't read as it is refuses the lot. Null when it holds
 * nothing, or can't be read.
 */
export function toRenameEdits(shown: Shown, raw: unknown): RenameAnswer {
  if (!isObject(raw)) return null;
  const { document } = shown;
  const files: [string, unknown][] = [];
  if (Array.isArray(raw.documentChanges)) {
    for (const change of raw.documentChanges as unknown[]) {
      if (!isObject(change)) return null;
      if (typeof change.kind === 'string') {
        const uri = change.uri ?? change.oldUri;
        const what = OPERATIONS[change.kind] ?? 'change';
        const name = typeof uri === 'string' ? fileName(uri) : 'a file';
        return refusal(`it would ${what} the file ${name}.`);
      }
      const uri = isObject(change.textDocument) ? change.textDocument.uri : undefined;
      if (typeof uri !== 'string') return null;
      files.push([uri, change.edits]);
    }
  } else if (isObject(raw.changes)) {
    files.push(...Object.entries(raw.changes));
  }
  const edits: CellEdit[] = [];
  for (const [uri, list] of files) {
    if (!Array.isArray(list)) return null;
    if (!list.length) continue;
    if (!sameUri(uri, shown.uri)) {
      return refusal(`it would also change ${fileName(uri)}, which is outside this notebook.`);
    }
    for (const entry of list as unknown[]) {
      if (!isObject(entry) || typeof entry.newText !== 'string') return null;
      const found = offsets(document, entry.range);
      if (!found) return null;
      const at = within(document, found);
      if (!at) return refusal('one of its changes crosses the end of a cell.');
      if (at.cell.masked?.masks(at.from, at.to)) {
        return ipython(at.cell.source, at.from);
      }
      edits.push({
        cell: indexOf(document, at.cell),
        from: at.from,
        to: at.to,
        text: entry.newText,
      });
    }
  }
  if (!edits.length) return null;
  edits.sort((a, b) => a.cell - b.cell || a.from - b.from || a.to - b.to);
  for (let i = 1; i < edits.length; i++) {
    const [a, b] = [edits[i - 1]!, edits[i]!];
    if (a.cell === b.cell && b.from < a.to) return null;
  }
  return { kind: 'edits', edits };
}

/** What asking the servers came to. */
interface Outcome<T> {
  value?: T;
  /** The first error by name order, other than "no such method". */
  error?: string;
  /** How many answered with a result that held nothing. */
  empty: number;
  /** How many didn't answer at all. */
  silent: number;
}

export function createServerBackend(
  servers: Servers,
  timeout = LANGUAGE_TIMEOUT_MS,
): LanguageBackend {
  /** The signature and hover requests out, which the next one overtakes. */
  const latest: { signature?: AbortController; hover?: AbortController } = {};

  const able = (feature: keyof typeof PROVIDERS) =>
    servers.connections().filter(c => c.ready && c.provides(PROVIDERS[feature]) !== false);

  /** The place of `query`'s cursor, after the servers have its text. */
  const place = (query: Query) => {
    const shown = servers.show(query.cells);
    const id = query.cells[query.cell]?.id;
    const offset = id === undefined ? undefined : shown?.document.offsetOf(id, query.cursor);
    if (!shown || offset === undefined) return null;
    return {
      shown,
      cell: shown.document.cells.find(c => c.id === id)!,
      params: () => ({
        textDocument: { uri: shown.uri },
        position: shown.document.positionAt(offset),
      }),
    };
  };

  /**
   * Ask each of `asked` at once, and take the first by name whose answer
   * `read` makes something of. The rest are then told to stop.
   */
  const first = async <T>(
    asked: LanguageServerConnection<NotebookDocument>[],
    method: string,
    params: () => object,
    read: (result: unknown) => T | null,
    signal?: AbortSignal,
  ): Promise<Outcome<T>> => {
    const rest = new AbortController();
    const stop = () => rest.abort();
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const replies: Promise<Reply>[] = asked.map(c =>
      c.request(method, params(), timeout, rest.signal),
    );
    const outcome: Outcome<T> = { empty: 0, silent: 0 };
    try {
      for (const pending of replies) {
        const reply = await pending;
        if (!reply) outcome.silent++;
        else if (reply.kind === 'error') {
          if (reply.code !== METHOD_NOT_FOUND) outcome.error ??= reply.message;
        } else {
          const value = read(reply.result);
          if (value !== null) {
            outcome.value = value;
            break;
          }
          outcome.empty++;
        }
      }
      return outcome;
    } finally {
      stop();
      signal?.removeEventListener('abort', stop);
    }
  };

  const overtaking = (kind: 'signature' | 'hover') => {
    latest[kind]?.abort();
    return (latest[kind] = new AbortController()).signal;
  };

  return {
    get available() {
      return servers.connections().some(c => c.ready);
    },

    offers: feature => able(feature).length > 0,

    async hover(query) {
      const signal = overtaking('hover');
      const asked = able('hover');
      if (!asked.length) return null;
      const at = place(query);
      // Text the server didn't read as it is has nothing to say.
      if (!at || at.cell.masked?.masks(query.cursor, query.cursor)) return null;
      const read = (result: unknown): Hover | null => {
        if (!isObject(result)) return null;
        const content = hoverContents(result.contents);
        if (!content) return null;
        const found = offsets(at.shown.document, result.range);
        const range = found && within(at.shown.document, found);
        const here = range && range.cell === at.cell;
        return {
          ...content,
          from: here ? range.from : query.cursor,
          to: here ? range.to : query.cursor,
        };
      };
      return (await first(asked, 'textDocument/hover', at.params, read, signal)).value ?? null;
    },

    async signature(query) {
      const signal = overtaking('signature');
      const asked = able('signature');
      if (!asked.length) return null;
      const at = place(query);
      if (!at) return null;
      const method = 'textDocument/signatureHelp';
      return (await first(asked, method, at.params, toSignatureHelp, signal)).value ?? null;
    },

    async definition(query, signal) {
      const asked = able('definition');
      if (!asked.length) return null;
      const at = place(query);
      if (!at) return null;
      const read = (result: unknown) => toDefinition(at.shown, result);
      const method = 'textDocument/definition';
      return (await first(asked, method, at.params, read, signal)).value ?? null;
    },

    async prepareRename(query): Promise<Prepared> {
      const renaming = able('rename');
      if (!renaming.length) return { error: 'no language server here can rename.' };
      const asked = renaming.filter(
        c =>
          c.provides(PROVIDERS.rename) === null || c.capability(PROVIDERS.rename).prepareProvider,
      );
      if (!asked.length) return null;
      const at = place(query);
      if (!at) return null;
      const { document } = at.shown;
      const masked = {
        error: 'it is IPython syntax, which the language server doesn’t read.',
      };
      const read = (result: unknown): Prepared => {
        if (!isObject(result)) return null;
        // The server leaves it to us: the word at the cursor.
        if (result.defaultBehavior === true) {
          if (at.cell.masked?.masks(query.cursor, query.cursor)) return masked;
          const name = wordAt(at.cell.source, query.cursor);
          return name ? { name } : null;
        }
        const found = offsets(document, result.range ?? result);
        const range = found && within(document, found);
        if (!range) return null;
        if (range.cell.masked?.masks(range.from, range.to)) return masked;
        const name =
          typeof result.placeholder === 'string'
            ? result.placeholder
            : range.cell.source.slice(range.from, range.to);
        return { name };
      };
      const outcome = await first(asked, 'textDocument/prepareRename', at.params, read);
      if (outcome.value) return outcome.value;
      // A server that can rename without being asked first may still do it.
      const others = renaming.some(
        c => !asked.includes(c) || c.provides(PROVIDERS.rename) === null,
      );
      if (others) return null;
      if (outcome.error !== undefined) return { error: outcome.error };
      if (outcome.empty) return { error: 'there is nothing here that can be renamed.' };
      return 'unanswered';
    },

    async rename(query) {
      const asked = able('rename');
      if (!asked.length) return refusal('no language server here can rename.');
      const at = place(query);
      if (!at) return 'unanswered';
      const params = () => ({ ...at.params(), newName: query.newName });
      const read = (result: unknown) => toRenameEdits(at.shown, result);
      const outcome = await first(asked, 'textDocument/rename', params, read);
      if (outcome.value) {
        // The server never saw the uses in IPython syntax, so it can't
        // have changed them.
        const old = wordAt(query.cells[query.cell]!.source, query.cursor);
        if (outcome.value.kind === 'edits' && old) {
          for (const cell of at.shown.document.cells) {
            const used = cell.masked?.uses(old);
            if (used !== undefined) return ipython(cell.source, used);
          }
        }
        return outcome.value;
      }
      if (outcome.error !== undefined) return refusal(outcome.error);
      if (outcome.empty) return refusal('there is nothing here that can be renamed.');
      return 'unanswered';
    },
  };
}
