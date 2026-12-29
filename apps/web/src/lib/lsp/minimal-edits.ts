/**
 * The change from one text to another as small replacements, so that the
 * cursor, marks and folds stay with the text they were on: a formatter may
 * send the whole file back. Lines are compared first, then the characters
 * of each run of lines that differ.
 */
import type { ChangeSpec } from '@codemirror/state';

/** Past this many differences a run is replaced whole: Myers' search grows with their square. */
const MAX_DIFFERENCES = 2000;

/** `[fromA, toA, fromB, toB]`: the runs of `a` and `b` that differ, in order. */
type Hunk = [number, number, number, number];

/** Myers' diff; the whole of both as one run when they differ too much. */
function diff(a: readonly string[], b: readonly string[]): Hunk[] {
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
  const whole: Hunk[] = [[start, endA, start, endB]];
  if (!n || !m) return whole;
  const max = Math.min(n + m, MAX_DIFFERENCES);
  const trace: Int32Array[] = [];
  const v = new Int32Array(2 * max + 3);
  const offset = max + 1;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m, offset, start);
    }
  }
  return whole;
}

function backtrack(
  trace: Int32Array[],
  d: number,
  n: number,
  m: number,
  offset: number,
  start: number,
): Hunk[] {
  const hunks: Hunk[] = [];
  let x = n;
  let y = m;
  for (let depth = d; depth > 0; depth--) {
    const v = trace[depth]!;
    const k = x - y;
    const down = k === -depth || (k !== depth && v[offset + k - 1]! < v[offset + k + 1]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = v[offset + prevK]!;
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

export function minimalChanges(before: string, after: string): ChangeSpec[] {
  const a = lines(before);
  const b = lines(after);
  const atA = starts(a);
  const atB = starts(b);
  return diff(a, b).flatMap(([fromA, toA, fromB, toB]) => {
    const offset = atA[fromA]!;
    // By code point, so no change splits one.
    const x = Array.from(before.slice(offset, atA[toA]));
    const y = Array.from(after.slice(atB[fromB], atB[toB]));
    const inA = starts(x);
    return diff(x, y).map(([i, j, k, l]) => ({
      from: offset + inA[i]!,
      to: offset + inA[j]!,
      insert: y.slice(k, l).join(''),
    }));
  });
}
