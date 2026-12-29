/**
 * Emmet's abbreviations read at a place in an editor and expanded (#1526),
 * with the `emmet` library: loaded on first need (`tab.ts`). What is written
 * goes through the host string's escaping, and its tab stops are CodeMirror's.
 */
import type { EditorState } from '@codemirror/state';
import { indentUnit } from '@codemirror/language';
import expandAbbreviation, { extract, parseStylesheet, resolveConfig } from 'emmet';
import { pythonEscapes, JS_ESCAPES } from '../host-strings';
import { codeMirrorSnippet } from '../lsp/snippet';
import type { EmmetContext, HostString } from './context';

export type Expansion = {
  from: number;
  to: number;
  /** For CodeMirror's `snippet`. */
  template: string;
};

/** HTML's elements, and SVG's commonest: a bare word is one of these or a snippet. */
const TAGS = new Set(
  (
    'a abbr address area article aside audio b base bdi bdo blockquote body br button canvas ' +
    'caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed ' +
    'fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i ' +
    'iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript ' +
    'object ol optgroup option output p param picture pre progress q rp rt ruby s samp script ' +
    'search section select slot small source span strong style sub summary sup svg table tbody ' +
    'td template textarea tfoot th thead time title tr track u ul var video wbr ' +
    'circle defs ellipse g line path polygon polyline rect stop symbol text tspan use'
  ).split(' '),
);

let snippetNames: Set<string> | undefined;
const known = (name: string) => {
  snippetNames ??= new Set(Object.keys(resolveConfig().snippets));
  return TAGS.has(name) || snippetNames.has(name) || /^lorem\d*$/.test(name);
};

/**
 * Whether text that Emmet can read is meant as an abbreviation, and not
 * prose or code: a tag or snippet, or one with Emmet's operators.
 */
