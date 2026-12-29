/**
 * The change from one text to another as small replacements, so that the
 * cursor, marks and folds stay with the text they were on: a formatter may
 * send the whole file back. Lines are compared first, then the characters
 * of each run of lines that differ. One bound covers that whole search; past
 * it, lines are paired ignoring the space around them.
 */
import type { ChangeSpec } from '@codemirror/state';

/** The work a search may do: Myers' steps, and the items found equal. */
const BUDGET = 3_000_000;

type Budget = { left: number };

/** `[fromA, toA, fromB, toB]`: the runs of `a` and `b` that differ, in order. */
type Hunk = [number, number, number, number];

/** Myers' diff; null when it would cost more than the budget has left. */
function diff(a: readonly string[], b: readonly string[], budget: Budget): Hunk[] | null {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (!n && !m) return [];
  if (!n || !m) return [[start, endA, start, endB]];
  // The search's steps grow with the square of its depth, and so does what
  // it keeps to find its way back.
  const max = Math.min(n + m, Math.ceil(Math.sqrt(2 * Math.max(0, budget.left))));
  /** For each depth, `v` as it was, over the diagonals `-depth..depth`. */
  const trace: Int32Array[] = [];
  const v = new Int32Array(2 * max + 3);
  const offset = max + 1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      const from = x;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++;
        y++;
      }
      budget.left -= 1 + x - from;
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m, start);
    }
    if (budget.left < 0) return null;
  }
  return null;
}

