import { describe, expect, it } from 'vitest';
import { codeMirrorSnippet, plainSnippet } from './snippet';

describe('snippets', () => {
  it.each([
    ['a="$1"', 'a=""', 'a="${1}"'],
    ['f(${1:x}, ${2:y})$0', 'f(x, y)', 'f(${1:x}, ${2:y})${9999}'],
    ['${1|one,two|};', 'one;', '${1:one};'],
    ['\\$a \\} b\\\\', '$a } b\\', '$a \\} b\\'],
    ['{ $1 }', '{  }', '\\{ ${1} \\}'],
    ['${TM_FILENAME:x.ts} $TM_SELECTED_TEXT.', 'x.ts .', 'x.ts .'],
    ['${1:a ${2:b}}', 'a b', '${1:a b}'],
    ['cost: $ 5', 'cost: $ 5', 'cost: $ 5'],
  ])('%s', (source, plain, template) => {
    expect(plainSnippet(source)).toBe(plain);
    expect(codeMirrorSnippet(source)).toBe(template);
  });
});
