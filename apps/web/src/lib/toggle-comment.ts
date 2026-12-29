import { toggleComment } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  type EditorState,
  type Line,
  type SelectionRange,
} from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { NodeProp, type SyntaxNode } from '@lezer/common';

// Toggle Comment comments whole lines. On a line that starts inside embedded
// text (#1517) and also ends the host's string, `<!--` would go inside the
// string and `-->` after its quote, where no second Toggle Comment finds it.
// Such a line is only commented with the line the string starts on: then the
// comment holds all of the string.

const STRINGS = new Set(['TemplateString', 'String', 'FormatString']);

/** Whether another language is parsed over some of `string`. */
function isEmbedded(string: SyntaxNode): boolean {
  // Not the top node's: a `%%html` body has no quote that ends it.
  for (let node: SyntaxNode | null = string; node && !node.type.isTop; node = node.parent) {
    const overlay = node.tree?.prop(NodeProp.mounted)?.overlay;
    const at = node.from;
    if (overlay?.some(r => at + r.from < string.to && at + r.to > string.from)) return true;
  }
  return false;
}

/** Whether `line` ends an embedded string that starts before `start`. */
function endsEmbeddedString(state: EditorState, line: Line, start: number): boolean {
  // The stack has the host's nodes too, under the embedded language's.
  for (let at: ReturnType<typeof stackAt> | null = stackAt(state, line.from); at; at = at.next) {
    const { node } = at;
    if (!STRINGS.has(node.name) || node.from >= start || node.to > line.to) continue;
    if (/['"`]/.test(state.sliceDoc(node.to - 1, node.to)) && isEmbedded(node)) return true;
  }
  return false;
}

const stackAt = (state: EditorState, pos: number) => syntaxTree(state).resolveStack(pos, 1);

/**
 * `range` without the lines that end an embedded string started above it: null
 * if it has none of those, and else the runs of lines around them.
 */
function around(state: EditorState, range: SelectionRange): SelectionRange[] | null {
  const first = state.doc.lineAt(range.from).number;
  let last = state.doc.lineAt(range.to);
  // As `toggleComment`: a selection to the start of a line leaves that line out.
  if (last.number > first && last.from === range.to) last = state.doc.line(last.number - 1);
  const runs: { from: number; to: number }[] = [];
  let left = false;
  let open = false;
  for (let n = first; n <= last.number; n++) {
    const line = state.doc.line(n);
    if (endsEmbeddedString(state, line, open ? runs.at(-1)!.from : line.from)) {
      left = true;
      open = false;
    } else if (open) runs.at(-1)!.to = line.to;
    else {
      runs.push({ from: line.from, to: line.to });
      open = true;
    }
  }
  return left ? runs.map(r => EditorSelection.range(r.from, r.to)) : null;
}

/**
 * Toggle Comment where a selected line ends an embedded string started above
 * the selection: the other lines are toggled. False, for `toggleComment` to
 * run, where none does.
 */
export function toggleCommentBesideQuotes(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  let left = false;
  const ranges = state.selection.ranges.flatMap(range => {
    const rest = around(state, range);
    left ||= rest !== null;
    return rest ?? [range];
  });
  if (!left) return false;
  if (!ranges.length) return true;
  toggleComment({
    state: state.update({ selection: EditorSelection.create(ranges) }).state,
    dispatch: ({ changes }) =>
      view.dispatch({ changes, selection: state.selection.map(changes, 1), userEvent: 'input' }),
  });
  return true;
}
