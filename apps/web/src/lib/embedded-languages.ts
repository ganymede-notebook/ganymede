import { LRLanguage, LanguageSupport, syntaxTree } from '@codemirror/language';
import { cssLanguage } from '@codemirror/lang-css';
import { autoCloseTags, htmlLanguage } from '@codemirror/lang-html';
import { javascriptLanguage } from '@codemirror/lang-javascript';
import { EditorState, Prec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { NodeProp, parseMixed, Parser } from '@lezer/common';
import type { Input, PartialParse, SyntaxNode, SyntaxNodeRef, TreeFragment } from '@lezer/common';
import { pythonBuiltins } from './python-builtin';
import { duckdbSql } from './sql-highlight';

// Code written in another language inside a cell or file: SQL (#708), HTML
// and CSS (#1517). A rule per host language says which text is which; the
// wrap below parses it. Loaded on demand (see sql-languages.ts).

export type EmbeddedLanguage = 'sql' | 'html' | 'css' | 'javascript';

interface Range {
  from: number;
  to: number;
  /** The last character is a hole's first, which the parser reads as `x`. */
  standIn?: boolean;
}

type Read = (from: number, to: number) => string;

export interface Embedded {
  language: EmbeddedLanguage;
  /** The embedded text, holes left out but for their stand-ins. */
  ranges: Range[];
}

/**
 * What a host language embeds at `node`, or null. A rule answers for the
 * outermost node its answer depends on (the call, not its string), so an
 * incremental parse that reuses the node's subtree never keeps a stale answer.
 */
export type EmbeddingRule = (node: SyntaxNodeRef, read: Read) => Embedded | null;

/** The identifier an expression ends in: `sql` for `sql`, `sql<Row>` and `a.b.sql`. */
function lastName(expr: SyntaxNode | null, read: Read): string | null {
  if (expr?.name === 'InstantiationExpression') expr = expr.firstChild;
  if (expr?.name === 'MemberExpression') expr = expr.lastChild;
  if (!expr || (expr.name !== 'VariableName' && expr.name !== 'PropertyName')) return null;
  return read(expr.from, expr.to);
}

/**
 * The first node at or before `node` that is not a comment: comments are
 * siblings in the tree, as in `query(\n  // note\n  `…`)` (#766).
 */
function beforeComments(node: SyntaxNode | null): SyntaxNode | null {
  while (node?.name === 'LineComment' || node?.name === 'BlockComment') node = node.prevSibling;
  return node;
}

/** Whether `node` is closed by `quote`, not cut off by the end of the line or cell. */
function isClosed(node: SyntaxNode, quote: string, read: Read): boolean {
  return !node.lastChild?.type.isError && read(node.to - quote.length, node.to) === quote;
}

/**
 * Whether the hole `from`–`to` stands where a whole declaration would, as a CSS
 * mixin does: alone on its line, and nothing around it says it is a value or a
 * selector. A stand-in there would join what the next line says.
 */
function isAlone(before: string, after: string): boolean {
  return (
    /(?:^|\n)[ \t]*$/.test(before) &&
    !/[:,=]\s*$/.test(before) &&
    /^[ \t]*;?[ \t]*(?:\r?\n|$)/.test(after) &&
    !/^\s*[{,]/.test(after)
  );
}

/**
 * The text of a string's content, `from` to `to`, without the holes (children
 * named `hole`). With `standIns`, a hole keeps its first character, for the
 * parser to read as a name: without it, what follows the hole is read as what
 * is missing (`href=${u} class="b"` makes `class` the value).
 *
 * Where a match of `skip` has a group, the match's first
 * character is left out too, so for quotes, backslashes and braces the
 * embedded parser reads what the program gets (`\"` is `"`, `{{` is `{`); a
 * match with none is only stepped over.
 */
function textRanges(
  node: SyntaxNode,
  from: number,
  to: number,
  hole: string,
  skip: RegExp | null,
  read: Read,
  standIns: boolean,
): Range[] {
  const out: Range[] = [];
  const add = (a: number, b: number) => {
    if (b > a) out.push({ from: a, to: b });
  };
  const literal = (a: number, b: number) => {
    if (b <= a) return;
    let start = a;
    for (const match of skip ? read(a, b).matchAll(skip) : []) {
      if (match[1] === undefined && match[2] === undefined) continue;
      add(start, a + match.index);
      start = a + match.index + 1;
    }
    add(start, b);
  };
  let start = from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== hole) continue;
    literal(start, child.from);
    start = child.to;
    const before = () => read(Math.max(from, child.from - 200), child.from);
    const after = () => read(child.to, Math.max(child.to, Math.min(to, child.to + 200)));
    if (!standIns || isAlone(before(), after())) continue;
    const last = out.at(-1);
    if (last?.to === child.from) {
      last.to++;
      last.standIn = true;
    } else out.push({ from: child.from, to: child.from + 1, standIn: true });
  }
  literal(start, to);
  return out;
}