export function meantAsMarkup(abbreviation: string): boolean {
  // Punctuation at the end is a sentence's.
  if (abbreviation !== '!' && /[.,:;?!+>^#*=&\\-]$/.test(abbreviation)) return false;
  const body = abbreviation.replace(/^\(+/, '');
  // `.card` and `#main` have no name; `#12` and `[1]` are not them.
  if (/^[.#][A-Za-z_-]/.test(body)) return true;
  const name = /^(?:!+|[A-Za-z][\w:-]*)/.exec(body)?.[0];
  if (!name) return false;
  if (known(name)) return true;
  // Operators no sentence has; a custom element with more to it.
  return />|\*\d/.test(body) || (name.includes('-') && /[.#[{]/.test(body));
}

let propertyNames: Set<string> | undefined;

/**
 * Whether text is meant as a style sheet's abbreviation: every part of it
 * one of Emmet's CSS snippets, and not a declaration or selector already.
 */
export function meantAsStyle(abbreviation: string): boolean {
  if (/[.,=&]$/.test(abbreviation) || /^[^\w@!-]/.test(abbreviation)) return false;
  // A nested rule's selector.
  if (
    /::|:(hover|focus|active|visited|first|last|nth|not|before|after|checked|disabled)/.test(
      abbreviation,
    )
  ) {
    return false;
  }
  const config = resolveConfig({
    type: 'stylesheet',
    options: { 'stylesheet.fuzzySearchMinScore': 0.3, 'stylesheet.strictMatch': true },
  });
  // A property written out in full is one too.
  propertyNames ??= new Set(Object.values(config.snippets).map(v => v.split(':')[0]!));
  if (propertyNames.has(abbreviation)) return true;
  let nodes: { name?: string; snippet?: unknown }[];
  try {
    nodes = parseStylesheet(abbreviation, config);
  } catch {
    return false;
  }
  if (nodes.length < abbreviation.split('+').length || nodes.some(n => !n.snippet)) return false;
  // `color:red` is written out already.
  const written = /^([a-z-]+):/.exec(abbreviation)?.[1];
  return !written || nodes[0]!.name !== written;
}

/** Text as the program gets it, and where each of its characters starts in the source. */
function decode(source: string, host: HostString | undefined) {
  const skip = !host
    ? null
    : host.kind === 'template'
      ? JS_ESCAPES
      : pythonEscapes(host.raw, host.format);
  const dropped = new Set<number>();
  for (const match of skip ? source.matchAll(skip) : []) {
    if (match[1] !== undefined || match[2] !== undefined) dropped.add(match.index);
  }
  let text = '';
  const at: number[] = [];
  let start: number | undefined;
  for (let i = 0; i < source.length; i++) {
    if (dropped.has(i)) {
      start = i;
      continue;
    }
    at.push(start ?? i);
    start = undefined;
    text += source[i]!;
  }
  at.push(source.length);
  return { text, at };
}

/** Whether the string can hold a line break. */
const multiline = (host: HostString | undefined) =>
  host?.kind !== 'python' || host.quote.length === 3;

/** Generated text as it is written inside the host string. */
export function encode(text: string, host: HostString | undefined): string {
  if (!host) return text;
  if (host.kind === 'template') {
    return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  }
  const { quote, raw, format } = host;
  let out = text;
  if (!raw) out = out.replace(/\\/g, '\\\\');
  if (quote.length === 1) {
    // A raw string has no escape for its own quote: the other one is used.
    out = out.replaceAll(quote, raw ? (quote === '"' ? "'" : '"') : `\\${quote}`);
  } else {
    out = out.replaceAll(quote, `\\${quote[0]}\\${quote[0]}\\${quote[0]}`);
  }
  if (format) out = out.replace(/[{}]/g, '$&$&');
  return out;
}

/** Marks in Emmet's output, from the private use area: nobody types them. */
const FIELD = '\uE000';
const LINE = '\uE001';
const snippetText = (text: string) => text.replace(/[\\$}]/g, '\\$&');

function generate(
  abbreviation: string,
  ctx: EmmetContext,
  state: EditorState,
  text?: string[],
): string | null {
  const css = ctx.syntax === 'css';
  const lines = multiline(ctx.host) && !ctx.attributeQuote;
  const quote = ctx.host?.kind === 'python' && ctx.host.quote === '"' ? 'single' : 'double';
  let out: string;
  try {
    out = expandAbbreviation(abbreviation, {
      type: css ? 'stylesheet' : 'markup',
      syntax: css ? 'css' : ctx.syntax,
      maxRepeat: 1000,
      ...(text ? { text } : {}),
      options: {
        // CodeMirror's snippets turn tabs into the editor's indentation.
        'output.indent': state.facet(indentUnit) ? '\t' : '',
        // Some CSS snippets leave a field written inside a placeholder.
        'output.field': (_index, placeholder) =>
          `${FIELD}${(placeholder ?? '').replace(/\$\{\d+\}/g, '')}${FIELD}`,
        'output.format': css || lines,
        'output.attributeQuotes': quote,
        ...(ctx.syntax === 'jsx' ? { 'output.selfClosingStyle': 'xhtml' as const } : {}),
        ...(css ? { 'stylesheet.fuzzySearchMinScore': 0.3 } : {}),
      },
    });
  } catch {
    return null;
  }
  // JSX has no comment or doctype written so.
  if (ctx.syntax === 'jsx' && out.includes('<!')) return null;
  if (!lines) out = out.replace(/\n\t*/g, css ? ' ' : '');
  // A `style` attribute's own quote would end it.
  const own = ctx.attributeQuote;
  if (css && own) {
    out = out.replaceAll(own, own === '"' ? "'" : '"');
    // A raw one-line string whose quote is the other one leaves neither: it
    // has no escape, and `encode` would write the attribute's own again.
    const { host } = ctx;
    const taken = host?.kind === 'python' && host.raw && host.quote.length === 1;
    if (taken && /["']/.test(out)) return null;
  }
  return out || null;
}

/** Emmet's output as a CodeMirror snippet, each field on its own. */
function template(out: string, host: HostString | undefined): string {
  let field = 0;
  const lsp = out
    .split(FIELD)
    .map((part, i) => {
      const written = snippetText(encode(part, host));
      if (i % 2 === 0) return written;
      field++;
      return written ? `\${${field}:${written}}` : `\${${field}}`;
    })
    .join('');
  return codeMirrorSnippet(lsp);
}

/**
 * The closing brackets after the cursor that an open one before it wants. In
 * CSS only one the abbreviation itself opened: a rule's `}` is not its.
 */
function closers(before: string, after: string): string {
  const open: string[] = [];
  const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  for (const c of before) {
    if (pairs[c]) open.push(pairs[c]);
    else if (c === open.at(-1)) open.pop();
  }
  let taken = 0;
  while (open.length && after[taken] === open.at(-1)) {
    open.pop();
    taken++;
  }
  return after.slice(0, taken);
}

/** Whether `before` ends in a template language's `{{ … }}` or `{% … %}`, which HTML and CSS don't know. */
const inExpression = (before: string) =>
  Math.max(before.lastIndexOf('{{'), before.lastIndexOf('{%')) >
  Math.max(before.lastIndexOf('}}'), before.lastIndexOf('%}'));

/** The abbreviation before `pos` expanded, or null when there is none. */
export function expandAt(state: EditorState, pos: number, ctx: EmmetContext): Expansion | null {
  if (ctx.place === 'value' || ctx.place === 'selector') return null;
  const css = ctx.syntax === 'css';
  const line = state.doc.lineAt(pos);
  const before = decode(state.sliceDoc(ctx.from, pos), ctx.host);
  const after = decode(state.sliceDoc(pos, line.to), ctx.host);
  let start = 0;
  if (css) {
    // Step by step: a pattern tried from each place is slow on a long data URL.
    start = before.text.length;
    while (start > 0 && !/[\s{};]/.test(before.text[start - 1]!)) start--;
  }
  const own = before.text.slice(start);
  const close = closers(own, after.text);
  const found = extract(before.text + close, before.text.length + close.length, {
    type: css ? 'stylesheet' : 'markup',
    lookAhead: false,
  });
  if (!found) return null;
  const { abbreviation, location } = found;
  // A tag, an entity or an escape isn't an abbreviation.
  if (/[<&]\/?$/.test(before.text.slice(0, location))) return null;
  if (ctx.syntax !== 'jsx' && inExpression(before.text.slice(0, location))) return null;
  const from = ctx.from + before.at[location]!;
  const to = pos + after.at[close.length]!;
  // The host's escapes beyond quotes and `$` mean something else here.
  if (ctx.host && /\\(?![\\'"`$])/.test(state.sliceDoc(from, to))) return null;
  if (!(css ? meantAsStyle(abbreviation) : meantAsMarkup(abbreviation))) return null;
  const out = generate(abbreviation, ctx, state);
  // Emmet gives back what it can't read.
  return out === null || out === abbreviation
    ? null
    : { from, to, template: template(out, ctx.host) };
}

/** The lines from `from` to `to` wrapped with the abbreviation; null when it can't be read. */
export function wrapWith(
  state: EditorState,
  from: number,
  to: number,
  ctx: EmmetContext,
  abbreviation: string,
): Expansion | null {
  const first = state.doc.lineAt(from);
  const indent = /^\s*/.exec(first.text)![0];
  const lines = state
    .sliceDoc(from, to)
    .split('\n')
    .map((l, i) => (i && l.startsWith(indent) ? l.slice(indent.length) : l));
  // Emmet sees stand-ins: the lines are written already, escapes and holes too.
  const out = generate(
    abbreviation,
    ctx,
    state,
    lines.map((_, i) => `${LINE}${i}${LINE}`),
  );
  if (out === null) return null;
  const marks = new RegExp(`${LINE}(\\d+)${LINE}`, 'g');
  if (!out.match(marks)) return null;
  // The stand-ins go back as the lines, past the host's encoding of the rest.
  const snippet = template(out, ctx.host).replace(marks, (_, i) =>
    Array.from(lines[Number(i)]!, c => (c === '{' || c === '}' ? `\\${c}` : c)).join(''),
  );
  return { from, to, template: snippet };
}
