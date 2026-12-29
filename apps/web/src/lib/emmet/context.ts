/**
 * What is written at a place in an editor, as far as Emmet cares (#1526):
 * HTML, CSS or JSX text, or nothing, by the syntax tree with embedded
 * languages resolved. Small and always loaded: it decides whether Tab may ask
 * Emmet (`tab.ts`); the library is in `expand.ts`, loaded on first need.
 */
import { ensureSyntaxTree, language, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';
import { PYTHON_OPENING } from '../host-strings';

/** The string of the host language that holds the text, when one does. */
export type HostString = {
  /** Where the string's content starts. */
  from: number;
  /** The holes in it, `${…}` or `{…}`: host code. */
  holes: readonly { from: number; to: number }[];
} & ({ kind: 'template' } | { kind: 'python'; quote: string; raw: boolean; format: boolean });

export type EmmetContext = {
  syntax: 'html' | 'jsx' | 'css';
  /**
   * `markup` and `declaration` are where Tab expands. In CSS a `value` or a
   * `selector` is left alone. `expression` is JSX where an element could be
   * written, which only the command expands: `a.b` there is code.
   */
  place: 'markup' | 'declaration' | 'value' | 'selector' | 'expression';
  /** No abbreviation starts before this. */
  from: number;
  host?: HostString;
  /** The quote of the HTML `style` attribute the CSS is in. */
  attributeQuote?: '"' | "'";
};

/** Long enough for any file the editor highlights, short enough for a keypress. */
const PARSE_MS = 50;

const treeFor = (state: EditorState, pos: number): Tree =>
  ensureSyntaxTree(state, pos, PARSE_MS) ?? syntaxTree(state);

/**
 * The node at `pos`, inside embedded languages. From the top each time:
 * `Tree.resolveInner` starts from the last node found, and from a string's
 * quote it doesn't find its way into the text embedded after it.
 */
const inner = (tree: Tree, pos: number, side: -1 | 1) => tree.topNode.resolveInner(pos, side);

function chain(node: SyntaxNode | null): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (; node; node = node.parent) out.push(node);
  return out;
}

/** The host string around `pos`, outside any of its holes. */
export function hostString(state: EditorState, tree: Tree, pos: number): HostString | undefined {
  for (let node: SyntaxNode | null = tree.resolve(pos, -1); node; node = node.parent) {
    const { name } = node;
    if (name === 'Interpolation' || name === 'FormatReplacement' || name === 'JSXElement') return;
    if (name !== 'TemplateString' && name !== 'String' && name !== 'FormatString') continue;
    const holes: { from: number; to: number }[] = [];
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === 'Interpolation' || child.name === 'FormatReplacement') {
        holes.push({ from: child.from, to: child.to });
      }
    }
    if (name === 'TemplateString') return { kind: 'template', from: node.from + 1, holes };
    const opening = PYTHON_OPENING.exec(
      state.sliceDoc(node.from, Math.min(node.to, node.from + 8)),
    );
    if (!opening) return;
    const [open, prefix, quote] = opening;
    return {
      kind: 'python',
      from: node.from + open.length,
      holes,
      quote: quote!,
      raw: /r/i.test(prefix!),
      format: /f/i.test(prefix!),
    };
  }
  return undefined;
}

/** Whether the editor's JavaScript reads JSX. */
function readsJsx(state: EditorState): boolean {
  const parser = (state.facet(language) as { parser?: { dialect?: { source?: unknown } } } | null)
    ?.parser;
  return /\bjsx\b/.test(String(parser?.dialect?.source ?? ''));
}

/** `pos`, or the nearest place before it that isn't space or a comment. */
function codeBefore(state: EditorState, tree: Tree, pos: number, floor: number): number {
  let at = pos;
  while (at > floor) {
    if (/\s/.test(state.sliceDoc(at - 1, at))) {
      at--;
      continue;
    }
    const comment = chain(inner(tree, at, -1)).find(n => n.name === 'Comment');
    if (!comment) break;
    at = comment.from;
  }
  return at;
}

/** Where `pos` is in a style sheet or a `style` attribute. */
function cssPlace(
  state: EditorState,
  tree: Tree,
  pos: number,
  nodes: readonly SyntaxNode[],
  region: SyntaxNode,
  host: HostString | undefined,
): EmmetContext['place'] {
  const line = state.doc.lineAt(pos);
  const floor = Math.max(region.from, host?.from ?? 0);
  // What is written back from the cursor to a space or a boundary.
  let start = pos;
  while (start > Math.max(line.from, floor) && !/[\s{};]/.test(state.sliceDoc(start - 1, start))) {
    start--;
  }
  const before = codeBefore(state, tree, start, floor);
  const attribute = region.name === 'Styles';
  if (before > floor) {
    const previous = state.sliceDoc(before - 1, before);
    // The `}` of a hole ends host code, not a rule.
    if (host?.holes.some(h => before > h.from && before <= h.to)) return 'value';
    if (previous === ':' || previous === ',') return previous === ':' ? 'value' : 'selector';
    if (!'{};'.includes(previous)) return 'selector';
  }
  // A selector with its `{` after the cursor.
  if (/^[^;}]*\{/.test(state.sliceDoc(pos, line.to))) return 'selector';
  if (attribute) return 'declaration';
  const blocks = nodes.filter(n => n.name === 'Block');
  if (!blocks.length) return 'selector';
  // Directly in `@media` and the like, rules are written, not declarations.
  const holder = blocks[0]!.parent?.name ?? '';
  const grouping = /^(Media|Supports)Statement$/.test(holder);
  // The typed word is itself a `RuleSet` to the parser: only one around the block counts.
  const inRule = nodes.slice(nodes.indexOf(blocks[0]!)).some(n => n.name === 'RuleSet');
  return grouping && !inRule ? 'selector' : 'declaration';
}

