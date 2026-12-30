/**
 * The editor for a text file (ganymede#1488): the notebook cells' CodeMirror
 * (languages, theme, code font, wrap setting) with what a file needs besides:
 * line numbers, folding, find and replace, undo and indentation read from the
 * text. No React and no backend: it holds text, so the page and, later, the
 * apps' own windows can use it. Language servers are not here: whoever has
 * the editor adds them to its view (`lsp/file-load.ts`, #1513).
 *
 * It keeps what the file had that CodeMirror would lose: the line endings, a
 * missing last newline and a byte order mark. `text()` of an unedited editor is
 * exactly the text it was given. A file that mixes line endings splits on `\n`
 * only, so each `\r` stays in its line (and shows as a control character).
 */
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
} from '@codemirror/language';
import {
  findNext,
  findPrevious,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
} from '@codemirror/search';
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  Text,
  Transaction,
  type Extension,
  type SelectionRange,
} from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { jupyterTheme } from '@jupyterlab/codemirror';
import { editorLanguages, historyActionForKeydown } from './editor-setup';
import { emmetKeys } from './emmet/tab';
import { MAX_HIGHLIGHTED_FILE_LENGTH } from './highlight-limits';
import { lateIOSKeys } from './late-ios-keys';
import { matches } from './shortcuts';
import { toggleCommentBesideQuotes } from './toggle-comment';
import { wrapCode } from './wrap-code';

export type FileEditorOptions = {
  text: string;
  /** The file's name, which picks its language and labels the editor. */
  name: string;
  readOnly?: boolean;
  /** The person changed the text. Not called for `setText`. */
  onEdit?(): void;
  /** The save key was pressed in the editor. */
  onSave?(): void;
  /** Whether undo and redo have something to do, told when that changes. */
  onHistory?(canUndo: boolean, canRedo: boolean): void;
};

export type FileEditor = {
  /** CodeMirror's own, to add to (language servers) and to move about in. */
  readonly view: EditorView;
  /** The file as it would be saved. */
  text(): string;
  /**
   * A new version of the file: the cursor and scroll stay where the text around
   * them is the same, and undo can't go back past it.
   */
  setText(text: string): void;
  setName(name: string): void;
  setReadOnly(readOnly: boolean): void;
  focus(): void;
  /** Opens find and replace. */
  find(): void;
  findNext(): void;
  findPrevious(): void;
  undo(): void;
  redo(): void;
  /** Scrolls the cursor into view, after the space for the editor changed. */
  revealCursor(): void;
  /** Measures again, after a change CSS made that the editor can't see. */
  measure(): void;
  dispose(): void;
};

/**
 * Marks a change that undo takes back with the one before it, though the two
 * aren't next to each other. Its `Transaction.time` must be that one's.
 */
export const joinUndo = Annotation.define<boolean>();

const undoHistory = () =>
  history({ joinToEvent: (tr, adjacent) => adjacent || !!tr.annotation(joinUndo) });

/** Names and extensions the cells' registry doesn't know, and the language they are. */
const BY_NAME: Record<string, string> = {
  '.bashrc': 'Shell',
  '.bash_profile': 'Shell',
  '.bash_aliases': 'Shell',
  '.zshrc': 'Shell',
  '.zprofile': 'Shell',
  '.profile': 'Shell',
};
const BY_EXTENSION: Record<string, string> = {
  mts: 'TypeScript',
  cts: 'TypeScript',
  zsh: 'Shell',
  jsonc: 'JSON',
  geojson: 'JSON',
  pyi: 'Python',
};

/** The registry's language for a file name; null leaves the file plain. */
export function languageForFile(name: string) {
  const base = name.split('/').pop() ?? name;
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const known = BY_NAME[lower] ?? (dot >= 0 ? BY_EXTENSION[lower.slice(dot + 1)] : undefined);
  return known ? editorLanguages.findByName(known) : editorLanguages.findByFileName(base);
}

const FOUR_SPACES = new Set(['Python', 'Rust', 'Java', 'C', 'C++', 'C#', 'Swift', 'Kotlin', 'PHP']);

