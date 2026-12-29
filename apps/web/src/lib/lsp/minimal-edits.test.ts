import { ChangeSet, Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { keepReturns, minimalChanges, sameLineAndColumn } from './minimal-edits';

const apply = (before: string, after: string) => {
  const changes = ChangeSet.of(minimalChanges(before, after)!, before.length);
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

  const numbered = (count: number, line: (i: number) => string) =>
    Array.from({ length: count }, (_, i) => line(i)).join('');

  it.each([500, 1200, 3000])('follows %d lines indented anew', count => {
    const before = numbered(count, i => `  a${i} = ${i}\n`);
    const after = numbered(count, i => `    a${i} = ${i}\n`);
    const { changes, text } = apply(before, after);
    expect(text).toBe(after);
    const at = count - 100;
    expect(changes.mapPos(before.indexOf(`a${at} =`), -1)).toBe(after.indexOf(`a${at} =`));
  });

  it('pairs lines past the bound, keeping the others’ places', () => {
    // Every other line rewritten, and every line indented anew.
    const line = (indent: string, word: string) => (i: number) =>
      `${indent}${i % 2 ? `keep${i}` : `${word}${i} ${word.repeat(40)}`}\n`;
    const before = numbered(1200, line('  ', 'x'));
    const after = numbered(1200, line('    ', 'y'));
    const { changes, text } = apply(before, after);
    expect(text).toBe(after);
    expect(changes.mapPos(before.indexOf('keep1101'), -1)).toBe(after.indexOf('keep1101'));
  });

  it('keeps places where the lines of one run differ in number', () => {
    const before = numbered(3000, i => `  a${i}\n`);
    const after = numbered(3000, i => `    a${i}\n${i === 5 ? 'new\nnewer\n' : ''}`);
    const { changes, text } = apply(before, after);
    expect(text).toBe(after);
    expect(changes.mapPos(before.indexOf('a2000'), -1)).toBe(after.indexOf('a2000'));
  });

  it('says nothing of texts too different to follow', () => {
    const before = numbered(3000, i => `a${i}\n`);
    const after = numbered(3000, i => `b${i}\n`);
    expect(minimalChanges(before, after)).toBeNull();
  });

  it('leaves a lone \\r that was sent as a space, and came back as one', () => {
    const before = 'a =1\r\nb\rc\nd\r';
    const after = 'a = 1\r\nb c\nd ';
    const changes = ChangeSet.of(minimalChanges(before, after)!, before.length);
    expect(changes.apply(Text.of(before.split('\n'))).sliceString(0)).toBe('a = 1\r\nb\rc\nd\r');
    expect(keepReturns(before, after)).toBe('a = 1\r\nb\rc\nd\r');
  });

  it('finds a line and column again', () => {
    expect(sameLineAndColumn('ab\ncdef\n', 'x\nyzzzz\n', 5)).toBe(4);
    expect(sameLineAndColumn('ab\ncdef', 'x\ny', 7)).toBe(3);
    expect(sameLineAndColumn('a\nb\nc', 'x', 4)).toBe(0);
  });
});
