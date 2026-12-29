import '../../test/notebook-env';
import { describe, expect, it } from 'vitest';
import { stateAt } from '../../test/emmet';
import { emmetContext, wrapContext } from './context';
import { ensureSyntaxTree } from '@codemirror/language';

const at = async (language: string, text: string) => {
  const state = await stateAt(language, text);
  const found = emmetContext(state, state.selection.main.head);
  return found && `${found.syntax} ${found.place}`;
};

describe('emmetContext', () => {
  it.each([
    ['HTML', 'ul>li|'],
    ['HTML', '<p>ul>li|</p>'],
    ['HTML', '<div>\n  ul|\n</div>'],
    ['TypeScript', 'const a = html`\n  ul>li|\n`;'],
    ['TypeScript', 'const a = html`<p>${x}ul|</p>`;'],
    ['Python', 'HTML("""\n  ul>li|\n""")'],
    ['Python', 'HTML(f"<p>ul|</p>")'],
    ['Python', '%%html\nul>li|'],
  ])('is HTML text in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('html markup');
  });

  it('takes a second selector’s start for a selector', async () => {
    expect(await at('CSS', '.a {\n  .b m10|\n}')).toBe('css selector');
  });

  it('finds the text in a string after being asked about its quote', async () => {
    const state = await stateAt('Python', 'HTML("p.a|")');
    expect(emmetContext(state, 6)).toBeNull();
    // Something else asked first, as the editor's other features do.
    ensureSyntaxTree(state, state.doc.length)!.resolveInner(6, -1);
    expect(emmetContext(state, 9)?.syntax).toBe('html');
  });

  it.each([
    ['CSS', '.a {\n  m10|\n}'],
    ['CSS', '.a { color: red; m10|; }'],
    ['CSS', '.a { /* c */ m10|'],
    ['CSS', '.a { m10|\n  color: red;\n}'],
    ['CSS', '.a { .b { x: y } m10| }'],
    ['CSS', '@media screen { .a { m10| } }'],
    ['CSS', '@font-face { m10| }'],
    ['HTML', '<div style="m10|"></div>'],
    ['HTML', '<div style="a: b; m10|"></div>'],
    ['HTML', '<style>\n.a { m10| }\n</style>'],
    ['TypeScript', 'const a = css`.a { m10| }`;'],
    ['TypeScript', 'const a = css`.a { width: ${w}px; m10| }`;'],
    ['Python', '%%css\n.a { m10| }'],
    ['Python', 'css(""".a {\n  m10|\n}""")'],
  ])('is where a declaration starts in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('css declaration');
  });

  it.each([
    ['CSS', 'm10|'],
    ['CSS', 'div>p|'],
    ['CSS', '.a { di|v { } }'],
    ['CSS', '.a,\nm10|'],
    ['CSS', '@media screen {\n  a|\n}'],
    ['CSS', '.a {} m10|'],
  ])('is a selector in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('css selector');
  });

  it.each([
    ['CSS', '.a { margin: m10| }'],
    ['CSS', '.a { margin:\n  m10| }'],
    ['TypeScript', 'const a = css`.a { ${x} m10| }`;'],
  ])('is a value in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('css value');
  });

  it.each([
    ['TSX', 'const a = <div>\n  ul>li|\n</div>;'],
    ['TSX', 'const a = <div>ul|</div>;'],
    ['TSX', 'const a = <>ul|</>;'],
    ['TSX', 'const a = <div>p{Hi}|</div>;'],
    ['TSX', 'const a = <div> a.b| '],
    ['JSX', 'const a = <div>ul|</div>;'],
  ])('is JSX text in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('jsx markup');
  });

  it.each([
    ['TSX', 'return (\n  ul|\n)'],
    ['TSX', 'const f = () => ul|;'],
    ['TSX', 'const a = b.c|;'],
  ])('is only an expression where JSX could be written, %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('jsx expression');
  });

  it.each([
    ['TypeScript', 'const x = a.b|;'],
    ['TypeScript', 'const a = <div>ul|</div>;'],
    ['JavaScript', 'const x = a.b|;'],
    ['TypeScript', 'const a = `ul|`;'],
    ['TypeScript', 'const a = html`<p>${ul|}</p>`;'],
    ['TypeScript', 'const a = html`<!-- ul| -->`;'],
    ['TypeScript', '// ul|'],
    ['Python', 'x = "ul|"'],
    ['Python', 'HTML(f"<p>{ul|}</p>")'],
    ['Python', 'x = a.b|'],
    ['Python', '# div|'],
    ['Python', '%%javascript\nul|'],
    ['HTML', '<ul|'],
    ['HTML', '<div ul|></div>'],
    ['HTML', '<div class="ul|"></div>'],
    ['HTML', '<!-- ul| -->'],
    ['HTML', '<script>\nul|\n</script>'],
    ['HTML', '<p>&amp|;</p>'],
    ['CSS', '.a { /* m10| */ }'],
    ['CSS', '.a { content: "m10|" }'],
    ['TSX', 'const a = <div ul|></div>;'],
    ['TSX', 'const a = <div a="ul|"></div>;'],
    ['TSX', 'const a = "ul|";'],
    ['TSX', '// ul|'],
    ['Markdown', '<div>\nul|\n</div>'],
  ])('is nothing in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBeNull();
  });
});

describe('wrapContext', () => {
  const wrap = async (language: string, text: string) => {
    const state = await stateAt(language, text);
    const { from, to } = state.selection.main;
    return wrapContext(state, from, to)?.syntax ?? null;
  };

  it.each([
    ['HTML', '|<p>x</p>|', 'html'],
    ['HTML', '<div>\n  |text|\n</div>', 'html'],
    ['TypeScript', 'html`|<p>x</p>|`', 'html'],
    ['Python', '%%html\n|<p>x</p>|', 'html'],
    ['TSX', 'const a = <div>|<p>x</p>|</div>;', 'jsx'],
    ['TSX', 'const a = |<p>x</p>|;', 'jsx'],
    ['TypeScript', 'const a = |b.c|;', null],
    ['CSS', '.a { |color: red;| }', null],
    ['HTML', '<p cla|ss="a">x|</p>', null],
    ['HTML', '<script>|a|</script>', null],
    ['HTML', '<style>|a|</style>', null],
    ['TSX', 'const a = <div>{|x|}</div>;', null],
    ['HTML', '<|p>x</p>|', null],
    ['HTML', '<!-- |a| -->', null],
    ['HTML', '<p a="|b|">x</p>', null],
  ] as const)('in %s %j is %s', async (language, text, syntax) => {
    expect(await wrap(language, text)).toBe(syntax);
  });
});
