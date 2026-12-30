/**
 * Problems from the notebook's language servers (#1461), as marks on its
 * code cells like the type errors of a TypeScript notebook
 * (`type-errors.ts`), whose kernel's language service is used instead for
 * TypeScript and JavaScript. The "Show or Hide Type Errors" switch hides
 * these marks too; the connections stay, since hover, signature help, go to
 * definition and rename (`features.ts`, #1476) use them.
 *
 * The servers read the code cells as one document
 * (`notebook-document.ts`), so a name from one cell is known in the next.
 * It is named at the notebook's own path (#1552), though the file there is
 * the notebook's JSON: the open text is what a server reads, and nothing is
 * written. So imports of modules beside the notebook resolve, and its
 * project is named as a text file's is (`project.ts`).
 */
import { setDiagnostics, type Diagnostic } from '@codemirror/lint';
import type { Cell } from '@jupyterlab/cells';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type { Notebook } from '@jupyterlab/notebook';
import type { ServerConnection } from '@jupyterlab/services';
import type { IDisposable } from '@lumino/disposable';
import { LANGUAGES } from '../kernel-comm';
import {
  TYPE_ERRORS_DELAY_MS,
  onTypeErrorsSwitch,
  typeErrorsEnabled,
  widenEmpty,
} from '../type-errors';
import { ADAPTERS } from './adapters';
import { LanguageServerConnection } from './connection';
import type { LanguageBackend, Query } from '../language-service';
import { createServerBackend, type Shown } from './features';
import { fileUri, pathUnder, unopened } from './file-uri';
import { NotebookDocument, type Position } from './notebook-document';
import { type ListFolder, projectSearch } from './project';
import { pageSockets } from './page-servers';
import { type LanguageServerStatus, serversFor } from './status';
import { textChange } from './workspace';

/** What the page does for a notebook's servers. */
export interface NotebookHost {
  /** What is in a folder where the notebook is, to find its project. */
  list: ListFolder;
  /** Open the file at `path` under the server's root, and show the position. */
  open(path: string, position: Position): void;
}

const SEVERITIES = ['error', 'warning', 'info', 'hint'] as const;

/** A server's marks on one cell, and the text of the cell they are about. */
export interface Marks {
  source: string;
  diagnostics: Diagnostic[];
}

const position = (value: unknown): Position | undefined => {
  const { line, character } = (value ?? {}) as Record<string, unknown>;
  return Number.isInteger(line) && Number.isInteger(character)
    ? { line: line as number, character: character as number }
    : undefined;
};

/** One server's diagnostics about `document`, by cell. */
export function cellDiagnostics(document: NotebookDocument, raw: unknown[]): Map<string, Marks> {
  const out = new Map<string, Marks>(
    document.cells.map(c => [c.id, { source: c.source, diagnostics: [] }]),
  );
  for (const entry of raw) {
    const d = (entry ?? {}) as Record<string, unknown>;
    const range = (d.range ?? {}) as Record<string, unknown>;
    const start = position(range.start);
    const end = position(range.end);
    if (!start || !end || typeof d.message !== 'string') continue;
    const from = document.offsetAt(start);
    const at = document.locate(from);
    if (!at) continue;
    const { cell } = at;
    // A range into later cells ends with the one it starts in.
    const to = Math.min(cell.source.length, at.offset + Math.max(0, document.offsetAt(end) - from));
    const code = typeof d.code === 'string' || typeof d.code === 'number' ? d.code : undefined;
    const source = typeof d.source === 'string' ? d.source : undefined;
    if (cell.masked?.ignores({ code, source, message: d.message }, at.offset, to)) continue;
    const shown = widenEmpty(cell.source, at.offset, to);
    if (!shown) continue;
    const label = [source, code].filter(v => v !== undefined && v !== '').join(' ');
    out.get(cell.id)!.diagnostics.push({
      ...shown,
      severity: SEVERITIES[(d.severity as number) - 1] ?? 'error',
      message: d.message,
      ...(label ? { source: label } : {}),
    });
  }
  return out;
}

