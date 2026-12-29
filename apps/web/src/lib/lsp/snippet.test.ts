import { describe, expect, it } from 'vitest';
import { codeMirrorSnippet, cutSnippet, plainSnippet } from './snippet';

describe('snippets', () => {
  it.each([
    ['a="$1"', 'a=""', 'a="${1}"'],
    ['f(${1:x}, ${2:y})$0', 'f(x, y)', 'f(${1:x}, ${2:y})${9999}'],
    ['${1|one,two|};', 'one;', '${1:one};'],
    ['\\$a \\} b\\\\', '$a } b\\', '$a \\} b\\${9999}'],
    ['{ $1 }', '{  }', '\\{ ${1} \\}'],
    // A backslash stays itself before a brace, which alone is escaped.
    ['\\\\{x}', '\\{x}', '\\\\{x\\}${9999}'],
    ['${TM_FILENAME:x.ts} $TM_SELECTED_TEXT.', 'x.ts .', 'x.ts .${9999}'],
    ['${1:a ${2:b}}', 'a b', '${1:a b}'],
    ['cost: $ 5', 'cost: $ 5', 'cost: $ 5${9999}'],
    // With no field, the cursor goes after the word.
    ['true', 'true', 'true${9999}'],
    // A line break in a field's text, which CodeMirror can't hold.
    ['${1:first();\n\tsecond();}', 'first();\n\tsecond();', '${1}first();\n\tsecond();'],
    // A repeated stop holds its first value everywhere.
    [
      'for (let ${1:i} = 0; $1 < n; $1++)',
      'for (let i = 0; i < n; i++)',
      'for (let ${1:i} = 0; ${1:i} < n; ${1:i}++)',
    ],
    ['$1 = ${1:x}', 'x = x', '${1:x} = ${1:x}'],
    // A transform, braces and slashes of its own and all, is no text.
    ['${1/(.*)/${1:/upcase}/}', '', '${1}'],
    ['a ${TM_FILENAME/(.*)\\.ts/${1:/upcase}/i} b', 'a  b', 'a  b${9999}'],
    ['${1/a{2}\\//${1:?x/y:z}/g};', ';', '${1};'],
  ])('%s', (source, plain, template) => {
    expect(plainSnippet(source)).toBe(plain);
    expect(codeMirrorSnippet(source)).toBe(template);
  });

  it.each([
    ['push(${1:value})$0', 'push(|)'],
    ['f(${1:x}, ${2:y})', 'f(|)'],
    ['f($0)', 'f(|)'],
    ['print("${1}")$0', 'print("|")'],
    ['a = [{ k: ${1:v} }]', 'a = [{ k: |}]'],
    ['f("a)b", $1)', 'f("a)b", |)'],
    ["impl<'a> X for ${1:T} {\n}", "impl<'a> X for |"],
    ['for ${1:x} in ${2:y}:\n\t$0', 'for |'],
    ['done()$0', 'done()|'],
    ['True', 'True|'],
    ['${1:name} = value', 'name = value|'],
    // A quote the snippet never closes hides no bracket.
    ["fn<'a>($1)", "fn<'a>(|)"],
    ["fn<'a>(x: &'a T, $1)", "fn<'a>(x: &'a T, |)"],
    ["f(don't, [$1])", "f(don't, [|])"],
    ["Array<'a'>($1)", "Array<'a'>(|)"],
  ])('cuts %j for a cell to %j', (source, cut) => {
    const { text, caret } = cutSnippet(source);
    expect(`${text.slice(0, caret)}|${text.slice(caret)}`).toBe(cut);
  });
});
