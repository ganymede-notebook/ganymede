/**
 * A text file's editor on its language servers (#1513): marks, completion,
 * hover, signature help, go to definition, find references, rename and
 * formatting, over the
 * same connections (`connection.ts`) and requests (`features.ts`) as a
 * notebook's cells. The file is a document of one part whose text is the
 * editor's, under its own URI, so positions are the editor's.
 *
 * `@codemirror/lsp-client`'s own editor extensions aren't used: they take one
 * server for an editor, and every server for a file is asked here, with the
 * marks, hover and prompts that cells have.
 */
import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionStatus,
  hasNextSnippetField,
  insertCompletionText,
  selectedCompletion,
  snippet,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { isolateHistory, undo } from '@codemirror/commands';
import { getIndentUnit, indentUnit } from '@codemirror/language';
import { setDiagnostics } from '@codemirror/lint';
import {
  ChangeSet,
  EditorSelection,
  EditorState,
  MapMode,
  Prec,
  StateEffect,
  Transaction,
  type ChangeSpec,
  type Text,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import type { ServerConnection } from '@jupyterlab/services';
import { StringExt } from '@lumino/algorithm';
import { joinUndo } from '../file-editor';
import { askNameNear, editorLanguageExtension } from '../language-editor';
import { LANGUAGE_TIMEOUT_MS, wordAt, type CompletionEntry, type Query } from '../language-service';
import { matches } from '../shortcuts';
import { TYPE_ERRORS_DELAY_MS, onTypeErrorsSwitch, typeErrorsEnabled } from '../type-errors';
import { cellDiagnostics, moved, type Marks } from './cell-problems';
import { LanguageServerConnection } from './connection';
import { createServerBackend, fileAndFolder, type Shown } from './features';
import {
  fileServers,
  languageId,
  type FileHost,
  type FileLanguage,
  type ProjectRename,
  type ReferencePlace,
} from './file-load';
import { fileUri, pathUnder } from './file-uri';
import { keepReturns, minimalChanges, sameLineAndColumn } from './minimal-edits';
import { NotebookDocument, type Position } from './notebook-document';
import { findProject, hasProjects } from './project';
import { codeMirrorSnippet } from './snippet';
import type { LanguageServerStatus } from './status';
import { decodedUri, sameUri } from './workspace';

/** How long a server has to complete; the others' items wait for it. */
export const FILE_COMPLETION_TIMEOUT_MS = 3000;

/** How long the document waits for its project to be found. */
export const PROJECT_WAIT_MS = 2000;

/** How far back from the cursor the word being typed is read. */
const WORD_LOOKBACK = 250;

/** A completion item's `resolve`. */
type Resolving = NonNullable<CompletionEntry['server']['resolve']>;

/** JSON-RPC's code for a request the server doesn't know. */
const METHOD_NOT_FOUND = -32601;

/** The one part of the document. */
const PART = 'file';

type FileConnection = LanguageServerConnection<NotebookDocument>;

/** A connection to the server `name`, for a caller with its own way to it. */
export type Connect = (
  name: string,
  rootUri: string,
  on: { onDiagnostics(snapshot: NotebookDocument, raw: unknown[]): void; onClosed(): void },
) => FileConnection;

const socketConnect =
  (settings: ServerConnection.ISettings): Connect =>
  (name, rootUri, on) =>
    new LanguageServerConnection<NotebookDocument>({ name, settings, rootUri, ...on });

/**
 * The text as the servers read it. A file of mixed line endings keeps each
 * `\r` in its line; one with no `\n` after it would end a line for a server
 * and not for the editor, so it is sent as a space.
 */
const sent = (doc: Text) => doc.toString().replace(/\r(?!\n)/g, ' ');

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The contents API serves nothing hidden (a `.venv`, the virtual documents). */
const unopened = (path: string) =>
  path.split('/').some(part => part.startsWith('.')) || /\.ipynb$/i.test(path);

const isPosition = (v: unknown): v is Position =>
  isObject(v) && Number.isInteger(v.line) && Number.isInteger(v.character);

/** A formatter's `TextEdit[]` applied to the document; null when it can't be. */
export function formatted(document: NotebookDocument, text: string, raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const edits: { from: number; to: number; insert: string }[] = [];
  for (const entry of raw as unknown[]) {
    if (!isObject(entry) || typeof entry.newText !== 'string' || !isObject(entry.range)) {
      return null;
    }
    const { start, end } = entry.range;
    if (!isPosition(start) || !isPosition(end)) return null;
    const from = document.offsetAt(start);
    const to = document.offsetAt(end);
    if (to < from) return null;
    edits.push({ from, to, insert: entry.newText });
  }
  // Stable, so inserts at one place keep their order.
  edits.sort((a, b) => a.from - b.from || a.to - b.to);
  let out = '';
  let at = 0;
  for (const edit of edits) {
    if (edit.from < at) return null;
    out += text.slice(at, edit.from) + edit.insert;
    at = edit.to;
  }
  return out + text.slice(at);
}

/** A completion item's type as the letter and colour the cells' list gives it. */
const TYPE_COLOURS = [
  'function',
  'class',
  'keyword',
  'instance',
  'module',
  'property',
  'field',
  'value',
  'text',
  'interface',
];

export function attachFileServers(
  view: EditorView,
  path: string,
  status: LanguageServerStatus,
  connect: Connect | ServerConnection.ISettings,
  host: FileHost,
  delay = TYPE_ERRORS_DELAY_MS,
): FileLanguage {
  const open = toConnect(connect);
  let at = path;
  let language = '';
  /** By server name, in name order. */
  const connections = new Map<string, FileConnection>();
  /** Each server's marks. */
  const found = new Map<string, Marks>();
  let marked = false;
  let shown: Shown | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let prompt: { cancel(): void } | undefined;
  let disposed = false;
  /** The search under way for the file’s project. */
  let search: AbortController | undefined;
  /** While the document waits for that search. */
  let held: ReturnType<typeof setTimeout> | undefined;
  /**
   * Settles once that search answers, or has had `PROJECT_WAIT_MS`: for the
   * questions whose answer the project changes, which don't end the wait.
   */
  let locating: Promise<void> | undefined;
  let settleLocating: (() => void) | undefined;
  /** Changes made since each completion whose import is still awaited. */
  const trackers = new Set<{ changes: ChangeSet }>();

  const render = () => {
    if (disposed) return;
    const text = sent(view.state.doc);
    const diagnostics = typeErrorsEnabled()
      ? [...connections.keys()].flatMap(name => {
          const marks = found.get(name);
          return marks ? moved(marks, text) : [];
        })
      : [];
    if (!diagnostics.length && !marked) return;
    view.dispatch(setDiagnostics(view.state, diagnostics));
    marked = !!diagnostics.length;
  };

  const give = (document: NotebookDocument) => {
    const uri = fileUri(status.rootUri, at);
    shown = { uri, document };
    for (const connection of connections.values()) {
      connection.show({ uri, languageId: language, text: document.text, snapshot: document });
    }
  };

  /** Have the servers read `source` now, unless they have it. */
  const show = (source: string): Shown | null => {
    if (disposed || held !== undefined || !connections.size) return null;
    if (shown?.uri !== fileUri(status.rootUri, at) || shown.document.text !== source) {
      give(new NotebookDocument([{ id: PART, source }], undefined, { file: true }));
    }
    return shown!;
  };

  /** Wait no longer for the project: the search goes on. */
  const unhold = () => {
    clearTimeout(held);
    held = undefined;
  };

  const sync = () => {
    clearTimeout(timer);
    timer = undefined;
    return show(sent(view.state.doc));
  };

  const backend = createServerBackend(
    {
      connections: () => [...connections.values()],
      // Asked for something: better answered without the project than not.
      show: cells => {
        unhold();
        return show(cells[0]!.source);
      },
    },
    LANGUAGE_TIMEOUT_MS,
    {
      completionTimeout: FILE_COMPLETION_TIMEOUT_MS,
    },
  );

  const queryAt = (cursor: number): Query => ({
    cells: [{ id: PART, source: sent(view.state.doc) }],
    cell: 0,
    cursor,
  });

  // Completion.

  /** For each item listed: whether taking it would leave the text as it is. */
  const idle = new WeakMap<Completion, (state: EditorState) => boolean>();

  const triggers = () =>
    [...connections.values()].flatMap(c => {
      const characters = c.capability('completionProvider').triggerCharacters;
      return Array.isArray(characters) ? (characters as unknown[]) : [];
    });

  /** A server's edits elsewhere, as changes, mapped past `since`. */
  const changesFor = (
    edits: readonly { from: number; to: number; text: string }[],
    since: ChangeSet,
  ) =>
    edits.map(e => {
      const from = since.mapPos(e.from, -1);
      return { from, to: Math.max(from, since.mapPos(e.to, -1)), insert: e.text };
    });

  /**
   * The import of an item already in, which comes with its resolve: made
   * where the item is still there and the text it changes is as it was,
   * undone with the item where nothing came between.
   */
  const importLate = async (
    server: CompletionEntry['server'],
    resolve: Resolving,
    from: number,
    time: number,
  ) => {
    const since = { changes: ChangeSet.empty(view.state.doc.length) };
    trackers.add(since);
    const reply = await resolve().finally(() => trackers.delete(since));
    if (disposed) return;
    const without = (why: string) =>
      host.notify(`Inserted ${server.text} without its import${why}`);
    const edits = server.edits();
    if (!edits) return without(': the edit it needs can’t be made.');
    const missed = (why: string) =>
      host.notify(`Inserted ${server.text}. ${why}, so any import it needs wasn’t added.`);
    if (!reply) return missed('The language server didn’t answer');
    // A server that offers no resolve after all has no import to give.
    if (reply.error?.code === METHOD_NOT_FOUND) return;
    if (reply.error) return missed('The language server answered with an error');
    if (!edits.length) return;
    const at = since.changes.mapPos(from, 1);
    const stem = /^[^\s([{<"'`]*/.exec(server.text)![0];
    const { state } = view;
    if (
      state.readOnly ||
      state.sliceDoc(at, at + stem.length) !== stem ||
      // Typing beside an insertion leaves it its place; a change to what it
      // replaces, or around its place, doesn't.
      edits.some(e =>
        e.from === e.to
          ? since.changes.mapPos(e.from, -1, MapMode.TrackDel) === null
          : since.changes.touchesRange(e.from, e.to),
      )
    ) {
      return without(': the file changed meanwhile.');
    }
    view.dispatch({
      changes: changesFor(edits, since.changes),
      ...(since.changes.empty
        ? { annotations: [Transaction.time.of(time), joinUndo.of(true)] }
        : { userEvent: 'input.complete' }),
    });
  };

  const insert = (
    item: CompletionEntry,
    asked: { doc: Text; pos: number },
    resolve: Resolving | undefined,
    completion: Completion,
  ) => {
    const { server } = item;
    const { state } = view;
    const { doc } = state;
    if (state.readOnly) {
      host.notify('Nothing was inserted: the file is read-only now.');
      return;
    }
    // What was typed since it was asked, at the cursor.
    const typed = doc.length - asked.doc.length;
    const own =
      typed >= 0 &&
      // Text after a cursor at the end is no typing.
      (!typed || state.selection.main.head === asked.pos + typed) &&
      doc.sliceString(0, asked.pos) === asked.doc.sliceString(0, asked.pos) &&
      doc.sliceString(asked.pos + typed) === asked.doc.sliceString(asked.pos);
    if (!own) {
      host.notify('Nothing was inserted: the file changed while the list was open.');
      return;
    }
    const { from } = server;
    const to = server.to + typed;
    const edits = server.edits();
    if (!edits) {
      host.notify(`Inserted ${server.text} without its import: the edit it needs can’t be made.`);
    }
    const others = (edits ?? []).map(e => {
      // What was typed at an empty word stays after what goes in there.
      const before = e.from === server.from && e.to === e.from;
      const shift = e.from >= server.to && !before ? typed : 0;
      return { from: e.from + shift, to: e.to + shift, insert: e.text };
    });
    // The edits elsewhere first, so that one at the same place goes before
    // the item; the item is then made in the text they leave.
    const moves = state.changes(others);
    const map = (at: number) => moves.mapPos(at, at > from ? -1 : 1);
    const first = state.update({
      changes: moves,
      selection: EditorSelection.create(
        state.selection.ranges.map(r => EditorSelection.range(map(r.anchor), map(r.head))),
        state.selection.mainIndex,
      ),
    });
    const mid = others.length ? first.state : state;
    const start = others.length ? map(from) : from;
    const end = others.length ? map(to) : to;
    let main = undefined as TransactionSpec | undefined;
    if (server.snippet === undefined) {
      main = insertCompletionText(mid, server.text, start, end);
    } else {
      snippet(codeMirrorSnippet(server.snippet))(
        { state: mid, dispatch: tr => (main = tr) },
        completion,
        start,
        end,
      );
    }
    // The dispatch closes the list, so a second accept finds none.
    // Composed by hand: CodeMirror's merging of specs maps a snippet's fields
    // as if they were places in the text from before.
    const tr = state.update(
      others.length ? { ...main!, changes: moves.compose(mid.changes(main!.changes)) } : main!,
    );
    view.dispatch(tr);
    // Its import may come only on resolve: the name doesn't wait for it.
    if (edits && !edits.length && resolve) {
      const at = tr.changes.mapPos(from, -1);
      importLate(server, resolve, at, tr.annotation(Transaction.time)!).catch((e: unknown) =>
        console.warn(`Couldn’t insert the import of ${server.text}:`, e),
      );
    }
  };

  const source = async (context: CompletionContext): Promise<CompletionResult | null> => {
    const { state, pos } = context;
    if (state.readOnly || !backend.offers!('completion')) return null;
    const before = state.sliceDoc(Math.max(state.doc.lineAt(pos).from, pos - WORD_LOOKBACK), pos);
    const word = /[\p{ID_Continue}]*$/u.exec(before)![0];
    let trigger: string | undefined;
    if (!context.explicit) {
      // A number isn't a name, nor is the `.` after one a member's.
      const number = word
        ? /^\p{Nd}/u.test(word)
        : /(?<![\p{ID_Continue}])\p{Nd}[\p{ID_Continue}]*\.$/u.test(before);
      if (number) return null;
      if (!word) {
        trigger = before.slice(-1);
        if (!triggers().includes(trigger)) return null;
      }
    }
    const doc = state.doc;
    const query = { ...queryAt(pos), ...(trigger === undefined ? {} : { trigger }) };
    const answer = await backend.completion!(query);
    // CodeMirror drops or asks again for an answer the text has moved past.
    if (!answer || context.aborted) return null;
    const text = query.cells[0]!.source;
    const ranked = answer.items.flatMap((item, index) => {
      const typed = text.slice(item.server.from, pos);
      const match = typed ? StringExt.matchSumOfSquares(item.server.filterText, typed) : null;
      return typed && !match ? [] : [{ item, index, match, score: match?.score ?? 0 }];
    });
    if (!ranked.length) return null;
    // While a word is typed, Enter is for a new line unless the first of the
    // list goes on from the word; letters found further on are for Tab.
    const typing = !context.explicit && !!word;
    const goesOn = ({ server }: CompletionEntry) => {
      const typed = text.slice(server.from, pos);
      return !!typed && server.filterText.startsWith(typed);
    };
    const after = (item: CompletionEntry) => (typing && !goesOn(item) ? 1 : 0);
    ranked.sort((a, b) => after(a.item) - after(b.item) || a.score - b.score || a.index - b.index);
    if (after(ranked[0]!.item)) return null;
    const matched = new Map<Completion, number[]>();
    const shared = new Set(
      ranked.map(r => r.item.label).filter((l, i, all) => all.indexOf(l) !== i),
    );
    const options = ranked.map(({ item, match }): Completion => {
      let resolving: ReturnType<Resolving> | undefined;
      const resolve = item.server.resolve
        ? () => (resolving ??= item.server.resolve!())
        : undefined;
      const panel = (documentation: string | undefined) => {
        if (!documentation) return null;
        const dom = document.createElement('div');
        dom.className = 'cm-completion-doc';
        dom.textContent = documentation;
        return dom;
      };
      const option: Completion = {
        label: item.label,
        ...(item.type ? { type: item.type } : {}),
        ...(item.deprecated ? { deprecated: true } : {}),
        // Two of one name are told apart by where they come from.
        ...(shared.has(item.label)
          ? { detail: item.server.detail ?? item.server.edits()?.[0]?.text.trim() }
          : {}),
        info: resolve
          ? async () => panel((await resolve())?.documentation || item.documentation)
          : () => panel(item.documentation),
        apply: (_view, completion) => insert(item, { doc, pos }, resolve, completion),
      };
      const { server } = item;
      idle.set(option, now => {
        const { from, to, text: name, snippet: source } = server;
        return (
          now.doc === doc &&
          now.selection.main.head === pos &&
          (source === undefined || source === name) &&
          // An import it brings is something to take.
          server.edits()?.length === 0 &&
          now.sliceDoc(from, to) === name
        );
      });
      if (match && item.label.startsWith(item.server.filterText)) {
        matched.set(
          option,
          match.indices.flatMap(i => [i, i + 1]),
        );
      }
      return option;
    });
    return {
      from: answer.start,
      options,
      // The servers' order and matching, as the cells' list has them; each
      // keystroke asks again.
      filter: false,
      getMatch: option => matched.get(option) ?? [],
    };
  };

  const completion = [
    // Ahead of the list's own Enter: an item that would change nothing
    // closes the list, and the key makes its line break.
    Prec.highest(
      keymap.of([
        {
          key: 'Enter',
          run: target => {
            const option = selectedCompletion(target.state);
            if (option && idle.get(option)?.(target.state)) closeCompletion(target);
            return false;
          },
        },
      ]),
    ),
    autocompletion({
      override: [source],
      icons: false,
      optionClass: option =>
        (option as { deprecated?: boolean }).deprecated ? 'cm-completion-deprecated' : '',
      addToOptions: [
        {
          position: 20,
          render: option => {
            const badge = document.createElement('span');
            badge.className = 'cm-completion-type jp-Completer-type';
            if (option.type) {
              const colour = TYPE_COLOURS.indexOf(option.type);
              badge.title = option.type;
              badge.textContent = option.type.charAt(0).toUpperCase();
              badge.dataset.colorIndex = String(colour < 0 ? 10 : colour + 1);
            }
            return badge;
          },
        },
      ],
    }),
    Prec.highest(
      keymap.of([
        {
          key: 'Tab',
          run: target => {
            const { state } = target;
            if (completionStatus(state) === 'active') {
              acceptCompletion(target);
              return true;
            }
            const { main, ranges } = state.selection;
            if (state.readOnly || hasNextSnippetField(state)) return false;
            if (ranges.length > 1 || !main.empty || !backend.offers!('completion')) return false;
            const line = state.doc.lineAt(main.head);
            // In the leading space Tab indents, as in a cell.
            if (!line.text.slice(0, main.head - line.from).trim()) return false;
            startCompletion(target);
            return true;
          },
        },
      ]),
    ),
  ];

  // Definition, rename and format.

  const goToDefinition = async () => {
    const { doc, selection } = view.state;
    const answer = await backend.definition(queryAt(selection.main.head));
    // The text moved on: the offsets are for what was sent.
    if (!answer || disposed || view.state.doc !== doc) return false;
    const spot = answer.spots[0];
    if (spot) {
      view.dispatch({
        selection: { anchor: spot.from, head: spot.to },
        effects: EditorView.scrollIntoView(spot.from, { y: 'center' }),
        userEvent: 'select.definition',
      });
      view.focus();
      return true;
    }
    const target = answer.elsewhere?.[0];
    if (!target) return false;
    const to = pathUnder(status.rootUri, target.uri);
    if (to === null) {
      host.notify(`Defined in ${answer.outside}, outside the server’s folder.`, true);
      return false;
    }
    if (unopened(to)) {
      host.notify(`Defined in ${to}, which isn’t opened from here.`, true);
      return false;
    }
    host.open(to, { line: target.line, character: target.character });
    return true;
  };

  /**
   * Wait for the servers on their first connection until one offers
   * `provider`, within the usual time limit; false when it ran out.
   */
  const started = async (provider: string): Promise<boolean> => {
    const pending = [...connections.values()].flatMap(c => c.starting ?? []);
    if (offering(provider).length || !pending.length) return true;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const inTime = await new Promise<boolean>(resolve => {
      limit = setTimeout(() => resolve(false), LANGUAGE_TIMEOUT_MS);
      const each = pending.map(async one => {
        await one;
        if (offering(provider).length) resolve(true);
      });
      const done = () => resolve(true);
      Promise.all(each).then(done, done);
    });
    clearTimeout(limit);
    return inTime;
  };

  /** Searches asked for, so that only the last one answers. */
  let searches = 0;

  const references = async () => {
    const search = ++searches;
    const { doc, selection } = view.state;
    const path = at;
    const query = queryAt(selection.main.head);
    const { source } = query.cells[0]!;
    host.references(undefined);
    /** Whether to say nothing, or that the file is no longer the one asked about. */
    const stale = () => {
      if (disposed || search !== searches) return true;
      if (view.state.doc === doc && at === path) return false;
      host.notify('The file changed while looking for references, so none are listed.');
      return true;
    };
    const [inTime] = await Promise.all([started('referencesProvider'), locating]);
    // Before asking: a server mustn't be shown the older text.
    if (stale()) return false;
    const answer = inTime ? await backend.references(query) : 'unanswered';
    if (stale()) return false;
    if (typeof answer === 'string' || 'error' in answer) {
      if (answer === 'unable') host.notify('No language server here can find references.');
      else if (answer === 'none') host.notify('No references found.', true);
      else {
        const why = answer === 'unanswered' ? 'the language server didn’t answer.' : answer.error;
        host.notify(`Couldn’t find references: ${why}`);
      }
      return false;
    }
    const here = fileUri(status.rootUri, path);
    const files = new Map<string, ReferencePlace[]>();
    let elsewhere = 0;
    for (const { uri, ...place } of answer.places) {
      const to = sameUri(uri, here) ? path : pathUnder(status.rootUri, uri);
      // The file asked about is open, whatever it is named.
      if (to === null || (to !== path && unopened(to))) elsewhere++;
      else if (files.has(to)) files.get(to)!.push(place);
      else files.set(to, [place]);
    }
    let name = wordAt(source, query.cursor);
    const own = files.get(path)?.[0];
    if (!name && own) {
      const line = source.split('\n')[own.line] ?? '';
      const to = own.end.line === own.line ? own.end.character : line.length;
      name = line.slice(own.character, to);
    }
    if (!files.size) {
      const what = `${elsewhere} ${elsewhere === 1 ? 'reference' : 'references'}`;
      const where = elsewhere === 1 ? 'in a file that isn’t' : 'all in files that aren’t';
      host.notify(`${what}${name && ` to ${name}`}, ${where} opened from here.`, true);
      return false;
    }
    host.references({
      name,
      path,
      source,
      files: [...files].map(([to, places]) => ({ path: to, places })),
      elsewhere,
    });
    return true;
  };

  const rename = async (newName?: string) => {
    if (view.state.readOnly) return false;
    const { doc, selection } = view.state;
    const path = at;
    const query = queryAt(selection.main.head);
    const unanswered = 'Nothing was renamed: the language service didn’t answer.';
    const changed = 'The file changed while renaming, so nothing was renamed.';
    let current = wordAt(query.cells[0]!.source, query.cursor);
    if (locating) {
      await locating;
      if (disposed) return false;
      // Before asking: a server mustn't be shown the older text.
      if (view.state.doc !== doc) {
        host.notify(changed);
        return false;
      }
    }
    const prepared = await backend.prepareRename!(query);
    if (disposed) return false;
    if (prepared === 'unanswered') {
      host.notify(unanswered);
      return false;
    }
    if (prepared && 'error' in prepared) {
      host.notify(`Can’t rename: ${prepared.error}`);
      return false;
    }
    if (view.state.doc !== doc) {
      host.notify(changed);
      return false;
    }
    if (prepared) current = prepared.name;
    let name = newName;
    if (name === undefined) {
      prompt?.cancel();
      const asking = askNameNear(view, current);
      prompt = asking;
      const asked = await asking.result;
      if (asked === null) return false;
      name = asked;
    }
    name = name.trim();
    if (!name || name === current || disposed) return false;
    if (view.state.doc !== doc) {
      host.notify(changed);
      return false;
    }
    /** The servers' edits for the new name; null once the person is told why not. */
    const ask = async () => {
      const answer = await backend.rename({ ...query, newName: name });
      if (disposed) return null;
      if (answer === 'unanswered') {
        host.notify(unanswered);
        return null;
      }
      // A language server's backend always says something.
      if (answer?.kind !== 'edits') {
        host.notify(`Can’t rename: ${answer?.message}`);
        return null;
      }
      if (view.state.doc !== doc) {
        host.notify(changed);
        return null;
      }
      return answer;
    };
    let answer = await ask();
    if (!answer) return false;
    // A server that watches nothing (pyright) may have planned another file
    // from text since changed on disk, missing uses in it: it is told to
    // read the files again, and asked again.
    const told = new Set<string>();
    for (let round = 0; ; round++) {
      const unread: string[] = (answer.files ?? [])
        .map(f => f.uri)
        .filter(uri => !told.has(decodedUri(uri)));
      if (!unread.length) break;
      // The third answer still names a new one.
      if (round === 2) {
        host.notify('Nothing was renamed: the files keep changing.');
        return false;
      }
      for (const uri of unread) told.add(decodedUri(uri));
      for (const connection of connections.values()) connection.changedOnDisk(unread);
      answer = await ask();
      if (!answer) return false;
    }
    if (!answer.edits.length && !answer.files) return false;
    if (view.state.readOnly) {
      host.notify('Nothing was renamed: the file is read-only now.');
      return false;
    }
    const changes = answer.edits.map(e => ({ from: e.from, to: e.to, insert: e.text }));
    const apply = () => {
      view.dispatch({
        changes,
        annotations: isolateHistory.of('full'),
        userEvent: 'input.rename',
      });
    };
    if (!answer.files) {
      apply();
      return true;
    }
    const files: ProjectRename['files'] = [];
    for (const { uri, edits } of answer.files) {
      const to = pathUnder(status.rootUri, uri);
      const refused =
        to === null
          ? `${fileAndFolder(uri)}, which is outside the server’s folder.`
          : unopened(to)
            ? `${to}, which isn’t opened from here.`
            : // Under another spelling, its edits would be made apart.
              to === path || files.some(f => f.path === to)
              ? `${to} under two names.`
              : null;
      if (refused) {
        host.notify(`Can’t rename: it would also change ${refused}`);
        return false;
      }
      files.push({ path: to!, edits });
    }
    return host.renameFiles({
      oldName: current,
      newName: name,
      path,
      here: changes.length,
      files,
      current: () => !disposed && view.state.doc === doc && at === path,
      wrote: paths => {
        const uris = paths.map(to => fileUri(status.rootUri, to));
        for (const connection of connections.values()) connection.changedOnDisk(uris);
      },
      apply: () => {
        if (!changes.length) return () => false;
        const set = view.state.changes(changes);
        const back = set.invert(view.state.doc);
        apply();
        const applied = view.state.doc;
        return () => {
          if (disposed || view.state.doc !== applied) return false;
          // Undo refuses a read-only editor.
          if (!undo(view)) view.dispatch({ changes: back });
          return true;
        };
      },
    });
  };

  /** The ready servers that may offer `provider`, in name order. */
  const offering = (provider: string) =>
    [...connections.values()].filter(c => c.ready && c.provides(provider) !== false);

  /**
   * A server's text with the line breaks the editor makes of it (it keeps a
   * mixed file's `\r`s), to compare with the editor's. Text that is only
   * inserted needs none of this: CodeMirror splits it the same way.
   */
  const breaks = (text: string) =>
    view.state.facet(EditorState.lineSeparator) ? text : text.replace(/\r\n?/g, '\n');

  /** A formatter's text in place of `before`, the cursor with its text. */
  const apply = (before: string, after: string) => {
    const changes: ChangeSpec[] | null = minimalChanges(before, after);
    if (changes && !changes.length) return;
    const meta = { annotations: isolateHistory.of('full'), userEvent: 'format' };
    if (changes) {
      const set = view.state.changes(changes);
      // The line at the top stays at the top.
      view.dispatch({ changes: set, effects: view.scrollSnapshot().map(set), ...meta });
      return;
    }
    // Too different to follow: the cursor keeps its line and column.
    const next = keepReturns(before, after);
    const { anchor, head } = view.state.selection.main;
    const at = sameLineAndColumn(before, next, head);
    view.dispatch({
      changes: { from: 0, to: before.length, insert: next },
      selection: { anchor: sameLineAndColumn(before, next, anchor), head: at },
      effects: EditorView.scrollIntoView(at, { y: 'center' }),
      ...meta,
    });
  };

  const format = async () => {
    if (view.state.readOnly) return false;
    const { doc, selection } = view.state;
    const { from, to, empty } = selection.main;
    const provider = empty ? 'documentFormattingProvider' : 'documentRangeFormattingProvider';
    const asked = offering(provider);
    if (asked.length) unhold();
    const now = asked.length ? sync() : null;
    if (!now) {
      const what = empty ? 'this file' : 'a selection';
      host.notify(`No language server here can format ${what}.`);
      return false;
    }
    const params = {
      textDocument: { uri: now.uri },
      options: {
        tabSize: getIndentUnit(view.state),
        insertSpaces: !view.state.facet(indentUnit).includes('\t'),
      },
      ...(empty
        ? {}
        : {
            range: { start: now.document.positionAt(from), end: now.document.positionAt(to) },
          }),
    };
    const method = empty ? 'textDocument/formatting' : 'textDocument/rangeFormatting';
    /** The first error by server name. */
    let error: string | undefined;
    /** A server said it has nothing to change. */
    let nothing = false;
    for (const connection of asked) {
      const reply = await connection.request(method, { ...params }, LANGUAGE_TIMEOUT_MS);
      if (disposed) return false;
      if (view.state.doc !== doc) {
        host.notify('The file changed while formatting, so nothing was formatted.');
        return false;
      }
      if (!reply) continue;
      if (reply.kind === 'error') {
        error ??= reply.message;
        continue;
      }
      // Nothing to say: the next server may.
      if (reply.result === null) {
        nothing = true;
        continue;
      }
      if (view.state.readOnly) {
        host.notify('Nothing was formatted: the file is read-only now.');
        return false;
      }
      const before = doc.toString();
      const after = formatted(now.document, before, reply.result);
      if (after === null) {
        host.notify('Couldn’t format: the language server’s edits don’t fit the file.');
        return false;
      }
      apply(before, breaks(after));
      return true;
    }
    error ??= nothing ? undefined : 'the language server didn’t answer.';
    if (error) host.notify(`Couldn’t format: ${error}`);
    return false;
  };

  // The editor, and the connections.

  // Added with the first server, and left: without one it asks nothing, and
  // CodeMirror's completion has timers that need it there.
  let added = false;

  const extension = [
    completion,
    editorLanguageExtension(
      {
        signature: async cursor =>
          view.state.readOnly ? null : backend.signature(queryAt(cursor)),
        hover: cursor => backend.hover!(queryAt(cursor)),
        can: feature => backend.offers!(feature),
        goToDefinition,
        rename: () => rename(),
        get isDisposed() {
          return disposed;
        },
      },
      host.rendermime,
    ),
    // The shortcuts table's keys, so a rebinding applies.
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: event => {
          if (!connections.size) return false;
          if (matches(event, 'format-file')) {
            event.preventDefault();
            format().catch((e: unknown) => console.warn(`Couldn’t format:`, e));
            return true;
          }
          if (matches(event, 'find-references')) {
            event.preventDefault();
            references().catch((e: unknown) => console.warn(`Couldn’t find references:`, e));
            return true;
          }
          return false;
        },
      }),
    ),
    EditorView.updateListener.of(update => {
      if (!update.docChanged) return;
      for (const tracker of trackers) tracker.changes = tracker.changes.compose(update.changes);
      clearTimeout(timer);
      timer = setTimeout(sync, delay);
    }),
  ];

  const stopSearch = () => {
    search?.abort();
    settleLocating?.();
    unhold();
  };

  /**
   * Find the project the file is in (#1538), and tell the servers. The
   * document waits, so that they first read it as the project's; for a
   * slow listing only so long, and no longer than a request.
   */
  const locate = () => {
    stopSearch();
    // No search, and no wait, for a language that has no project files, or
    // where folders can't be named.
    if (!status.workspaceFolders || !connections.size || !hasProjects(language)) return;
    // The old name's document is gone, whatever the search finds.
    if (shown && shown.uri !== fileUri(status.rootUri, at)) {
      for (const connection of connections.values()) connection.hide();
      shown = undefined;
    }
    const abort = new AbortController();
    search = abort;
    let limit: ReturnType<typeof setTimeout> | undefined;
    locating = new Promise(resolve => {
      settleLocating = () => {
        clearTimeout(limit);
        locating = undefined;
        resolve();
      };
      // Its own timer: another question ends the document's wait, not this one.
      limit = setTimeout(() => settleLocating!(), PROJECT_WAIT_MS);
    });
    const release = () => {
      unhold();
      sync();
    };
    held = setTimeout(release, PROJECT_WAIT_MS);
    findProject(at, language, status.rootUri, host.list, abort.signal)
      .then(folder => {
        if (abort.signal.aborted) return;
        const uri = folder === null ? null : fileUri(status.rootUri, folder);
        for (const connection of connections.values()) connection.setFolder(uri);
        release();
        settleLocating!();
      })
      .catch((e: unknown) => console.warn('Couldn’t set the file’s project:', e));
  };

  const disconnect = () => {
    clearTimeout(timer);
    for (const connection of connections.values()) {
      connection.closeDocument();
      connection.dispose();
    }
    connections.clear();
    found.clear();
    shown = undefined;
    render();
  };

  /** Connect to the servers the file's name asks for, and give them the text. */
  const update = () => {
    const wanted = fileServers(status, at);
    const id = languageId(at);
    if (id !== language || wanted.join('\n') !== [...connections.keys()].join('\n')) {
      disconnect();
      language = id;
      for (const name of wanted) {
        connections.set(
          name,
          open(name, status.rootUri, {
            onDiagnostics: (document, raw) => {
              const marks = cellDiagnostics(document, raw).get(PART);
              if (marks) found.set(name, marks);
              render();
            },
            onClosed: () => {
              found.delete(name);
              render();
            },
          }),
        );
      }
      if (connections.size && !added) {
        added = true;
        view.dispatch({ effects: StateEffect.appendConfig.of(extension) });
      }
    }
    locate();
    sync();
  };

  const unswitch = onTypeErrorsSwitch(render);
  update();

  return {
    setPath(next) {
      if (next === at) return;
      at = next;
      update();
    },
    saved() {
      sync();
      for (const connection of connections.values()) connection.saved();
    },
    can(feature) {
      if (feature === 'definition') return backend.offers!('definition');
      if (feature === 'references') return !!offering('referencesProvider').length;
      if (view.state.readOnly) return false;
      if (feature === 'rename') return backend.offers!('rename');
      return (
        !!offering('documentFormattingProvider').length ||
        !!offering('documentRangeFormattingProvider').length
      );
    },
    goToDefinition,
    references,
    rename,
    format,
    dispose() {
      if (disposed) return;
      prompt?.cancel();
      stopSearch();
      disconnect();
      disposed = true;
      unswitch();
    },
  };
}

function toConnect(connect: Connect | ServerConnection.ISettings): Connect {
  return typeof connect === 'function' ? connect : socketConnect(connect);
}
