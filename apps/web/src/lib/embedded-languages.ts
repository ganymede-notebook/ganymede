import { LRLanguage, LanguageSupport } from '@codemirror/language';
import { cssLanguage } from '@codemirror/lang-css';
import { autoCloseTags, htmlLanguage } from '@codemirror/lang-html';
import { javascriptLanguage } from '@codemirror/lang-javascript';
import { EditorState, Prec } from '@codemirror/state';
import { parseMixed } from '@lezer/common';
import type { Parser, SyntaxNode, SyntaxNodeRef } from '@lezer/common';
import { pythonBuiltins } from './python-builtin';
import { duckdbSql } from './sql-highlight';

// Code written in another language inside a cell or file: SQL (#708), HTML
// and CSS (#1517). A rule per host language says which text is which; the
// wrap below parses it. Loaded on demand (see sql-languages.ts).

export type EmbeddedLanguage = 'sql' | 'html' | 'css' | 'javascript';

interface Range {
  from: number;
  to: number;
}

type Read = (from: number, to: number) => string;

export interface Embedded {
  language: EmbeddedLanguage;
  /** The embedded text, holes left out. */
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
function isClosed(node: SyntaxNode, quote: string, open: number, read: Read): boolean {
  return (
    !node.lastChild?.type.isError &&
    node.to - node.from >= open + quote.length &&
    read(node.to - quote.length, node.to) === quote
  );
}

/**
 * The text of a string's content, `from` to `to`, without the holes (children
 * named `hole`). Where a match of `skip` has a group, the match's first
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
    literal(start, Math.min(child.from, to));
    start = child.to;
  }
  literal(start, to);
  return out;
}

/** An escape that stands for its second character has a group. */
const JS_ESCAPES = /\\(?:([\\'"`$\r\n])|[^])/g;

function templateText(node: SyntaxNode, read: Read): Range[] {
  const end = isClosed(node, '`', 1, read) ? node.to - 1 : node.to;
  return textRanges(node, node.from + 1, end, 'Interpolation', JS_ESCAPES, read);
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
    return { language: TAGS[tag]!, ranges: templateText(template, read) };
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
  return { language: 'sql', ranges: templateText(first, read) };
};

/** The functions whose first argument is HTML or CSS, as `HTML(…)` and `display.HTML(…)`. */
const CALLS: Record<string, EmbeddedLanguage> = { HTML: 'html', html: 'html', css: 'css' };

/**
 * A `css` method is usually a selector's (`response.css("div.a")`), so only
 * these objects' `css` takes a style sheet.
 */
const CSS_OBJECTS = new Set(['IPython.display', 'display', 'ganymede']);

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

/** A Python string's content; f-strings' `{…}` are Python, `{{` and `}}` are braces. */
function pythonText(node: SyntaxNode, read: Read): Range[] {
  const opening = /^([a-z]*)("""|'''|"|')/i.exec(read(node.from, Math.min(node.to, node.from + 8)));
  if (!opening) return [];
  const [open, prefix, quote] = opening;
  const end = isClosed(node, quote!, open.length, read) ? node.to - quote!.length : node.to;
  const raw = /r/i.test(prefix!);
  const format = /f/i.test(prefix!);
  const skip = raw
    ? format
      ? /([{}])[{}]/g
      : null
    : format
      ? /\\(?:([\\'"\r\n])|[^{}])|([{}])[{}]/g
      : /\\(?:([\\'"\r\n])|[^])/g;
  return textRanges(node, node.from + open.length, end, 'FormatReplacement', skip, read);
}

/**
 * Python: the body of a `%%html` cell (and `%%javascript`, `%%css`, `%%sql`),
 * and a string passed first to `HTML`, `html` or `css`.
 */
export const pythonRule: EmbeddingRule = (ref, read) => {
  if (ref.type.isTop) {
    const match = MAGIC_LINE.exec(read(ref.from, Math.min(ref.to, ref.from + 1000)));
    if (!match || !Object.hasOwn(MAGICS, match[1]!)) return null;
    return {
      language: MAGICS[match[1]!]!,
      // From the newline that ends the line: in an indented or quoted
      // Markdown fence, what follows it isn't all the fence's code, and a
      // range that starts there is parsed out of place.
      ranges: [{ from: ref.from + match[0].length - 1, to: ref.to }],
    };
  }
  if (ref.name !== 'CallExpression') return null;
  const call = ref.node;
  const callee = call.firstChild;
  const name = lastName(callee, read);
  if (!name || !Object.hasOwn(CALLS, name)) return null;
  if (name === 'css' && callee?.name === 'MemberExpression') {
    const object = callee.firstChild!;
    if (!CSS_OBJECTS.has(read(object.from, object.to))) return null;
  }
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

/**
 * `support` with what `rule` finds parsed as its own language. A language has
 * one wrap, so every embedding of a host goes through its one rule.
 */
export function withEmbedded(support: LanguageSupport, rule: EmbeddingRule): LanguageSupport {
  const parsers: Record<EmbeddedLanguage, Parser> = {
    sql: duckdbSql().language.parser,
    // As in HTML files, with their `<style>`, `<script>` and attributes.
    html: htmlLanguage.parser,
    css: cssLanguage.parser,
    javascript: javascriptLanguage.parser,
  };
  const language = (support.language as LRLanguage).configure({
    wrap: parseMixed((node, input) => {
      const found = rule(node, (from, to) => input.read(from, to));
      const overlay = found?.ranges.filter(r => r.to > r.from);
      if (!found || !overlay?.length || overlay.length > MAX_EMBEDDED_RANGES) return null;
      return { parser: parsers[found.language], overlay };
    }),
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
  return new LanguageSupport(language, [own, hostBrackets, autoCloseTags]);
}
