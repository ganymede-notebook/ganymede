/**
 * Completion (#1486), hover, signature help, go to definition and rename
 * (#1476), and a text file's references (#1541), from the language servers: the `LanguageBackend` `language-service.ts` asks in
 * notebooks whose kernel doesn't serve them. The requests go over the
 * connections `cell-problems.ts` holds, about its one document, and every
 * answer is read against the snapshot the question was made from.
 *
 * Each ready server that says it can is asked at once, and the first by
 * name with an answer is used; completion joins every server's items. A
 * server that couldn't say what it can do is asked too, and its errors are
 * no answer.
 */
import type {
  CellEdit,
  CompletionEntry,
  Completions,
  Definition,
  FileEdit,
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
import { cutSnippet, plainSnippet } from './snippet';
import { decodedUri, sameUri } from './workspace';

/**
 * How long a server has to complete: under the completer's own second, past
 * which it would drop the other servers' items with the slow one's.
 */
export const COMPLETION_TIMEOUT_MS = 900;

/** `CompletionItemKind` (from 1) as the completer's types. */
const KINDS = [
  'text',
  'function',
  'function',
  'function',
  'field',
  'instance',
  'class',
  'interface',
  'module',
  'property',
  'unit',
  'value',
  'enum',
  'keyword',
  'snippet',
  'color',
  'file',
  'reference',
  'folder',
  'enum member',
  'constant',
  'struct',
  'event',
  'operator',
  'type parameter',
];

/** JSON-RPC: the server has no such method. */
const METHOD_NOT_FOUND = -32601;

const PROVIDERS = {
  hover: 'hoverProvider',
  signature: 'signatureHelpProvider',
  definition: 'definitionProvider',
  rename: 'renameProvider',
  completion: 'completionProvider',
  references: 'referencesProvider',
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
  /** For cells: what opens the file a definition is in, where it can be. */
  opens?(target: NonNullable<Definition['elsewhere']>[number]): (() => void) | undefined;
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

/** A use of a name: the file, where the name starts and where it ends. */
export interface Reference {
  uri: string;
  line: number;
  character: number;
  end: Position;
}

/** Where a name is used, or why that isn't known. */
export type References =
  { places: Reference[] } | { error: string } | 'unable' | 'unanswered' | 'none';

const counted = (p: Position | undefined): p is Position => !!p && p.line >= 0 && p.character >= 0;

/**
 * `Location[]` as places, each once: those in `here` first and under that
 * URI, then by file and position. Null when there are none.
 */
export function toReferences(here: string, raw: unknown): Reference[] | null {
  const found = new Map<string, Reference & { file: string }>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isObject(entry) || typeof entry.uri !== 'string' || !isObject(entry.range)) continue;
    const start = position(entry.range.start);
    const end = position(entry.range.end);
    if (!counted(start) || !counted(end)) continue;
    if (end.line < start.line || (end.line === start.line && end.character < start.character)) {
      continue;
    }
    const mine = sameUri(entry.uri, here);
    const uri = mine ? here : entry.uri;
    // Empty sorts first.
    const file = mine ? '' : decodedUri(uri);
    found.set(JSON.stringify([file, start.line, start.character]), { uri, file, ...start, end });
  }
  const places = [...found.values()]
    .sort(
      (a, b) =>
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
        a.line - b.line ||
        a.character - b.character,
    )
    .map(({ uri, line, character, end }) => ({ uri, line, character, end }));
  return places.length ? places : null;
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
export function fileAndFolder(uri: string): string {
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

/**
 * `Location`, `Location[]` or `LocationLink[]`, as places; null when there
 * are none. With `keep`, the places in other files are given too, for the
 * caller to open.
 */
export function toDefinition(shown: Shown, raw: unknown, keep = false): Definition | null {
  const spots: Span[] = [];
  const elsewhere: NonNullable<Definition['elsewhere']> = [];
  let outside: string | undefined;
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    if (!isObject(entry)) continue;
    const link = typeof entry.targetUri === 'string';
    const uri = link ? entry.targetUri : entry.uri;
    const range = link ? (entry.targetSelectionRange ?? entry.targetRange) : entry.range;
    if (typeof uri !== 'string') continue;
    if (!sameUri(uri, shown.uri)) {
      outside ??= fileAndFolder(uri);
      const start = keep && isObject(range) ? position(range.start) : undefined;
      if (start) elsewhere.push({ uri, ...start });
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
  return {
    spots,
    ...(outside === undefined ? {} : { outside }),
    ...(elsewhere.length ? { elsewhere } : {}),
  };
}

const refusal = (message: string): RenameAnswer => ({ kind: 'error', message });

/** The files of `Location`, `Location[]` or `LocationLink[]`; null when there are none. */
function definingFiles(raw: unknown): string[] | null {
  const uris = (Array.isArray(raw) ? raw : [raw]).flatMap((entry: unknown) => {
    const uri = isObject(entry) ? (entry.targetUri ?? entry.uri) : undefined;
    return typeof uri === 'string' ? [uri] : [];
  });
  return uris.length ? uris : null;
}

/**
 * Python's import statements, one with its names in brackets up to the
 * bracket's end. A line after a backslash starts none, unless a comment holds it.
 */
const IMPORTS =
  /(?<=^|(?<!(?:^|\n)[^\n#]*\\)\n|[;:])[ \t]*(?:from\b(?:\\\n|[^\n;#(])*\bimport[\s\\]*\((?:#[^\n]*\n|[^)#])*|(?:from|import)\b(?:\\\n|[^\n;#])*)/g;

/**
 * Whether the edits rename only a name that an import gives (`import a as b`),
 * not one that it takes: `with x as b` is no import, and `import b` beside it
 * still needs `b` where it comes from.
 */
function renamesAlias({ document }: Shown, edits: CellEdit[]): boolean {
  let alias = false;
  for (const [index, { source }] of document.cells.entries()) {
    const here = edits.filter(e => e.cell === index);
    if (!here.length) continue;
    for (const found of source.matchAll(IMPORTS)) {
      const end = found.index + found[0].length;
      for (const { from } of here) {
        if (from < found.index || from >= end) continue;
        if (!/\bas[\s\\]+$/.test(source.slice(found.index, from))) return false;
        alias = true;
      }
    }
  }
  return alias;
}

/**
 * A file that defines the name and that the rename leaves as it is. None when
 * what is renamed is the name an import gives it: that one is the document's
 * own, whatever defines what it stands for.
 */
function leftDefining(
  shown: Shown,
  answer: Extract<RenameAnswer, { kind: 'edits' }>,
  defining: string[],
): string | undefined {
  if (renamesAlias(shown, answer.edits)) return undefined;
  const changed = [shown.uri, ...(answer.files ?? []).map(f => f.uri)];
  return defining.find(to => !changed.some(c => sameUri(c, to)));
}

const OPERATIONS: Record<string, string> = { create: 'create', rename: 'move', delete: 'delete' };

/**
 * Another file's `TextEdit[]`, with its places as they are: the file isn't
 * here to read them against (`project-rename.ts` does). Null when one can't
 * be read.
 */
function fileEdits(list: unknown[]): FileEdit[] | null {
  const out: FileEdit[] = [];
  for (const entry of list) {
    if (!isObject(entry) || typeof entry.newText !== 'string' || !isObject(entry.range)) {
      return null;
    }
    const start = position(entry.range.start);
    const end = position(entry.range.end);
    if (!counted(start) || !counted(end) || before(end, start)) return null;
    out.push({ start, end, text: entry.newText });
  }
  return out;
}

const before = (a: Position, b: Position) =>
  a.line < b.line || (a.line === b.line && a.character < b.character);

/**
 * Whether the edit puts whole lines above a command the server didn't read,
 * leaving it as it was. Not above a cell magic, which must stay first.
 */
function above(cell: DocumentCell, from: number, to: number, text: string): boolean {
  const { source, masked } = cell;
  if (from !== to || !text.endsWith('\n') || /^\s*%%/.test(source)) return false;
  return from === 0 || (source[from - 1] === '\n' && !masked?.masks(from - 1, from));
}

/**
 * A `WorkspaceEdit` as edits of cells, all of them or none: a change to
 * another file, a file operation, an edit past a cell's end or on text
 * the server didn't read as it is refuses the lot. Null when it holds
 * nothing, or can't be read. With `inserting`, lines may also be put above
 * a command. A text file (`file`) may change other files too: those are
 * given apart, each once.
 */
export function toRenameEdits(
  shown: Shown,
  raw: unknown,
  inserting = false,
  file = false,
): RenameAnswer {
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
  /** A file's edits of other files, by decoded URI. */
  const others = new Map<string, { uri: string; edits: FileEdit[] }>();
  for (const [uri, list] of files) {
    if (!Array.isArray(list)) return null;
    if (!list.length) continue;
    if (!sameUri(uri, shown.uri)) {
      if (!file) {
        return refusal(`it would also change ${fileName(uri)}, which is outside this notebook.`);
      }
      const more = fileEdits(list);
      if (!more) return null;
      const key = decodedUri(uri);
      const other = others.get(key);
      if (other) other.edits.push(...more);
      else others.set(key, { uri, edits: more });
      continue;
    }
    for (const entry of list as unknown[]) {
      if (!isObject(entry) || typeof entry.newText !== 'string') return null;
      const found = offsets(document, entry.range);
      if (!found) return null;
      const at = within(document, found);
      if (!at) return refusal('one of its changes crosses the end of a cell.');
      if (
        at.cell.masked?.masks(at.from, at.to) &&
        !(inserting && above(at.cell, at.from, at.to, entry.newText))
      ) {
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
  if (!edits.length && !others.size) return null;
  edits.sort((a, b) => a.cell - b.cell || a.from - b.from || a.to - b.to);
  for (let i = 1; i < edits.length; i++) {
    const [a, b] = [edits[i - 1]!, edits[i]!];
    if (a.cell === b.cell && b.from < a.to) return null;
  }
  for (const other of others.values()) {
    const list = other.edits.sort((a, b) =>
      before(a.start, b.start) ? -1 : before(b.start, a.start) ? 1 : 0,
    );
    if (list.some((e, i) => i && before(e.start, list[i - 1]!.end))) {
      return refusal(`two of its changes to ${fileName(other.uri)} overlap.`);
    }
  }
  return { kind: 'edits', edits, ...(others.size ? { files: [...others.values()] } : {}) };
}

/**
 * The word a completion at `cursor` of `source` goes on from starts here.
 * Only the text near the cursor is read: a file's line may be very long.
 */
function wordStart(source: string, cursor: number): number {
  for (let span = 64; ; span *= 4) {
    const from = Math.max(0, cursor - span);
    const word = /[\p{ID_Continue}]*$/u.exec(source.slice(from, cursor))![0].length;
    // One short of the whole may be half a character at the start.
    if (!from || word < cursor - from - 1) return cursor - word;
  }
}

/** `text` as it reads from `start`, when it replaces from `from`. */
function fromWord(source: string, start: number, from: number, text: string): string {
  if (from > start) return source.slice(start, from) + text;
  const before = source.slice(from, start);
  return text.startsWith(before) ? text.slice(before.length) : text;
}

/**
 * Where a text that came without a range starts replacing: before the word
 * at the cursor, when it begins with what is there (`data.frame` after
 * `data.fr`), at the longest such text on the line that the server read.
 * No further back than the text is long: more couldn't begin it, and each
 * item of a list comes here.
 */
function repeated(
  { source, masked }: DocumentCell,
  cursor: number,
  start: number,
  text: string,
): number {
  const near = Math.max(0, cursor - text.length);
  const line = near + source.slice(near, cursor).lastIndexOf('\n') + 1;
  for (let from = line; from < start; from++) {
    if (text.startsWith(source.slice(from, cursor)) && !masked?.masks(from, cursor)) return from;
  }
  return start;
}

/** Whether `cursor` of the cell is in, or right after, text the server didn't read. */
const unread = ({ masked }: DocumentCell, cursor: number) =>
  !!masked && (masked.masks(cursor, cursor) || (cursor > 0 && masked.masks(cursor - 1, cursor)));

/**
 * The name of a cut snippet such as `sqrt()`: what is before its brackets,
 * when that is the item's `filterText` or starts its label as a whole word.
 */
function bareName(text: string, filterText: string, label: string): string | undefined {
  const at = text.search(/[([{<]/);
  if (at <= 0) return undefined;
  const name = text.slice(0, at).trimEnd();
  const starts = label.startsWith(name) && !/^[\p{ID_Continue}$]/u.test(label.slice(name.length));
  return name && (name === filterText || starts) ? name : undefined;
}

/** What a completion was asked about. */
export interface Asked {
  shown: Shown;
  /** The cursor's cell, and the cursor in it. */
  cell: DocumentCell;
  cursor: number;
}

/** A server's `completionItem/resolve`, or nothing where it has none. */
type Resolve = (item: object) => Promise<unknown>;

/** A resolve the server answered with an error, apart from one nothing answered. */
class Refused {
  constructor(readonly code: number | undefined) {}
}

/** `detail` and `documentation`, as the text of the panel. */
const describe = (item: Record<string, unknown>): string =>
  [typeof item.detail === 'string' ? item.detail : '', documentation(item.documentation)]
    .filter(part => part.trim())
    .join('\n\n');

/**
 * The edits that go with an item, as edits of cells: all of them, or null.
 * `main` is what the item itself replaces, which none may overlap.
 */
function additional(
  { shown, cell }: Asked,
  raw: unknown,
  main: { from: number; to: number },
): CellEdit[] | null {
  if (raw === undefined || raw === null || (Array.isArray(raw) && !raw.length)) return [];
  const answer = toRenameEdits(shown, { changes: { [shown.uri]: raw } }, true);
  if (answer?.kind !== 'edits') return null;
  const index = indexOf(shown.document, cell);
  const overlaps = answer.edits.some(e => e.cell === index && e.from < main.to && e.to > main.from);
  return overlaps ? null : answer.edits;
}

/**
 * One server's answer to `textDocument/completion` (a list, or
 * `CompletionItem[]`), in its `sortText` order. An item is left out when it
 * can't be used as it says: a range that isn't around the cursor on its own
 * line or that touches IPython syntax, or edits elsewhere that can't all be
 * made. A snippet is cut at its first stop for a cell; with `fills`, for an
 * editor that fills one in, it goes in as its plain text and keeps its
 * source. Null when nothing is left.
 */
export function toCompletions(
  asked: Asked,
  raw: unknown,
  resolve?: Resolve,
  fills = false,
): CompletionEntry[] | null {
  const list = Array.isArray(raw) ? raw : isObject(raw) ? raw.items : undefined;
  if (!Array.isArray(list)) return null;
  const defaults = isObject(raw) && isObject(raw.itemDefaults) ? raw.itemDefaults : {};
  const { shown, cell, cursor } = asked;
  const { source } = cell;
  const start = wordStart(source, cursor);
  const line = shown.document.positionAt(cell.from + cursor).line;

  /** The range an edit replaces, in the cell's terms; the `insert` one of two. */
  const range = (edit: unknown): { from: number; to: number } | undefined => {
    if (!isObject(edit)) return undefined;
    const found = isObject(edit.insert) ? edit.insert : edit;
    const offset = offsets(shown.document, found);
    const at = offset && within(shown.document, offset);
    // The cursor's line is in its cell alone.
    if (!at || position(found.start)?.line !== line) return undefined;
    if (position(found.end)?.line !== line || at.from > cursor || at.to < cursor) return undefined;
    return cell.masked?.masks(at.from, at.to) && at.from < at.to ? undefined : at;
  };

  const sorted = list
    .flatMap((item: unknown) =>
      isObject(item) && typeof item.label === 'string' && item.label
        ? [{ item, label: item.label }]
        : [],
    )
    .map(entry => ({
      ...entry,
      key: typeof entry.item.sortText === 'string' ? entry.item.sortText : entry.label,
    }))
    // Stable, so equal keys keep the order they came in.
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const entries = sorted.flatMap(({ item, label }): CompletionEntry[] => {
    const isSnippet = (item.insertTextFormat ?? defaults.insertTextFormat) === 2;
    const edit = isObject(item.textEdit) ? item.textEdit : undefined;
    // A null range is no range.
    const editRange = edit ? (edit.range ? edit.range : edit) : (defaults.editRange ?? undefined);
    let replaced = { from: start, to: cursor };
    let text = typeof item.insertText === 'string' ? item.insertText : label;
    if (editRange !== undefined) {
      const found = range(editRange);
      if (!found) return [];
      replaced = found;
      const newText = edit ? edit.newText : (item.textEditText ?? label);
      if (typeof newText !== 'string') return [];
      text = newText;
    } else {
      replaced.from = repeated(cell, cursor, start, isSnippet ? plainSnippet(text) : text);
    }
    const snippet = isSnippet && fills ? text : undefined;
    let caret: number | undefined;
    if (isSnippet) {
      if (fills) text = plainSnippet(text);
      else {
        const cut = cutSnippet(text);
        text = cut.text;
        if (cut.caret < text.length) caret = cut.caret;
      }
    }
    const main = { from: replaced.from, to: replaced.to };
    let edits = additional(asked, item.additionalTextEdits, main);
    if (!edits) return [];

    const details = isObject(item.labelDetails) ? item.labelDetails : {};
    const shownLabel =
      label +
      (typeof details.detail === 'string' ? details.detail : '') +
      (typeof details.description === 'string' ? `  ${details.description}` : '');
    const kind = typeof item.kind === 'number' ? KINDS[item.kind - 1] : undefined;
    const docs = describe(item);
    const deprecated =
      item.deprecated === true || (Array.isArray(item.tags) && item.tags.includes(1));
    // As the server sent it, `data` and all, for it to know again.
    const original =
      item.data === undefined && defaults.data !== undefined
        ? { ...item, data: defaults.data }
        : item;
    let refused = false;
    const insertText = fromWord(source, start, replaced.from, text);
    const filterText = typeof item.filterText === 'string' ? item.filterText : label;
    const name = isSnippet && !fills ? bareName(insertText, filterText, label) : undefined;
    return [
      {
        label: shownLabel,
        insertText,
        ...(name === undefined ? {} : { name }),
        ...(kind ? { type: kind } : {}),
        ...(docs ? { documentation: docs } : {}),
        ...(deprecated ? { deprecated } : {}),
        server: {
          ...main,
          text,
          ...(snippet === undefined ? {} : { snippet }),
          ...(caret === undefined ? {} : { caret }),
          ...(typeof item.detail === 'string' && item.detail ? { detail: item.detail } : {}),
          filterText,
          edits: () => (refused ? null : edits),
          ...(resolve
            ? {
                async resolve() {
                  const resolved = await resolve({ ...original });
                  if (resolved instanceof Refused) {
                    return { documentation: '', error: { code: resolved.code } };
                  }
                  if (!isObject(resolved)) return null;
                  if (!edits!.length) {
                    // Sent only now, they may be about a later text; what
                    // is above the cursor's word reads the same in both.
                    const late = additional(asked, resolved.additionalTextEdits, main);
                    const index = indexOf(shown.document, cell);
                    const above = late?.every(
                      e => e.cell < index || (e.cell === index && e.to <= main.from),
                    );
                    if (late && above) edits = late;
                    else refused = true;
                  }
                  return { documentation: describe(resolved) };
                },
              }
            : {}),
        },
      },
    ];
  });
  return entries.length ? entries : null;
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

/** How a text file's editor asks differently from a notebook's cells (#1513). */
export interface FileAsks {
  /** How long a server has to complete: there is no completer's deadline. */
  completionTimeout: number;
  /** The file's language id, which a rename of it may turn on. */
  language(): string;
}

export function createServerBackend(
  servers: Servers,
  timeout = LANGUAGE_TIMEOUT_MS,
  file?: FileAsks,
): LanguageBackend & { references(query: Query): Promise<References> } {
  /** The requests out which the next one of their kind overtakes. */
  const latest: {
    signature?: AbortController;
    hover?: AbortController;
    completion?: AbortController;
    references?: AbortController;
  } = {};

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

  const overtaking = (kind: keyof typeof latest) => {
    latest[kind]?.abort();
    return (latest[kind] = new AbortController()).signal;
  };

  return {
    get available() {
      return servers.connections().some(c => c.ready);
    },

    offers: feature => able(feature).length > 0,

    connecting() {
      const pending = servers.connections().flatMap(c => c.starting ?? []);
      if (!pending.length) return undefined;
      // Enough once one that completes is ready.
      return new Promise<void>(resolve => {
        const ready = pending.map(async one => {
          await one;
          if (able('completion').length) resolve();
        });
        const done = () => resolve();
        Promise.all(ready).then(done, done);
      });
    },

    completesAt(query) {
      if (!able('completion').length) return false;
      const at = place(query);
      return !!at && !unread(at.cell, query.cursor);
    },

    async completion(query): Promise<Completions | null> {
      const signal = overtaking('completion');
      const { trigger } = query;
      // A character asks the servers that say it does, and no other.
      const asked = able('completion').filter(c => {
        if (trigger === undefined) return true;
        const characters = c.capability(PROVIDERS.completion).triggerCharacters;
        return Array.isArray(characters) && characters.includes(trigger);
      });
      if (!asked.length) return null;
      const at = place(query);
      if (!at || unread(at.cell, query.cursor)) return null;
      const about: Asked = { shown: at.shown, cell: at.cell, cursor: query.cursor };
      const context =
        trigger === undefined ? { triggerKind: 1 } : { triggerKind: 2, triggerCharacter: trigger };
      const params = () => ({ ...at.params(), context });
      const answers = await Promise.all(
        asked.map(async connection => {
          const reply = await connection.request(
            'textDocument/completion',
            params(),
            file?.completionTimeout ?? COMPLETION_TIMEOUT_MS,
            signal,
          );
          if (reply?.kind !== 'result') return [];
          const offered =
            connection.provides(PROVIDERS.completion) === null ||
            connection.capability(PROVIDERS.completion).resolveProvider;
          const resolve: Resolve | undefined = offered
            ? async item => {
                const reply = await connection.request(
                  'completionItem/resolve',
                  item,
                  LANGUAGE_TIMEOUT_MS,
                );
                if (reply?.kind === 'error') return new Refused(reply.code);
                return reply?.result ?? null;
              }
            : undefined;
          return toCompletions(about, reply.result, resolve, !!file) ?? [];
        }),
      );
      // Each once, the first by server name, then by its own order. A cell's
      // by name; a file's by what it shows and does, so that each of two
      // imports of one name can be chosen.
      const names = new Set<string>();
      const items = answers.flat().filter(item => {
        const { label, insertText, server } = item;
        const name = file
          ? JSON.stringify([label, server.detail, insertText, server.edits()])
          : (item.name ?? insertText).trim();
        if (names.has(name)) return false;
        names.add(name);
        return true;
      });
      return items.length ? { start: wordStart(at.cell.source, query.cursor), items } : null;
    },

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
      const read = (result: unknown) => toDefinition(at.shown, result, true);
      const method = 'textDocument/definition';
      const found = (await first(asked, method, at.params, read, signal)).value ?? null;
      const target = found && !found.spots.length ? found.elsewhere?.[0] : undefined;
      const open = target && servers.opens?.(target);
      return open ? { ...found!, open } : found;
    },

    async references(query) {
      const signal = overtaking('references');
      const asked = able('references');
      if (!asked.length) return 'unable';
      const at = place(query);
      if (!at) return 'unanswered';
      const params = () => ({ ...at.params(), context: { includeDeclaration: true } });
      const read = (result: unknown) => toReferences(at.shown.uri, result);
      const method = 'textDocument/references';
      const outcome = await first(asked, method, params, read, signal);
      if (outcome.value) return { places: outcome.value };
      if (outcome.error !== undefined) return { error: outcome.error };
      // One that didn't answer may have had places.
      if (outcome.silent) return 'unanswered';
      // Or every one said it has no such method.
      return outcome.empty ? 'none' : 'unable';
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
      const read = (result: unknown) => toRenameEdits(at.shown, result, false, !!file);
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
        // Without a project, pyright renames an imported name where it is
        // used and leaves it where it is defined. Other servers of a text
        // file aren't checked: theirs may give the import another name.
        const defines = able('definition');
        if (
          outcome.value.kind === 'edits' &&
          defines.length &&
          (!file || file.language() === 'python')
        ) {
          const found = await first(defines, 'textDocument/definition', at.params, definingFiles);
          if (!found.value && (found.error !== undefined || found.silent)) return 'unanswered';
          const left = found.value && leftDefining(at.shown, outcome.value, found.value);
          if (left) {
            return refusal(
              file
                ? `it is defined in ${fileAndFolder(left)}, which the rename would leave as it is.`
                : `it would also change ${fileName(left)}, which is outside this notebook.`,
            );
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
