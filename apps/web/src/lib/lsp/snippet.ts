/**
 * The protocol's snippet syntax (`textDocument/completion`,
 * `insertTextFormat: 2`): `$1`, `${1:default}`, `${1|one,two|}`, `$0` for
 * where the cursor ends, `$VARIABLE`, and `\$`, `\}` and `\\`.
 */

/** Text as it is, or a tab stop with what it holds to start with. */
type Part = string | { stop: number; value: string };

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
      // `${1}`, or a variable with a transform: up to the closing brace.
      while (at < source.length && source[at] !== '}') at++;
      at++;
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

/** The text the snippet inserts with nothing filled in. */
export const plainSnippet = (source: string): string => plain(parse(source).parts);

/** The snippet as CodeMirror's `snippet` takes one. */
export function codeMirrorSnippet(source: string): string {
  const escaped = (text: string) => text.replace(/[{}]/g, '\\$&');
  return parse(source)
    .parts.map(p => {
      if (typeof p === 'string') return escaped(p);
      // CodeMirror goes through the fields by number, and `$0` is the last.
      const stop = p.stop === 0 ? 9999 : p.stop;
      // A field's text can't hold a brace.
      if (!p.value) return `\${${stop}}`;
      return /[{}]/.test(p.value) ? `\${${stop}}${escaped(p.value)}` : `\${${stop}:${p.value}}`;
    })
    .join('');
}