/** What is written just before `pos`; null when it isn't HTML, CSS or JSX. */
export function emmetContext(state: EditorState, pos: number): EmmetContext | null {
  const top = state.facet(language)?.name;
  // Markdown's HTML blocks parse as HTML, but the file is prose.
  if (!top || top === 'markdown') return null;
  const tree = treeFor(state, pos);
  const nodes = chain(inner(tree, pos, -1));
  const node = nodes[0]!;
  if (nodes.some(n => n.name === 'Comment' || n.name === 'StringLiteral')) return null;
  const line = state.doc.lineAt(pos);
  const host = hostString(state, tree, pos);
  const holeEnd = Math.max(0, ...(host?.holes.filter(h => h.to <= pos).map(h => h.to) ?? []));
  const from = Math.max(line.from, host?.from ?? 0, holeEnd);

  const region = nodes.find(n => n.name === 'StyleSheet' || n.name === 'Styles');
  if (region) {
    const quote = region.name === 'Styles' ? state.sliceDoc(region.from - 1, region.from) : '';
    return {
      syntax: 'css',
      place: cssPlace(state, tree, pos, nodes, region, host),
      from: Math.max(from, region.from),
      host,
      ...(quote === '"' || quote === "'" ? { attributeQuote: quote } : {}),
    };
  }
  if (node.name === 'Text' && nodes.some(n => n.name === 'Document')) {
    return { syntax: 'html', place: 'markup', from, host };
  }
  // JSX: text between tags, and the `}` that ends an abbreviation's `{…}`.
  const escape = nodes.find(n => n.name === 'JSXEscape');
  let text: SyntaxNode | null = node.name === 'JSXText' ? node : null;
  if (escape && escape.to === pos && escape.prevSibling?.name === 'JSXText') {
    if (escape.prevSibling.to === escape.from) text = escape;
  }
  if (text) {
    while (
      text.prevSibling &&
      /^JSX(Text|Escape)$/.test(text.prevSibling.name) &&
      text.prevSibling.to === text.from
    ) {
      text = text.prevSibling;
    }
    return { syntax: 'jsx', place: 'markup', from: Math.max(line.from, text.from) };
  }
  if (
    !escape &&
    readsJsx(state) &&
    !nodes.some(n => /^(String|TemplateString|LineComment|BlockComment|JSXOpenTag)$/.test(n.name))
  ) {
    return { syntax: 'jsx', place: 'expression', from: line.from };
  }
  return null;
}

/**
 * Whether `from` to `to` is markup that can be wrapped: the syntax it is
 * written in, with the host string holding it; null elsewhere.
 */
export function wrapContext(state: EditorState, from: number, to: number): EmmetContext | null {
  if (state.facet(language)?.name === 'markdown') return null;
  const tree = treeFor(state, to);
  /** `pos`, or past the hole of host code it is in: what is in one isn't looked at. */
  const outOfHole = (pos: number, side: -1 | 1) => {
    for (let n: SyntaxNode | null = tree.resolve(pos, side); n; n = n.parent) {
      if (n.name === 'Interpolation' || n.name === 'FormatReplacement') {
        return side === 1 ? n.to : n.from;
      }
    }
    return pos;
  };
  const at = (edge: number, side: -1 | 1) => {
    const pos = outOfHole(edge, side);
    const nodes = chain(inner(tree, pos, side));
    const tag = nodes.find(n =>
      /^(OpenTag|CloseTag|SelfClosingTag|JSX(Open|Close|SelfClosing)Tag)$/.test(n.name),
    );
    // Inside a tag, not at its edge.
    if (tag && (side === 1 ? tag.from !== pos : tag.to !== pos)) return null;
    for (const node of nodes) {
      if (
        /^(Comment|StyleSheet|Styles|AttributeValue|AttributeName|JSXAttribute|JSXEscape)$/.test(
          node.name,
        )
      ) {
        return null;
      }
      if (node.name === 'JSXElement') return { syntax: 'jsx' as const, pos };
      // lang-html's top; a `<script>`'s code is a Script inside it.
      if (node.name === 'Script' && nodes.some(n => n.name === 'Element')) return null;
      if (node.name === 'Document') return { syntax: 'html' as const, pos };
    }
    return null;
  };
  const start = at(from, 1);
  if (!start || at(to, -1)?.syntax !== start.syntax) return null;
  return {
    syntax: start.syntax,
    place: 'markup',
    from: state.doc.lineAt(from).from,
    host: start.syntax === 'html' ? hostString(state, tree, start.pos + 1) : undefined,
  };
}
