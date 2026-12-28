/**
 * Python cells as a language server should read them. IPython's syntax
 * (`%magic`, `!command`, `%%cell` magics, `name?`) isn't Python, so it is
 * written over with Python of the same length, and what a server says
 * about it, or about what a notebook allows and a file doesn't, is dropped.
 */
import type { DiagnosticFacts, LanguageAdapter, MaskedCell } from './notebook-document';

/**
 * Cell magics whose body IPython expands `{name}` and `$name` in: it goes
 * to a shell (`%%sx`, `%%system`, `%%!`). Other bodies reach the magic as
 * they are written; only the magic's own line is expanded.
 */
const EXPANDED_BODY = new Set(['sx', 'system', '!']);
/** `{...}` and `$name`, as IPython's `var_expand` finds them. */
const EXPANSIONS = /\{[^{}]*\}|(?<!\$)\$[\p{ID_Continue}.]+/gu;
/** The first place `name` is a whole word in `text`, or -1. */
const wordIn = (text: string, name: string) =>
  text.search(
    new RegExp(
      `(?<!\\p{ID_Continue})${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{ID_Continue})`,
      'u',
    ),
  );
/** `text` with a leading magic's own name blanked: it is no variable. */
const withoutMagic = (text: string) =>
  text.replace(/^%{1,2}[\p{L}_][\p{L}\p{N}_]*/u, m => ' '.repeat(m.length));
/** Where an expansion in `text` names `name`, or -1. */
function expandedIn(text: string, name: string): number {
  // `{{` and `}}` are plain braces.
  for (const m of text.replace(/\{\{|\}\}/g, '  ').matchAll(EXPANSIONS)) {
    const at = wordIn(m[0], name);
    if (at >= 0) return m.index + at;
  }
  return -1;
}

/** `%%` magics whose body is Python that runs in the notebook. */
const PYTHON_BODY = new Set(['time', 'timeit', 'capture', 'prun']);
/** A line starting a block: what follows its `:` is not the cell's value. */
const COMPOUND = /^(async|def|class|if|elif|else|for|while|with|try|except|finally)\b/;
/** `match` and `case` start one only when the line ends in `:`; else they are names. */
const SOFT = /^(match|case)\b/;
const FUNCTION = /^(async\s+def|def|class)\b/;
/** The names IPython puts in every notebook, the last results and inputs among them. */
const IPYTHON = /^(display|get_ipython|exit|quit|In|Out|_{1,3}|_i{1,3}|_[io]h|_dh|_i?\d+)$/;
/** A string on one line. */
const STRING = String.raw`"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'`;
/** Text in an item's brackets that opens no other. Each part starts its own way, so none backtracks. */
const PLAIN = String.raw`[^\[\]"'\r\n]|${STRING}`;
/** `[...]`, holding strings and at most one level of brackets. */
const ITEM = String.raw`\[(?:${PLAIN}|\[(?:${PLAIN})*\])*\]`;
/** `name?`, `name??`, `?name`, `*wild*?`, `a.b[0].c?`. */
const HELP = new RegExp(
  String.raw`^(\?{1,2}\s*%{0,2}[\p{L}_*][\p{L}\p{N}_.*]*|%{0,2}[\p{L}_*][\p{L}\p{N}_.*]*(?:${ITEM}[\p{L}\p{N}_.*]*)*\?{1,2})$`,
  'u',
);
/** A name, attribute or item assigned to. */
const TARGET = String.raw`[\p{L}_][\p{L}\p{N}_.]*(?:${ITEM}[\p{L}\p{N}_.]*)*`;
/** `x = !command` and `a, b[0] = %magic`: the group is all before the `!` or `%`. */
const ASSIGNED = new RegExp(String.raw`^(\s*${TARGET}(?:\s*,\s*${TARGET})*\s*=\s*)[!%](?!=)`, 'u');

/** A logical line: its first character, and from where it is inside a `def` or `class`. */
interface Line {
  from: number;
  inside?: number;
}

/** `length` characters of Python that do nothing: a statement, or a value. */
function filler(length: number, value: boolean): string {
  // A comment alone would leave an indented body empty. A value is a name
  // nobody defines: its type is unknown, so no use of it is marked, and
  // "not defined" is on the masked text.
  const words = value ? ['_0', '0'] : ['...', '0'];
  const word = words.find(w => w.length <= length) ?? '';
  return word + '#'.repeat(length - word.length);
}

