import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';
import { documentUri, sameUri, textChange } from './workspace';

describe('textChange', () => {
  it.each([
    ['an insertion', 'ab', 'axb'],
    ['a deletion', 'axb', 'ab'],
    ['a replacement', 'one two three', 'one 2 three'],
    ['repeated text', 'aaaa', 'aaaaaa'],
    ['everything', 'abc', 'xyz'],
    ['lines', 'a\nb\n', 'a\n\nc\nb\n'],
    ['from empty', '', 'x'],
    ['to empty', 'x', ''],
  ])('turns the old text into the new for %s', (_, before, after) => {
    const changes = textChange(before, after);
    expect(changes.apply(Text.of(before.split('\n'))).toString()).toBe(after);
    let count = 0;
    changes.iterChanges(() => count++);
    expect(count).toBe(1);
  });

  it('never splits a character in two', () => {
    // 🌍 and 🌎 share their first half, 🌍 and 🐍 … their second differs.
    for (const [before, after] of [
      ['a🌍b', 'a🌎b'],
      ['a𝐀b', 'a𐐀b'],
      ['🌍', '🌍🌍'],
    ] as const) {
      const changes = textChange(before, after);
      changes.iterChanges((from, to, _f, _t, inserted) => {
        for (const piece of [before.slice(from, to), inserted.toString()]) {
          expect(piece).not.toMatch(/\p{Surrogate}/u);
        }
      });
      expect(changes.apply(Text.of([before])).toString()).toBe(after);
    }
  });
});

describe('document URIs', () => {
  it('encodes each part of the path', () => {
    expect(documentUri('file:///r/.virtual_documents/', 'a b/#1?/é%.ipynb')).toBe(
      'file:///r/.virtual_documents/a%20b/%231%3F/%C3%A9%25.ipynb',
    );
  });

  it('knows a URI the server escaped its own way', () => {
    expect(sameUri('file:///x(1).ipynb', 'file:///x%281%29.ipynb')).toBe(true);
    expect(sameUri('file:///x.ipynb', 'file:///y.ipynb')).toBe(false);
    expect(sameUri('file:///%', 'file:///%')).toBe(true);
    expect(sameUri('file:///C:/a.ipynb', 'file:///c%3A/a.ipynb')).toBe(true);
    // Only the drive letter's case.
    expect(sameUri('file:///C:/a.ipynb', 'file:///C:/A.ipynb')).toBe(false);
    expect(sameUri('file:///Ab/a.ipynb', 'file:///ab/a.ipynb')).toBe(false);
  });
});