/** What one level of indentation is: what the text does, else the language's habit. */
export function detectIndent(text: string, name: string): string {
  let tabs = 0;
  let spaces = 0;
  let previous = 0;
  let smallest = Infinity;
  const steps: Record<number, number> = { 2: 0, 4: 0 };
  // The start of a file says enough; a large one isn't read twice over.
  for (const line of text.slice(0, 100_000).split(/\r\n|\r|\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith('\t')) {
      tabs++;
      continue;
    }
    const width = line.length - line.replace(/^ +/, '').length;
    if (width) spaces++;
    const step = width - previous;
    if (step === 2 || step === 4) steps[step] = steps[step]! + 1;
    if (width >= 2) smallest = Math.min(smallest, width);
    previous = width;
  }
  if (tabs > spaces) return '\t';
  if (steps[2] || steps[4]) return steps[4]! > steps[2]! ? '    ' : '  ';
  if (smallest !== Infinity) return smallest % 4 === 0 ? '    ' : '  ';
  const base = name.split('/').pop() ?? name;
  if (/^(gnu)?makefile$/i.test(base) || /\.(mk|go)$/i.test(base)) return '\t';
  const language = languageForFile(name)?.name;
  return !language || FOUR_SPACES.has(language) ? '    ' : '  ';
}

type Format = { bom: boolean; eol: '\n' | '\r\n' | '\r'; mixed: boolean; lines: string[] };

/** A file's text taken apart: what the editor shows, and what to put back. */
function parse(text: string): Format {
  const bom = text.startsWith('\uFEFF');
  const body = bom ? text.slice(1) : text;
  const kinds = new Set(body.match(/\r\n|\r|\n/g) ?? []);
  const mixed = kinds.size > 1;
  const eol = mixed ? '\n' : (([...kinds][0] as Format['eol'] | undefined) ?? '\n');
  return { bom, eol, mixed, lines: body.split(mixed ? '\n' : /\r\n|\r|\n/) };
}

/** The change from `before` to `after` as one replaced range. */
function replacement(before: string, after: string) {
  let from = 0;
  const shorter = Math.min(before.length, after.length);
  while (from < shorter && before[from] === after[from]) from++;
  let tail = 0;
  while (
    tail < shorter - from &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail) };
}

/**
 * Carries selections from `before` to `after`, line by line: the lines both
 * start and end with are the same ones, and a line in between is the nearest
 * one there with the same text. A comparison by characters won't do: a line
 * added above one that starts alike reads as text put into that line.
 * `nearby` says where a position goes when its line is gone.
 */
