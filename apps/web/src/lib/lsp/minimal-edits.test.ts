import { ChangeSet, Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { minimalChanges } from './minimal-edits';

const apply = (before: string, after: string) => {
  const changes = ChangeSet.of(minimalChanges(before, after), before.length);
  return { changes, text: changes.apply(Text.of(before.split('\n'))).toString() };
};

describe('minimalChanges', () => {
  it.each([
    ['', ''],
    ['', 'a\n'],
    ['a\n', ''],
    ['a\nb\nc\n', 'a\nB\nc\n'],
    ['a\nb\nc', 'c\nb\na'],
    ['x🌍y\n', 'x🌎y\n'],
    ['  a\n  b\n', 'a\nb\n'],
  ])('turns %j into %j', (before, after) => {
    expect(apply(before, after).text).toBe(after);
  });

  it('leaves what didn’t change where it was', () => {
    const before = 'def f( a ):\n  return a\n\nx=f(1)\n';
    const after = 'def f(a):\n    return a\n\n\nx = f(1)\n';
    const { changes, text } = apply(before, after);
    expect(text).toBe(after);
    for (const word of ['return', 'f(1', 'def']) {
      expect(changes.mapPos(before.indexOf(word), 1)).toBe(after.indexOf(word));
    }
  });

  it('replaces whole what differs past the search’s limit, and still arrives', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `a${i}\n`).join('');
    const after = Array.from({ length: 3000 }, (_, i) => `b${i}\n`).join('');
    expect(apply(before, after).text).toBe(after);
  });
});