/** `marks` moved to where their text is in `source`, edited since. */
export function moved(marks: Marks, source: string): Diagnostic[] {
  if (marks.source === source) return marks.diagnostics;
  const changes = textChange(marks.source, source);
  return marks.diagnostics.flatMap(d => {
    const from = changes.mapPos(d.from, 1);
    const to = changes.mapPos(d.to, -1);
    return to > from ? [{ ...d, from, to }] : [];
  });
}

export function attachCellProblems(
  notebook: Notebook,
  settings: ServerConnection.ISettings,
  status: LanguageServerStatus,
  path: () => string,
  host: NotebookHost,
  delay = TYPE_ERRORS_DELAY_MS,
): IDisposable & { backend: LanguageBackend } {
  const model = notebook.model!;
  const open = pageSockets(settings);
  /** By server name, in name order. */
  const connections = new Map<string, LanguageServerConnection<NotebookDocument>>();
  /** Each server's marks, by cell. */
  const found = new Map<string, Map<string, Marks>>();
  /** Cells whose editor has marks of ours. */
  const marked = new Set<string>();
  /** Cells waiting for their editor. */
  const waiting = new Set<Cell>();
  /** The shared model each code cell's watcher is on. */
  const watched = new Map<string, { shared: object; unwatch: () => void }>();
  let language = '';
  /** The document the connections were last given. */
  let shown: Shown | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  /** The notebook's path when its project was last looked for. */
  let at = path();
  /** The search for that project, which the document waits for. */
  const project = projectSearch(() => sync());

  const cellOf = (id: string): Cell | undefined =>
    notebook.isDisposed ? undefined : notebook.widgets.find(w => w.model.id === id);

  const mark = (id: string) => {
    const cell = cellOf(id);
    // A cell of another type now is another widget, without our marks.
    if (!cell || cell.isDisposed || cell.model.type !== 'code') {
      marked.delete(id);
      return;
    }
    const view = (cell.editor as CodeMirrorEditor | null)?.editor;
    if (!view) {
      if (waiting.has(cell)) return;
      waiting.add(cell);
      cell.ready
        .then(() => {
          waiting.delete(cell);
          if (!disposed && cell.editor) mark(id);
        })
        .catch((e: unknown) => console.warn('Couldn’t mark a cell:', e));
      return;
    }
    const source = view.state.doc.toString();
    const names = typeErrorsEnabled() ? [...connections.keys()] : [];
    const diagnostics = names.flatMap(name => {
      const marks = found.get(name)?.get(id);
      return marks ? moved(marks, source) : [];
    });
    // Cells without marks of ours are left alone: theirs may be the
    // kernel's type errors.
    if (!diagnostics.length && !marked.has(id)) return;
    view.dispatch(setDiagnostics(view.state, diagnostics));
    if (diagnostics.length) marked.add(id);
    else marked.delete(id);
  };

  const forget = (name: string) => {
    const cells = found.get(name);
    found.delete(name);
    for (const id of cells?.keys() ?? []) mark(id);
  };

  const receive = (name: string, document: NotebookDocument, raw: unknown[]) => {
    const marks = cellDiagnostics(document, raw);
    found.set(name, marks);
    for (const id of marks.keys()) mark(id);
  };

  const give = ({ uri, document }: Shown) => {
    shown = { uri, document };
    for (const connection of connections.values()) {
      connection.show({ uri, languageId: language, text: document.text, snapshot: document });
    }
  };

  const read = (cells: Query['cells']): Shown => ({
    uri: fileUri(status.rootUri, path()),
    document: new NotebookDocument(cells, ADAPTERS.get(language)),
  });

  const codeCells = () => {
    const cells = [];
    for (const cell of model.cells) {
      if (cell.type === 'code') cells.push({ id: cell.id, source: cell.sharedModel.getSource() });
    }
    return cells;
  };

  /** Find the project the notebook is in, and tell the servers. */
  const locate = () => {
    at = path();
    project.stop();
    if (!connections.size) return;
    const searching = project.start(at, language, status, host.list, uri => {
      for (const connection of connections.values()) connection.setFolder(uri);
    });
    // The old name's document is gone, whatever the search finds.
    if (searching && shown && shown.uri !== fileUri(status.rootUri, at)) {
      for (const connection of connections.values()) connection.hide();
      shown = undefined;
    }
  };

  /** A notebook renamed or moved may be in another project. */
  const follow = () => {
    if (path() !== at) locate();
  };

  const sync = () => {
    clearTimeout(timer);
    timer = undefined;
    if (disposed || model.isDisposed || !connections.size) return;
    follow();
    if (!project.held) give(read(codeCells()));
  };

  const backend = createServerBackend({
    connections: () => [...connections.values()],
    // Now, without waiting for the pause after an edit.
    show(cells) {
      if (disposed || !connections.size) return null;
      // Asked for something: better answered without the project than not.
      project.unhold();
      const next = read(cells);
      const same =
        shown?.uri === next.uri &&
        shown.document.text === next.document.text &&
        shown.document.cells.length === next.document.cells.length &&
        next.document.cells.every((c, i) => {
          const before = shown!.document.cells[i]!;
          return before.id === c.id && before.source === c.source;
        });
      // Given again, the same text would set the marks again.
      if (!same) give(next);
      return shown!;
    },
    // A definition in a module opens it, as from a text file.
    opens(target) {
      const to = pathUnder(status.rootUri, target.uri);
      if (to === null || unopened(to)) return undefined;
      return () => host.open(to, { line: target.line, character: target.character });
    },
  });

  const schedule = () => {
    if (!connections.size) return;
    clearTimeout(timer);
    timer = setTimeout(sync, delay);
  };

  const disconnect = () => {
    clearTimeout(timer);
    for (const [name, connection] of connections) {
      connection.dispose();
      forget(name);
    }
    connections.clear();
    shown = undefined;
  };

  /** Connect to the servers the notebook's language asks for. */
  const update = () => {
    if (disposed || model.isDisposed) return;
    const info = model.getMetadata('language_info') as
      { name?: unknown; mimetype?: unknown } | undefined;
    const name = typeof info?.name === 'string' ? info.name.toLowerCase() : '';
    const mimeType = typeof info?.mimetype === 'string' ? info.mimetype : undefined;
    const wanted = name && !LANGUAGES.test(name) ? serversFor(status, name, mimeType) : [];
    if (name === language && wanted.join('\n') === [...connections.keys()].join('\n')) return;
    disconnect();
    language = name;
    for (const server of wanted) {
      connections.set(
        server,
        new LanguageServerConnection<NotebookDocument>({
          name: server,
          open: () => open(server),
          rootUri: status.rootUri,
          onDiagnostics: (document, raw) => receive(server, document, raw),
          onClosed: () => forget(server),
        }),
      );
    }
    locate();
    sync();
  };

  // Edits: one watcher per code cell of the model.
  const watch = () => {
    const present = new Set<string>();
    for (const cell of model.cells) {
      if (cell.type !== 'code') continue;
      present.add(cell.id);
      // A move or a reload gives the cell another model under the same id.
      const known = watched.get(cell.id);
      if (known?.shared === cell.sharedModel) continue;
      known?.unwatch();
      const onChange = (_: unknown, change: { sourceChange?: unknown }) => {
        if (change.sourceChange) schedule();
      };
      const shared = cell.sharedModel;
      shared.changed.connect(onChange);
      watched.set(cell.id, { shared, unwatch: () => shared.changed.disconnect(onChange) });
    }
    for (const [id, { unwatch }] of watched) {
      if (present.has(id)) continue;
      unwatch();
      watched.delete(id);
      marked.delete(id);
      for (const marks of found.values()) marks.delete(id);
    }
  };

  const onCells = () => {
    watch();
    schedule();
  };

  model.cells.changed.connect(onCells);
  model.metadataChanged.connect(update);
  // The switch hides the marks, or brings back the ones the servers last sent.
  const unswitch = onTypeErrorsSwitch(() => {
    for (const marks of found.values()) for (const id of marks.keys()) mark(id);
  });
  watch();
  update();

  return {
    backend,
    get isDisposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      project.stop();
      disconnect();
      disposed = true;
      unswitch();
      for (const { unwatch } of watched.values()) unwatch();
      watched.clear();
      if (!model.isDisposed) {
        model.cells.changed.disconnect(onCells);
        model.metadataChanged.disconnect(update);
      }
    },
  };
}
