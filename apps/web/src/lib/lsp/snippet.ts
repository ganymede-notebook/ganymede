/**
 * The protocol's snippet syntax (`textDocument/completion`,
 * `insertTextFormat: 2`): `$1`, `${1:default}`, `${1|one,two|}`, `$0` for
 * where the cursor ends, `$VARIABLE`, and `\$`, `\}` and `\\`.
 */

/** Text as it is, or a tab stop with what it holds to start with. */
type Part = string | { stop: number; value: string };

/**
 * Past the `}` that closes `${1/regex/format/options}`, `at` on its first
 * `/`: the format may hold `${1:/upcase}`, with braces and a `/` of its own.
 */
function afterTransform(source: string, at: number): number {
  let slashes = 0;
  let depth = 0;
  for (let i = at; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') i++;
    else if (slashes === 3 && c === '}') return i + 1;
    else if (slashes === 2 && c === '$' && source[i + 1] === '{') depth++;
    else if (depth && c === '}') depth--;
    else if (c === '/' && !depth) slashes++;
  }
  return source.length;
}

/** A variable's default, or a nested tab stop, is taken as its plain text. */
function parse(source: string, from = 0, nested = false): { parts: Part[]; end: number } {
  const parts: Part[] = [];
  let text = '';
  const flush = () => {
    if (text) parts.push(text);
    text = '';
  };
  let i = from;
  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '\\' && next !== undefined && '$}\\,|'.includes(next)) {
      text += next;
      i += 2;
      continue;
    }
    if (c === '}' && nested) break;
    if (c !== '$') {
      text += c;
      i++;
      continue;
    }
    const bare = /^\$(?:(\d+)|([_a-zA-Z]\w*))/.exec(source.slice(i));
    if (bare) {
      flush();
      if (bare[1] !== undefined) parts.push({ stop: Number(bare[1]), value: '' });
      i += bare[0].length;
      continue;
    }
    const braced = /^\$\{(?:(\d+)|([_a-zA-Z]\w*))/.exec(source.slice(i));
    if (!braced) {
      text += c;
      i++;
      continue;
    }
    let at = i + braced[0].length;
    let value = '';
    const choices = /^\|((?:\\.|[^\\|])*)\|\}/.exec(source.slice(at));
    if (choices) {
      value = /^(?:\\.|[^\\,])*/.exec(choices[1]!)![0].replace(/\\(.)/g, '$1');
      at += choices[0].length;
    } else if (source[at] === ':') {
      const inner = parse(source, at + 1, true);
      value = plain(inner.parts);
      at = inner.end + 1;
    } else {
      // `${1}`, or one with a transform: past its closing brace.
      at = source[at] === '/' ? afterTransform(source, at) : source.indexOf('}', at) + 1;
      if (!at) at = source.length;
    }
    flush();
    if (braced[1] !== undefined) parts.push({ stop: Number(braced[1]), value });
    else if (value) parts.push(value);
    i = at;
  }
  flush();
  return { parts, end: i };
}

const plain = (parts: Part[]) => parts.map(p => (typeof p === 'string' ? p : p.value)).join('');

/** The snippet's parts, a repeated stop holding its first value wherever it is. */
function stops(source: string): Part[] {
  const { parts } = parse(source);
  const values = new Map<number, string>();
  for (const p of parts) {
    if (typeof p !== 'string' && p.value && !values.has(p.stop)) values.set(p.stop, p.value);
  }
  return parts.map(p =>
    typeof p === 'string' ? p : { stop: p.stop, value: values.get(p.stop) ?? '' },
  );
}

/** The text the snippet inserts with nothing filled in. */
export const plainSnippet = (source: string): string => plain(stops(source));

const QUOTES = new Set(['"', "'", '`']);
const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** Whether a `quote` that isn't escaped is in `text` from `from` on. */
function closes(text: string, quote: string, from: number): boolean {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return true;
  }
  return false;
}

/** A Rust lifetime, `<'a` or `&'a`: its quote opens nothing. */
const lifetime = (text: string, at: number) =>
  /[<&]$/.test(text.slice(0, at)) && /^'\w+(?!['\w])/.test(text.slice(at));

/**
 * What closes the brackets and quotes open after `before`, the innermost
 * first. A quote the whole snippet never closes is taken as text, so that
 * the brackets after it still count.
 */
function unclosed(before: string, whole: string): string[] {
  const open: string[] = [];
  for (let i = 0; i < before.length; i++) {
    const c = before[i]!;
    const last = open.at(-1);
    if (last && QUOTES.has(last)) {
      if (c === '\\') i++;
      else if (c === last) open.pop();
    } else if (QUOTES.has(c)) {
      if (closes(whole, c, i + 1) && !lifetime(whole, i)) open.push(c);
    } else if (CLOSERS[c]) open.push(CLOSERS[c]);
    else if (c === last) open.pop();
  }
  return open.reverse();
}

/**
 * The snippet for an editor with no fields to fill, a cell's: cut at its
 * first stop, with what closes the brackets and quotes open there, and the
 * cursor between. `push(${1:value})$0` is `push()`. A snippet that starts
 * with its stop has nothing to cut to, and goes in as its plain text.
 */
export function cutSnippet(source: string): { text: string; caret: number } {
  const parts = stops(source);
  const at = parts.findIndex(p => typeof p !== 'string');
  const before = at < 0 ? '' : plain(parts.slice(0, at));
  if (!before) {
    const text = plain(parts);
    return { text, caret: text.length };
  }
  // Only those the snippet closes itself: a Rust lifetime opens no quote.
  const rest = plain(parts.slice(at));
  let found = 0;
  const closing = unclosed(before, before + rest).filter(closer => {
    const next = rest.indexOf(closer, found);
    if (next < 0) return false;
    found = next + 1;
    return true;
  });
  return { text: before + closing.join(''), caret: before.length };
}

/** The snippet as CodeMirror's `snippet` takes one. */
export function codeMirrorSnippet(source: string): string {
  // CodeMirror reads `\{` and `\}` as braces and every other backslash as
  // itself, so a backslash of the snippet's must not be escaped.
  const braces: Record<string, string> = { '{': '\\{', '}': '\\}' };
  const escaped = (text: string) => Array.from(text, c => braces[c] ?? c).join('');
  const parts = stops(source);
  const template = parts
    .map(p => {
      if (typeof p === 'string') return escaped(p);
      // CodeMirror goes through the fields by number, and `$0` is the last.
      const stop = p.stop === 0 ? 9999 : p.stop;
      // A field's text can't hold a brace or a line break.
      if (!p.value) return `\${${stop}}`;
      return /[{}\r\n]/.test(p.value) ? `\${${stop}}${escaped(p.value)}` : `\${${stop}:${p.value}}`;
    })
    .join('');
  // CodeMirror places the cursor only at a field: with none, after the text.
  return parts.some(p => typeof p !== 'string') ? template : `${template}\${9999}`;
}