/** An escape that stands for its second character has a group. */
const JS_ESCAPES = /\\(?:([\\'"`$\r\n])|[^])/g;

function templateText(node: SyntaxNode, language: EmbeddedLanguage, read: Read): Range[] {
  const end = isClosed(node, '`', read) ? node.to - 1 : node.to;
  // SQL has no structure a missing name would break.
  const standIns = language !== 'sql';
  return textRanges(node, node.from + 1, end, 'Interpolation', JS_ESCAPES, read, standIns);
}

/** The languages a template's tag names. */
const TAGS: Record<string, EmbeddedLanguage> = { sql: 'sql', html: 'html', css: 'css' };

/**
 * JavaScript and TypeScript: templates tagged `sql`, `html` or `css`
 * (`jupyter.sql`…``), and a template passed first to `jupyter.sql.query(…)`.
 */
export const javascriptRule: EmbeddingRule = (ref, read) => {
  if (ref.name === 'TaggedTemplateExpression') {
    const template = ref.node.lastChild;
    if (template?.name !== 'TemplateString') return null;
    const tag = lastName(beforeComments(template.prevSibling), read);
    if (!tag || !Object.hasOwn(TAGS, tag)) return null;
    const language = TAGS[tag]!;
    return { language, ranges: templateText(template, language, read) };
  }
  if (ref.name !== 'CallExpression') return null;
  const args = ref.node.lastChild;
  if (args?.name !== 'ArgList') return null;
  let first = args.firstChild?.nextSibling ?? null;
  while (first?.name === 'LineComment' || first?.name === 'BlockComment') first = first.nextSibling;
  if (first?.name !== 'TemplateString') return null;
  let callee = beforeComments(args.prevSibling);
  if (callee?.name === '?.') callee = beforeComments(callee.prevSibling); // `query?.(`
  if (callee?.name === 'InstantiationExpression') callee = callee.firstChild;
  if (callee?.name !== 'MemberExpression') return null;
  const method = callee.lastChild;
  if (method?.name !== 'PropertyName' || read(method.from, method.to) !== 'query') return null;
  if (lastName(callee.firstChild, read) !== 'sql') return null;
  return { language: 'sql', ranges: templateText(first, 'sql', read) };
};

/** The functions whose first argument is HTML or CSS, as `HTML(…)` and `display.HTML(…)`. */
const CALLS: Record<string, EmbeddedLanguage> = { HTML: 'html', html: 'html', css: 'css' };

/** Cell magics whose body is another language. */
const MAGICS: Record<string, EmbeddedLanguage> = {
  html: 'html',
  HTML: 'html',
  javascript: 'javascript',
  js: 'javascript',
  css: 'css',
  sql: 'sql',
};
/** A `%%magic` line that starts a cell, blank lines before it aside. */
const MAGIC_LINE = /^(?:[ \t]*\r?\n)*%%(\w+)(?=[ \t\r\n])[^\n]*\n/;

/** The language a cell's leading `%%magic` names, and where its line ends. */
function magic(text: string): { language: EmbeddedLanguage; end: number } | null {
  const match = MAGIC_LINE.exec(text);
  if (!match || !Object.hasOwn(MAGICS, match[1]!)) return null;
  return { language: MAGICS[match[1]!]!, end: match[0].length };
}

/** A Python string's content; f-strings' `{…}` are Python, `{{` and `}}` are braces. */
function pythonText(node: SyntaxNode, read: Read): Range[] {
  const opening = /^([a-z]*)("""|'''|"|')/i.exec(read(node.from, Math.min(node.to, node.from + 8)));
  if (!opening) return [];
  const [open, prefix, quote] = opening;
  const end = isClosed(node, quote!, read) ? node.to - quote!.length : node.to;
  const raw = /r/i.test(prefix!);
  const format = /f/i.test(prefix!);
  const skip = raw
    ? format
      ? /([{}])[{}]/g
      : null
    : format
      ? /\\(?:([\\'"\r\n])|[^{}])|([{}])[{}]/g
      : /\\(?:([\\'"\r\n])|[^])/g;
  const from = node.from + open.length;
  return textRanges(node, from, end, 'FormatReplacement', skip, read, true);
}

/**
 * Python: the body of a `%%html` cell (and `%%javascript`, `%%css`, `%%sql`),
 * and a string passed first to `HTML`, `html` or `css`.
 */
export const pythonRule: EmbeddingRule = (ref, read) => {
  if (ref.type.isTop) {
    const found = magic(read(ref.from, Math.min(ref.to, ref.from + 1000)));
    if (!found) return null;
    return {
      language: found.language,
      // From the newline that ends the line: in an indented or quoted
      // Markdown fence, what follows it isn't all the fence's code, and a
      // range that starts there is parsed out of place.
      ranges: [{ from: ref.from + found.end - 1, to: ref.to }],
    };
  }
  if (ref.name !== 'CallExpression') return null;
  const call = ref.node;
  const callee = call.firstChild;
  const name = lastName(callee, read);
  if (!name || !Object.hasOwn(CALLS, name)) return null;
  // A `css` method is a selector's (`response.css("div.a")`).
  if (name === 'css' && callee?.name === 'MemberExpression') return null;
  const args = call.lastChild;
  if (args?.name !== 'ArgList') return null;
  let first = args.firstChild?.nextSibling ?? null;
  while (first?.name === 'Comment') first = first.nextSibling;
  if (!first) return null;
  const parts: SyntaxNode[] = [];
  if (first.name === 'ContinuedString') {
    for (let part = first.firstChild; part; part = part.nextSibling) parts.push(part);
  } else parts.push(first);
  const ranges = parts
    .filter(part => part.name === 'String' || part.name === 'FormatString')
    .flatMap(part => pythonText(part, read));
  return { language: CALLS[name]!, ranges };
};

/**
 * Above this many ranges a text stays a string: a parse over an overlay takes
 * time with the square of its ranges, one more for each hole or escape.
 */
export const MAX_EMBEDDED_RANGES = 2500;

/** `base`, with the characters at `at` (in order) read as `x`. */
class StandInput implements Input {
  constructor(
    private base: Input,
    private at: number[],
  ) {}
  get length() {
    return this.base.length;
  }
  get lineChunks() {
    return this.base.lineChunks;
  }
  /** The index in `at` of the first position at or after `pos`. */
  private next(pos: number): number {
    let low = 0;
    let high = this.at.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.at[mid]! < pos) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  chunk(from: number): string {
    const text = this.base.chunk(from);
    // Cut short at a stand-in, so that nothing long is put back together.
    const at = this.at[this.next(from)];
    if (at === undefined || at >= from + text.length) return text;
    return at === from ? 'x' : text.slice(0, at - from);
  }
  read(from: number, to: number): string {
    let text = this.base.read(from, to);
    for (let i = this.next(from); i < this.at.length && this.at[i]! < to; i++) {
      const at = this.at[i]! - from;
      text = `${text.slice(0, at)}x${text.slice(at + 1)}`;
    }
    return text;
  }
}

/**
 * `inner`, reading the stand-ins of the holes as `x`. `standIns` has their
 * positions, by the input being parsed.
 */
export class StandInParser extends Parser {
  constructor(
    readonly inner: Parser,
    private standIns: WeakMap<Input, Set<number>>,
  ) {
    super();
  }
  createParse(
    input: Input,
    fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    const known = this.standIns.get(input);
    const at = ranges.map(r => r.to - 1).filter(pos => known?.has(pos));
    const read = at.length ? new StandInput(input, at) : input;
    return this.inner.startParse(read, fragments, ranges);
  }
}

const VOID_TAGS = new Set(
  'area base br col command embed frame hr img input keygen link menuitem meta param source track wbr'.split(
    ' ',
  ),
);

/**
 * `autoCloseTags` asks what language is before the `>` typed, and a hole's `}`
 * is the host's: this closes the tag that the `>` ends there.
 */
const closeAfterHole = EditorView.inputHandler.of((view, from, to, text, insertTransaction) => {
  const { state } = view;
  if (text !== '>' || from !== to || view.composing || state.readOnly) return false;
  if (state.selection.ranges.length > 1 || state.sliceDoc(from - 1, from) !== '}') return false;
  if (htmlLanguage.isActiveAt(state, from, -1)) return false;
  const base = insertTransaction();
  const end = syntaxTree(base.state).resolveInner(from + 1, -1);
  const open = end.name === 'EndTag' ? end.parent : null;
  const tag = open?.name === 'OpenTag' ? open.getChild('TagName') : null;
  if (!tag || open!.parent!.lastChild!.name === 'CloseTag') return false;
  // The name's end is where the text goes on, so it takes a whole hole in.
  const name = base.state.sliceDoc(tag.from, Math.min(tag.to, from)).trimEnd();
  if (VOID_TAGS.has(name)) return false;
  view.dispatch([
    base,
    base.state.update({
      changes: { from: from + 1, insert: `</${name}>` },
      userEvent: 'input.complete',
    }),
  ]);
  return true;
});

/**
 * `support` with what `rule` finds parsed as its own language. A language has
 * one wrap, so every embedding of a host goes through its one rule.
 */
export function withEmbedded(support: LanguageSupport, rule: EmbeddingRule): LanguageSupport {
  const standIns = new WeakMap<Input, Set<number>>();
  const parsers: Record<EmbeddedLanguage, Parser> = {
    sql: duckdbSql().language.parser,
    // As in HTML files, with their `<style>`, `<script>` and attributes.
    html: new StandInParser(htmlLanguage.parser, standIns),
    css: new StandInParser(cssLanguage.parser, standIns),
    javascript: javascriptLanguage.parser,
  };
  const mixed = parseMixed((node, input) => {
    const found = rule(node, (from, to) => input.read(from, to));
    const overlay = found?.ranges.filter(r => r.to > r.from);
    if (!found || !overlay?.length || overlay.length > MAX_EMBEDDED_RANGES) return null;
    for (const range of overlay) {
      if (!range.standIn) continue;
      const known = standIns.get(input) ?? new Set<number>();
      standIns.set(input, known.add(range.to - 1));
    }
    return { parser: parsers[found.language], overlay };
  });
  const language = (support.language as LRLanguage).configure({
    wrap: (parse, input, fragments, ranges) => {
      // Nothing inside a `%%html` body is looked at, so a tree from before the
      // magic line changed can't say what is in it: it isn't reused.
      if (rule === pythonRule) {
        const from = ranges[0]!.from;
        const head = input.read(from, Math.min(ranges.at(-1)!.to, from + 1000));
        const now = magic(head)?.language;
        const parser = now && parsers[now];
        fragments = fragments.filter(f => f.tree.prop(NodeProp.mounted)?.parser === parser);
      }
      return mixed(parse, input, fragments, ranges);
    },
  });
  // HTML and CSS name no brackets to close, so typing the quote that ends the
  // host's string would add one there, not step over it: the host's apply.
  const hostBrackets = Prec.lowest(
    EditorState.languageData.of(state =>
      state.facet((support.language as LRLanguage).data).flatMap(data => {
        const { closeBrackets } = data as { closeBrackets?: unknown };
        return closeBrackets ? [{ closeBrackets }] : [];
      }),
    ),
  );
  // `autoCloseTags` closes tags typed in embedded HTML, and does nothing elsewhere.
  // JupyterLab's Python support is its builtin marker alone, which walks the
  // whole of each embedded tree on every change: ours replaces it.
  const own = rule === pythonRule ? pythonBuiltins(language) : support.support;
  return new LanguageSupport(language, [own, hostBrackets, autoCloseTags, closeAfterHole]);
}