function carry(before: Text, after: Text, nearby: (at: number) => number) {
  const old = before.toJSON();
  const now = after.toJSON();
  const shorter = Math.min(old.length, now.length);
  let head = 0;
  while (head < shorter && old[head] === now[head]) head++;
  let tail = 0;
  while (tail < shorter - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;

  /** The number of the line in `after` that line `n` of `before` became. */
  const lineFor = (n: number): number | undefined => {
    if (n <= head) return n;
    if (n > old.length - tail) return n + now.length - old.length;
    let best: number | undefined;
    for (let m = head + 1; m <= now.length - tail; m++) {
      if (now[m - 1] !== old[n - 1]) continue;
      if (best === undefined || Math.abs(m - n) < Math.abs(best - n)) best = m;
    }
    return best;
  };
  /** A position's place on its own line, while `after` has that line. */
  const own = (at: number): number | undefined => {
    const line = before.lineAt(at);
    const next = lineFor(line.number);
    return next === undefined ? undefined : after.line(next).from + at - line.from;
  };
  /**
   * A selection stays only while it holds the very text that was selected, or
   * the next key would replace text nobody chose. Otherwise its cursor stays.
   */
  return (range: SelectionRange): SelectionRange => {
    const length = range.to - range.from;
    if (length) {
      const text = before.sliceString(range.from, range.to);
      const start = own(range.from);
      const end = own(range.to);
      for (const from of [start, end === undefined ? undefined : end - length]) {
        if (from === undefined || after.sliceString(from, from + length) !== text) continue;
        const to = from + length;
        return range.anchor < range.head
          ? EditorSelection.range(from, to)
          : EditorSelection.range(to, from);
      }
    }
    return EditorSelection.cursor(own(range.head) ?? nearby(range.head));
  };
}

/** Find next or previous, on the shortcuts table's keys. */
function findKey(view: EditorView, event: KeyboardEvent): boolean {
  const run = matches(event, 'find-next')
    ? findNext
    : matches(event, 'find-previous')
      ? findPrevious
      : undefined;
  if (!run) return false;
  run(view);
  return true;
}

/** Before `historyKeymap`, which takes Shift-Command-Z for undo on an iPhone. */
const historyKeys = Prec.high(
  EditorView.domEventHandlers({
    keydown: (event, view) => {
      const step = historyActionForKeydown(event);
      if (!step) return false;
      event.preventDefault();
      (step === 'undo' ? undo : redo)(view);
      return true;
    },
  }),
);

/** The find keys of the shortcuts table, so a rebinding applies here too. */
function tableKeys(onSave: (() => void) | undefined): Extension {
  return EditorView.domEventHandlers({
    keydown: (event, view) => {
      const run = matches(event, 'save')
        ? onSave
        : matches(event, 'find')
          ? () => openSearchPanel(view)
          : undefined;
      if (!run && !findKey(view, event)) return false;
      event.preventDefault();
      run?.();
      return true;
    },
    // Dropped files are the app's (notebooks are copied in), not text to insert.
    drop: event => !!event.dataTransfer?.files.length,
  });
}

/** Text to read wraps whatever Wrap Code says: its paragraphs are often one line. */
const wrapsProse = (name: string): Extension =>
  /\.(md|markdown|txt|text|rst)$/i.test(name) ? EditorView.lineWrapping : [];

/** Mod-F and Mod-G come from the shortcuts table (`tableKeys`, `findKey`). */
const SEARCH_KEYS = searchKeymap.filter(k => !['Mod-f', 'Mod-g'].includes(k.key ?? ''));

/**
 * What Select All from a menu selected: only the lines in the page, for a
 * file longer than those. CodeMirror takes that for the whole file in Chrome
 * and on iOS, and by the same rule this does in WebKit on a Mac, where the
 * menu's command reaches the page and not a key.
 */
export function selectsAll(
  { from, to }: { from: number; to: number },
  shown: { from: number; to: number },
  length: number,
): boolean {
  if (from === to || (from === 0 && to === length)) return false;
  if (shown.from === 0 && shown.to === length) return false;
  const starts = from === 0 || from === shown.from || from === shown.from - 1;
  const ends = to === length || to === shown.to || to === shown.to + 1;
  return starts && ends;
}

const wholeSelectAll = EditorView.updateListener.of(({ view, transactions, selectionSet }) => {
  if (!selectionSet || transactions.at(-1)?.annotation(Transaction.userEvent) !== 'select') return;
  const { doc, selection } = view.state;
  if (!selectsAll(selection.main, view.viewport, doc.length)) return;
  view.dispatch({ selection: { anchor: 0, head: doc.length }, userEvent: 'select' });
});

/** The find panel's fields take what is typed: a Mac capitalized its first letter. */
const plainFindFields = EditorView.updateListener.of(({ view, state, startState }) => {
  if (!searchPanelOpen(state) || searchPanelOpen(startState)) return;
  for (const field of view.dom.querySelectorAll(
    '.cm-search input[main-field], .cm-search input[name=replace]',
  )) {
    field.setAttribute('autocapitalize', 'off');
    field.setAttribute('autocorrect', 'off');
    field.setAttribute('spellcheck', 'false');
  }
});

/**
 * The tap that gives the editor the focus on iOS. WebKit has put the cursor
 * where the tap was by the time of its click, but CodeMirror hears of that in
 * a later event. When its update for the new focus comes first, on a page
 * that is slow just then, it puts its own cursor back: the start of the file.
 * So take WebKit's cursor at the click. Later taps aren't touched.
 */
function firstTap(): Extension {
  let focusing = false;
  return EditorView.domEventObservers({
    touchstart: (_event, view) => {
      focusing = !view.hasFocus;
    },
    click: (_event, view) => {
      if (!focusing) return;
      focusing = false;
      const at = document.getSelection();
      if (!at?.isCollapsed || !at.focusNode || !view.contentDOM.contains(at.focusNode)) return;
      const head = view.posAtDOM(at.focusNode, at.focusOffset);
      const { main } = view.state.selection;
      if (main.empty && main.head === head) return;
      view.dispatch({ selection: { anchor: head }, userEvent: 'select.pointer' });
    },
  });
}

/** Puts the cursor at a place as a language server counts it, from zero, and shows it. */
export function showPosition(view: EditorView, at: { line: number; character: number }): void {
  const { doc } = view.state;
  const line = doc.line(Math.min(doc.lines, at.line + 1));
  const anchor = Math.min(line.to, line.from + at.character);
  view.dispatch({
    selection: { anchor },
    effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
  });
}

export function createFileEditor(parent: HTMLElement, options: FileEditorOptions): FileEditor {
  let name = options.name;
  let format = parse(options.text);
  let disposed = false;
  let loads = 0;
  /** A change made here, not by the person. */
  let replacing = false;

  const language = new Compartment();
  const label = new Compartment();
  const readOnly = new Compartment();
  const separator = new Compartment();
  const indent = new Compartment();
  const past = new Compartment();
  const prose = new Compartment();

  const labelled = () => EditorView.contentAttributes.of({ 'aria-label': name });
  const locked = (on: boolean) => [
    EditorState.readOnly.of(on),
    EditorView.editable.of(!on),
    // Still focusable, for its keys (Find References) and to be given the focus.
    on ? EditorView.contentAttributes.of({ tabindex: '0' }) : [],
  ];
  const separating = () => (format.mixed ? EditorState.lineSeparator.of('\n') : []);
  const indented = (text: string) => indentUnit.of(detectIndent(text, name));
  let told = '';
  const tellHistory = (state: EditorState) => {
    const canUndo = undoDepth(state) > 0;
    const canRedo = redoDepth(state) > 0;
    if (told === `${canUndo} ${canRedo}`) return;
    told = `${canUndo} ${canRedo}`;
    options.onHistory?.(canUndo, canRedo);
  };

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: Text.of(format.lines),
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        past.of(undoHistory()),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.tabSize.of(4),
        indent.of(indented(options.text)),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true }),
        jupyterTheme,
        wrapCode(),
        emmetKeys(),
        firstTap(),
        lateIOSKeys(),
        historyKeys,
        prose.of(wrapsProse(name)),
        tableKeys(options.onSave),
        // Tab indents; Escape then Tab leaves the editor (CodeMirror's own way).
        keymap.of([
          ...closeBracketsKeymap,
          // Before `defaultKeymap`'s Toggle Comment, which it leaves most lines to.
          { key: 'Mod-/', run: toggleCommentBesideQuotes },
          ...defaultKeymap,
          ...SEARCH_KEYS,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab,
          // The find panel isn't the content, which `tableKeys` listens to.
          { any: findKey, scope: 'search-panel' },
        ]),
        language.of([]),
        label.of(labelled()),
        readOnly.of(locked(!!options.readOnly)),
        separator.of(separating()),
        wholeSelectAll,
        plainFindFields,
        EditorView.updateListener.of(update => {
          if (update.docChanged && !replacing) options.onEdit?.();
          tellHistory(update.state);
        }),
      ],
    }),
  });

  /** Loads the language for the name; a file too long stays plain. */
  const highlight = () => {
    const load = ++loads;
    view.dispatch({ effects: language.reconfigure([]) });
    const spec = view.state.doc.length > MAX_HIGHLIGHTED_FILE_LENGTH ? null : languageForFile(name);
    if (!spec) return;
    void editorLanguages.getLanguage(spec).then(
      loaded => {
        if (disposed || load !== loads || !loaded?.support) return;
        view.dispatch({ effects: language.reconfigure(loaded.support) });
      },
      () => {
        // A language whose chunk can't be fetched leaves the text plain.
      },
    );
  };
  highlight();

  const text = () =>
    (format.bom ? '\uFEFF' : '') + view.state.doc.sliceString(0, view.state.doc.length, format.eol);

  return {
    view,
    text,
    setText(next) {
      if (next === text()) return;
      const before = view.state.doc.toString();
      format = parse(next);
      const after = format.lines.join('\n');
      const { ranges, mainIndex } = view.state.selection;
      const change = replacement(before, after);
      replacing = true;
      try {
        // The history goes first, so none of it maps onto the new text.
        view.dispatch({ effects: [past.reconfigure([]), separator.reconfigure(separating())] });
        const changes = view.state.changes({
          from: change.from,
          to: change.to,
          insert: Text.of(change.insert.split('\n')),
        });
        const carried = carry(view.state.doc, Text.of(format.lines), at => changes.mapPos(at, -1));
        view.dispatch({
          changes,
          // The line at the top stays at the top, though lines came in above it.
          effects: view.scrollSnapshot().map(changes),
          selection: EditorSelection.create(ranges.map(carried), mainIndex),
          annotations: Transaction.addToHistory.of(false),
        });
        view.dispatch({
          effects: [past.reconfigure(undoHistory()), indent.reconfigure(indented(next))],
        });
      } finally {
        replacing = false;
      }
    },
    setName(next) {
      if (next === name) return;
      name = next;
      view.dispatch({
        effects: [
          label.reconfigure(labelled()),
          indent.reconfigure(indented(text())),
          prose.reconfigure(wrapsProse(name)),
        ],
      });
      highlight();
    },
    setReadOnly(on) {
      view.dispatch({ effects: readOnly.reconfigure(locked(on)) });
    },
    focus: () => view.focus(),
    find: () => void openSearchPanel(view),
    findNext: () => void findNext(view),
    findPrevious: () => void findPrevious(view),
    undo: () => void undo(view),
    redo: () => void redo(view),
    revealCursor: () =>
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head) }),
    measure: () => view.requestMeasure(),
    dispose() {
      disposed = true;
      view.destroy();
    },
  };
}