function backtrack(trace: Int32Array[], d: number, n: number, m: number, start: number): Hunk[] {
  const hunks: Hunk[] = [];
  let x = n;
  let y = m;
  for (let depth = d; depth > 0; depth--) {
    const v = trace[depth]!;
    const k = x - y;
    const down = k === -depth || (k !== depth && v[depth + k - 1]! < v[depth + k + 1]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = v[depth + prevK]!;
    const prevY = prevX - prevK;
    // The one step before the run of equal items that ends at (x, y).
    const stepX = down ? prevX : prevX + 1;
    const stepY = down ? prevY + 1 : prevY;
    const hunk: Hunk = [start + prevX, start + stepX, start + prevY, start + stepY];
    const after = hunks[0];
    if (after && after[0] === hunk[1] && after[2] === hunk[3]) {
      after[0] = hunk[0];
      after[2] = hunk[2];
    } else {
      hunks.unshift(hunk);
    }
    x = prevX;
    y = prevY;
  }
  return hunks;
}

/** The text in lines, each with its line break. */
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** Where each item of `items` starts in the text they join to, and its end. */
function starts(items: readonly string[]): number[] {
  const out = [0];
  for (const item of items) out.push(out.at(-1)! + item.length);
  return out;
}

/**
 * A lone `\r` as the space a server was sent for it (the same length), so
 * that one the server left is no difference and stays.
 */
const asSent = (text: string) => text.replace(/\r(?!\n)/g, ' ');

/** The two texts, as they are and as they are compared. */
interface Texts {
  after: string;
  a: string[];
  b: string[];
  atA: number[];
  atB: number[];
}

/** Line by line, then by character; null past the budget. */
function exact({ after, a, b, atA, atB }: Texts): ChangeSpec[] | null {
  const budget = { left: BUDGET };
  const hunks = diff(a, b, budget);
  if (!hunks) return null;
  const out: ChangeSpec[] = [];
  for (const [fromA, toA, fromB, toB] of hunks) {
    const offset = atA[fromA]!;
    // By code point, so no change splits one.
    const x = Array.from(a.slice(fromA, toA).join(''));
    const y = Array.from(b.slice(fromB, toB).join(''));
    const inner = diff(x, y, budget);
    if (!inner) return null;
    const inA = starts(x);
    const inB = starts(y);
    const old = x.join('');
    let done = 0;
    for (const [i, j, k, l] of inner) {
      let from = inA[i]!;
      let to = inA[j]!;
      let insert = after.slice(atB[fromB]! + inB[k]!, atB[fromB]! + inB[l]!);
      // Spaces go in at the start of the space they join, so that a cursor
      // on the word after it stays on the word, after them.
      if (from === to && /^[ \t]+$/.test(insert)) {
        while (from > done && old[from - 1] === insert.at(-1)) {
          insert = insert.at(-1)! + insert.slice(0, -1);
          from--;
        }
        to = from;
      }
      done = inA[j]!;
      out.push({ from: offset + from, to: offset + to, insert });
    }
  }
  return out;
}

const HIGH = /[\uD800-\uDBFF]/;
const LOW = /[\uDC00-\uDFFF]/;

/** The change from `x` at `offset` to `y`, of what lies between what they share. */
function between(x: string, y: string, raw: string, offset: number): ChangeSpec[] {
  if (x === y) return [];
  const shorter = Math.min(x.length, y.length);
  let head = 0;
  while (head < shorter && x[head] === y[head]) head++;
  if (head && HIGH.test(x[head - 1]!)) head--;
  let tail = 0;
  while (tail < shorter - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  if (tail && LOW.test(x[x.length - tail]!)) tail--;
  return [
    {
      from: offset + head,
      to: offset + x.length - tail,
      insert: raw.slice(head, -tail || undefined),
    },
  ];
}

/** One line's change to another: its indentation and the rest apart. */
function paired({ after, a, b, atA, atB }: Texts, i: number, j: number): ChangeSpec[] {
  const x = a[i]!;
  const y = b[j]!;
  const offset = atA[i]!;
  const raw = after.slice(atB[j]!, atB[j + 1]);
  const leadX = x.length - x.trimStart().length;
  const leadY = y.length - y.trimStart().length;
  if (!x.trim() || !y.trim()) return between(x, y, raw, offset);
  const indent =
    x.slice(0, leadX) === y.slice(0, leadY)
      ? []
      : [{ from: offset, to: offset + leadX, insert: raw.slice(0, leadY) }];
  return [...indent, ...between(x.slice(leadX), y.slice(leadY), raw.slice(leadY), offset + leadX)];
}

/**
 * Lines paired ignoring the space around them, as after a change of
 * indentation; a run of others line by line where the two have as many,
 * else whole. Null past the budget.
 */
function byLine(texts: Texts): ChangeSpec[] | null {
  const { after, a, b, atA, atB } = texts;
  const trimmed = (list: string[]) => list.map(line => line.trim());
  const hunks = diff(trimmed(a), trimmed(b), { left: BUDGET });
  if (!hunks) return null;
  const out: ChangeSpec[] = [];
  let i = 0;
  let j = 0;
  for (const [fromA, toA, fromB, toB] of [...hunks, [a.length, a.length, b.length, b.length]]) {
    while (i < fromA!) out.push(...paired(texts, i++, j++));
    if (toA! - fromA! === toB! - fromB!) {
      while (i < toA!) out.push(...paired(texts, i++, j++));
    } else {
      out.push({ from: atA[fromA!]!, to: atA[toA!]!, insert: after.slice(atB[fromB!], atB[toB!]) });
      i = toA!;
      j = toB!;
    }
  }
  return out;
}

/** The changes from `before` to `after`; null when they differ too much to say. */
export function minimalChanges(before: string, after: string): ChangeSpec[] | null {
  const a = lines(asSent(before));
  const b = lines(asSent(after));
  const texts = { after, a, b, atA: starts(a), atB: starts(b) };
  return exact(texts) ?? byLine(texts);
}

/** `after`, with `before`'s lone `\r`s where a space is at their line and column. */
export function keepReturns(before: string, after: string): string {
  if (!/\r(?!\n)/.test(before)) return after;
  const to = after.split('\n');
  const from = before.split('\n');
  from.forEach((line, n) => {
    for (const { index } of line.matchAll(/\r/g)) {
      // The `\r` of a `\r\n` ends its line and isn't alone.
      if (index === line.length - 1 && n < from.length - 1) continue;
      const at = to[n];
      if (at?.[index] === ' ') to[n] = `${at.slice(0, index)}\r${at.slice(index + 1)}`;
    }
  });
  return to.join('\n');
}

/** The offset in `after` of the line and column `offset` has in `before`, or the nearest there is. */
export function sameLineAndColumn(before: string, after: string, offset: number): number {
  const head = before.slice(0, offset);
  const column = offset - (head.lastIndexOf('\n') + 1);
  const to = after.split('\n');
  const line = Math.min(head.split('\n').length - 1, to.length - 1);
  const start = to.slice(0, line).reduce((at, text) => at + text.length + 1, 0);
  return start + Math.min(column, to[line]!.length);
}