export function maskPython(source: string): MaskedCell {
  const out = source.split('');
  const masked: [number, number][] = [];
  const write = (from: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[from + i] = text[i]!;
  };
  /** Where the line at `from` ends, before its line break. */
  const lineEnd = (from: number) => {
    let end = from;
    while (end < source.length && source[end] !== '\n' && source[end] !== '\r') end++;
    return end;
  };
  const nextLine = (end: number) => end + (source.startsWith('\r\n', end) ? 2 : 1);
  const continued = (from: number, end: number) =>
    /(^|[^\\])(\\\\)*\\$/.test(source.slice(from, end));
  /**
   * Write over a command from `from` to the end of its line and the lines a
   * backslash continues it onto. Returns where the next line starts.
   */
  const command = (from: number, value: boolean): number => {
    let end = lineEnd(from);
    write(from, filler(end - from, value));
    let start = from;
    while (continued(start, end) && end < source.length) {
      start = nextLine(end);
      end = lineEnd(start);
      write(start, '#'.repeat(end - start));
    }
    masked.push([from, end]);
    return nextLine(end);
  };

  /** Whether the logical line at `from`, without its comment, ends in `:`. */
  const endsInColon = (from: number): boolean => {
    let quote = '';
    let depth = 0;
    let last = '';
    for (let i = from; i < source.length; i++) {
      const c = source[i]!;
      if (quote) {
        if (c === '\\') i++;
        else if (source.startsWith(quote, i)) {
          i += quote.length - 1;
          quote = '';
        }
      } else if (c === '#') {
        i = lineEnd(i) - 1;
      } else if (c === '"' || c === "'") {
        quote = source.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += quote.length - 1;
        last = c;
      } else if (c === '\\') {
        i = nextLine(i + 1) - 1;
      } else if (c === '\n' || c === '\r') {
        if (!depth) break;
      } else if (c !== ' ' && c !== '\t') {
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
        last = c;
      }
    }
    return last === ':';
  };
  /** Whether the statement at `from` starts a block. */
  const compound = (from: number) => {
    const text = source.slice(from);
    return SOFT.test(text) ? endsInColon(from) : COMPOUND.test(text);
  };

  const lines: Line[] = [];
  /** The indents of the `def`s and `class`es the scan is inside. */
  const blocks: number[] = [];
  /** Where the cell's last statement starts, when it is one whose value shows. */
  let last: number | undefined;
  let quote = '';
  let depth = 0;
  let joined = false;
  let start = 0;

  const first = source.search(/\S/);
  const magic = first >= 0 && /^%%(\w*)/.exec(source.slice(first));
  if (magic && /(^|[\r\n])$/.test(source.slice(0, first))) {
    if (!PYTHON_BODY.has(magic[1]!)) {
      for (let from = 0; from < source.length;) {
        const end = lineEnd(from);
        write(from, '#'.repeat(end - from));
        from = nextLine(end);
      }
      const header = lineEnd(first);
      const kind = /^%%(\w+|!)/.exec(source.slice(first))?.[1] ?? '';
      const uses = (name: string) => {
        const own = wordIn(withoutMagic(source.slice(first, header)), name);
        if (own >= 0) return first + own;
        const body = source.slice(header);
        // `%%debug` runs its body in the notebook.
        const at =
          kind === 'debug'
            ? wordIn(body, name)
            : EXPANDED_BODY.has(kind)
              ? expandedIn(body, name)
              : -1;
        return at >= 0 ? header + at : undefined;
      };
      return { text: out.join(''), ignores: () => true, masks: () => true, uses };
    }
    const end = lineEnd(first);
    // `%%capture out` defines `out`.
    const name = /^%%capture\s+(?:-\S+\s+)*([\p{L}_][\p{L}\p{N}_]*)\s*$/u.exec(
      source.slice(first, end),
    )?.[1];
    const assign = name && `${name}=`;
    write(
      first,
      assign && assign.length < end - first
        ? assign + filler(end - first - assign.length, true)
        : '#'.repeat(end - first),
    );
    masked.push([first, end]);
    start = nextLine(end);
  }

  while (start < source.length) {
    const end = lineEnd(start);
    const fresh = !quote && !depth && !joined;
    /** A `def` header whose `:` hasn't been seen yet. */
    let header: Line | undefined;
    let line = lines.at(-1);
    if (fresh) {
      const content = source.slice(start, end);
      const stripped = content.trimStart();
      if (!stripped || stripped.startsWith('#')) {
        start = nextLine(end);
        continue;
      }
      const indent = content.length - stripped.length;
      const from = start + indent;
      while (blocks.length && indent <= blocks.at(-1)!) blocks.pop();
      line = { from, inside: blocks.length ? from : undefined };
      lines.push(line);
      last = indent === 0 && !compound(from) ? from : undefined;
      if (FUNCTION.test(stripped)) {
        blocks.push(indent);
        header = line;
      }
      const timed = /^%time[ \t]+(?![-\s])/.exec(stripped);
      const assigned = ASSIGNED.exec(content);
      if (timed && !compound(from + timed[0].length)) {
        // The statement being timed still defines its names.
        write(from, '0;   ');
        masked.push([from, from + 5]);
      } else if (stripped.startsWith('%') || stripped.startsWith('!')) {
        start = command(from, false);
        continue;
      } else if (assigned) {
        const at = start + assigned[1]!.length;
        if (/^%time[ \t]+(?![-\s])/.test(source.slice(at, end))) {
          write(at, '     ');
          masked.push([at, at + 5]);
        } else {
          start = command(at, true);
          continue;
        }
      } else if (HELP.test(stripped.trimEnd())) {
        start = command(from, false);
        continue;
      }
    } else if (line && FUNCTION.test(source.slice(line.from)) && line.inside === undefined) {
      header = line;
    }
    joined = false;
    for (let i = start; i < end; i++) {
      const c = out[i]!;
      if (quote) {
        if (c === '\\') {
          if (i === end - 1) joined = true;
          i++;
        } else if (c === quote[0] && out.slice(i, i + quote.length).join('') === quote) {
          i += quote.length - 1;
          quote = '';
        }
        continue;
      }
      if (c === '#') break;
      if (c === '"' || c === "'") {
        quote = out[i + 1] === c && out[i + 2] === c ? c.repeat(3) : c;
        i += quote.length - 1;
      } else if (c === '(' || c === '[' || c === '{') {
        depth++;
      } else if (c === ')' || c === ']' || c === '}') {
        depth = Math.max(0, depth - 1);
      } else if (c === '\\' && i === end - 1) {
        joined = true;
      } else if (c === ':' && !depth && header) {
        header.inside = i;
        header = undefined;
      } else if (c === ';' && last !== undefined) {
        const rest = /^[ \t]*/.exec(source.slice(i + 1, end))![0].length;
        const next = i + 1 + rest;
        if (next < end && source[next] !== '#') last = next;
      }
    }
    // A string in one quote ends with its line.
    if (quote.length === 1 && !joined) quote = '';
    start = nextLine(end);
  }

  const topLevel = (at: number) => {
    const line = lines.filter(l => l.from <= at).at(-1);
    return line?.inside === undefined || at < line.inside;
  };
  /** Whether only imports and commands come before `at`, as at the top of a file. */
  const topOfCell = (at: number) =>
    lines.every(
      l =>
        l.from >= at ||
        masked.some(([from]) => from === l.from) ||
        /^(import|from)\b/.test(source.slice(l.from)),
    );

  return {
    text: out.join(''),
    masks: (from, to) => masked.some(([a, b]) => from < b && (from === to ? from >= a : to > a)),
    uses(name) {
      for (const [a, b] of masked) {
        const at = wordIn(withoutMagic(source.slice(a, b)), name);
        if (at >= 0) return a + at;
      }
      return undefined;
    },
    ignores(d: DiagnosticFacts, from: number, to: number): boolean {
      if (masked.some(([a, b]) => from >= a && to <= b)) return true;
      const code = String(d.code ?? '');
      // Top-level `await`, `async for` and `async with`.
      const awaits =
        code === 'PLE1142' ||
        (code === 'F704' && d.message.includes('await')) ||
        (/pyright/i.test(d.source ?? '') &&
          /"await" (is )?(not )?allowed|"async" not allowed/i.test(d.message));
      if (awaits) return topLevel(from);
      // The value on a cell's last line shows below it.
      if (['reportUnusedExpression', 'B018', 'B015', 'E703'].includes(code)) {
        return last !== undefined && from >= last;
      }
      if (code === 'reportUndefinedVariable' || code === 'F821') {
        return IPYTHON.test(source.slice(from, to));
      }
      // One the notebook assigns too, such as `_`, is "unbound" above that.
      // In a `def` that is a local, and a mistake.
      if (/^report(PossiblyUnbound|Unbound)/.test(code)) {
        return topLevel(from) && IPYTHON.test(source.slice(from, to));
      }
      // Imports at the top of a later cell are at the top of that cell.
      if (code === 'E402') return topOfCell(from);
      return false;
    },
  };
}

export const python: LanguageAdapter = { mask: maskPython };
