import { syntaxTree, type Language } from '@codemirror/language';
import { RangeSetBuilder, type EditorState } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view';
import type { ViewUpdate } from '@codemirror/view';

// Python's builtin names, marked `cm-builtin` as JupyterLab's `pythonBuiltin`
// marks them. Its plugin walks the whole of every embedded tree it meets, and
// asks the language at each node, on every change and scroll: with a large
// HTML string that is most of the time a keystroke takes (#1517). This one
// walks the host's nodes in view only.

/** JupyterLab's list (@jupyterlab/codemirror, BSD-3-Clause), which it doesn't export. */
const BUILTINS = new Set([
  'abs',
  'aiter',
  'all',
  'any',
  'anext',
  'ascii',
  'bin',
  'bool',
  'breakpoint',
  'bytearray',
  'bytes',
  'callable',
  'chr',
  'classmethod',
  'compile',
  'complex',
  'delattr',
  'dict',
  'dir',
  'divmod',
  'enumerate',
  'eval',
  'exec',
  'filter',
  'float',
  'format',
  'frozenset',
  'getattr',
  'globals',
  'hasattr',
  'hash',
  'help',
  'hex',
  'id',
  'input',
  'int',
  'isinstance',
  'issubclass',
  'iter',
  'len',
  'list',
  'locals',
  'map',
  'max',
  'memoryview',
  'min',
  'next',
  'object',
  'oct',
  'open',
  'ord',
  'pow',
  'print',
  'property',
  'range',
  'repr',
  'reversed',
  'round',
  'set',
  'setattr',
  'slice',
  'sorted',
  'staticmethod',
  'str',
  'sum',
  'super',
  'tuple',
  'type',
  'vars',
  'zip',
  '__import__',
]);

const mark = Decoration.mark({ class: 'cm-builtin' });

/** The marks for `ranges`; `visit` sees each node walked. */
export function builtinMarks(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
  python: Language,
  visit?: () => void,
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of ranges) {
    // An embedded tree is an overlay, which `iterate` doesn't enter: only the
    // host's nodes are walked, an f-string's holes among them.
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        visit?.();
        if (node.name !== 'VariableName') return;
        if (!BUILTINS.has(state.sliceDoc(node.from, node.to))) return;
        // Embedded text is in the host's tree too, as the strings and, in a
        // `%%html` cell, as whatever Python's parser made of the body.
        if (python.isActiveAt(state, node.from + 1)) builder.add(node.from, node.to, mark);
      },
    });
  }
  return builder.finish();
}

/** The extension that marks builtins in an editor of `python`. */
export function pythonBuiltins(python: Language) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private decoratedTo: number;

      constructor(view: EditorView) {
        this.decorations = builtinMarks(view.state, view.visibleRanges, python);
        this.decoratedTo = view.viewport.to;
      }

      update(update: ViewUpdate) {
        const tree = syntaxTree(update.state);
        const { viewport } = update.view;
        const decoratedTo = update.changes.mapPos(this.decoratedTo, 1);
        // A parse that hasn't reached the view yet: the old marks, moved.
        if (tree.length < viewport.to && decoratedTo >= viewport.to) {
          this.decorations = this.decorations.map(update.changes);
          this.decoratedTo = decoratedTo;
        } else if (tree !== syntaxTree(update.startState) || update.viewportChanged) {
          this.decorations = builtinMarks(update.state, update.view.visibleRanges, python);
          this.decoratedTo = viewport.to;
        }
      }
    },
    { decorations: plugin => plugin.decorations },
  );
}
