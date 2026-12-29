import '../../test/notebook-env';
import { describe, expect, it } from 'vitest';
import { stateAt } from '../../test/emmet';
import { emmetContext, hostString, wrapContext } from './context';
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

describe('emmetContext, review of #1526', () => {
  it.each([
    ['TypeScript', 'const a = css`.a { m10| width: ${w}px; }`;'],
    ['Python', 'css(f".a {{ m10| width: {w}px; }}")'],
  ])('takes a hole’s brace for no rule’s in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('css declaration');
  });

  it.each([
    '@media screen',
    '@supports (a: b)',
    '@layer base',
    '@layer a.b',
    '@layer',
    '@container (width > 1px)',
    '@container card (min-width: 1px)',
    '@scope (.a) to (.b)',
    '@scope',
    '@starting-style',
    '@-moz-document url(x)',
  ])('writes rules directly in %s, declarations in a rule there', async head => {
    expect(await at('CSS', `${head} {\n  p|\n}`)).toBe('css selector');
    expect(await at('CSS', `${head} { p| }`)).toBe('css selector');
    expect(await at('CSS', `.z {}\n/* c */ ${head} { p| }`)).toBe('css selector');
    expect(await at('CSS', `${head} { .b { m10| } }`)).toBe('css declaration');
    expect(await at('CSS', `.b { ${head} { m10| } }`)).toBe('css declaration');
    expect(await at('Python', `css(f"""${head} {{ p| }}""")`)).toBe('css selector');
  });

  it.each(['@font-face', '@page', '@page :first'])('writes declarations in %s', async head => {
    expect(await at('CSS', `${head} { m10| }`)).toBe('css declaration');
    expect(await at('CSS', `@media print { ${head} { m10| } }`)).toBe('css declaration');
  });

  it.each([
    ['TSX', 'const a = <Foo ul| />;'],
    ['TSX', 'const a = <img alt="ul|" />;'],
    ['TSX', 'const a = <img alt=ul| />;'],
    ['TSX', 'const a = <div>x</div|>;'],
    ['HTML', '<div style=m10|>'],
  ])('is nothing in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBeNull();
  });

  it.each(['a.xml', 'a.svg'])('is nothing in %s, whose nodes have HTML’s names', async name => {
    const { editorLanguages } = await import('../editor-setup');
    const found = editorLanguages.findByFileName(name)!;
    const language = found.name;
    expect(await at(language, '<a>ul|</a>')).toBeNull();
    const state = await stateAt(language, '<a>|<b></b>|</a>');
    const { from, to } = state.selection.main;
    expect(wrapContext(state, from, to)).toBeNull();
  });
});

describe('wrapContext across what it can’t wrap', () => {
  const wrap = async (language: string, text: string) => {
    const state = await stateAt(language, text);
    const { from, to } = state.selection.main;
    const found = wrapContext(state, from, to);
    return found && found !== 'apart' ? found.syntax : null;
  };

  it.each([
    ['HTML', '<div>|<p>a</p></div><p>b</p>|'],
    ['HTML', '|<p>a</p><div><p>b</p>|</div>'],
    ['HTML', '<p>a|</p><p>|b</p>'],
    ['HTML', '<div><p>a|</p></div>|'],
    ['TSX', 'const a = |<p>x</p>;\nconst b = <p>y</p>|;'],
    ['TSX', 'const a = [|<p/>, <p/>|];'],
    ['TSX', 'const a = <ul>{f(() => |<li/>)}{g(() => <li/>|)}</ul>;'],
    ['TSX', 'const a = <div><p>x|</p></div>;\nconst b = <div>|y</div>;'],
    ['TypeScript', 'const a = html`|<p>a</p>`;\nconst b = html`<p>b</p>|`;'],
    ['Python', 'HTML("|a")\nHTML("b|")'],
    ['Python', 'HTML("|<p>a</p>" "<p>b</p>|")'],
    ['TSX', 'const a = |<p/> && <q/>|;'],
    ['HTML', '|<li>a|b'],
    ['HTML', '|<ul>\n<li>a|\n</ul>'],
  ])('is apart in %s %j', async (language, text) => {
    const state = await stateAt(language, text);
    const { from, to } = state.selection.main;
    expect(wrapContext(state, from, to)).toBe('apart');
  });

  it.each([
    ['HTML', '<div>|<p>a</p><p>b</p>|</div>', 'html'],
    ['HTML', '|<p>a</p>\n<p>b</p>|', 'html'],
    ['HTML', '<div>t|ex|t</div>', 'html'],
    ['TSX', 'const a = <div>|<p/>{x}<p/>|</div>;', 'jsx'],
    ['TSX', 'const a = <div>t|ex|t</div>;', 'jsx'],
    ['TSX', 'const a = <ul>{f(() => |<li/>|)}</ul>;', 'jsx'],
    ['TypeScript', 'html`|<p>${a}</p><p>b</p>|`', 'html'],
    ['HTML', '<ul>\n  |<li>a|\n  <li>b\n</ul>', 'html'],
    ['HTML', '<table><tr>\n  |<td>a|\n  <td>b</table>', 'html'],
    ['HTML', '<p>one\n\n|<p>two|\n', 'html'],
    ['HTML', '<p>one |two|\n<p>three', 'html'],
    ['Python', '%%html\n<p>Don\'t</p>\n|<p>"a</p>|', 'html'],
  ] as const)('wraps siblings in %s %j', async (language, text, syntax) => {
    expect(await wrap(language, text)).toBe(syntax);
  });
});

describe('emmetContext, second review of #1526', () => {
  it.each(['@layer base', '@media x'])(
    'writes declarations in a tag with a pseudo-class directly in %s',
    async head => {
      expect(await at('CSS', `${head} { a:hover { m10| } }`)).toBe('css declaration');
      expect(await at('CSS', `${head} { a:hover { color: red; m10| } }`)).toBe('css declaration');
    },
  );

  it.each([
    ['CSS', '@supports (content: ";") {\n  p|\n}'],
    ['CSS', '@supports (content: "{") { p| }'],
    ['CSS', '@supports (content: "}") { p| }'],
    ['CSS', '@supports (background: url("data:image/png;base64,x")) {\n  main|\n}'],
    ['CSS', '@supports (background: url(data:image/png;base64,x)) {\n  main|\n}'],
    ['CSS', '@container style(--x: ";") { p| }'],
    ['CSS', '@unknown { p| }'],
    ['CSS', '@layer a.b /* c */ { p| }'],
    ['Python', 'css("@media print {" " p| }")'],
    ['Python', 'css("@layer a {" " p| }")'],
  ])('takes a condition’s text for no rule’s in %s: %j', async (language, text) => {
    expect(await at(language, text)).toBe('css selector');
  });

  it('reads no `{` in a comment after the cursor', async () => {
    expect(await at('CSS', '.a { m10| /* { */ }')).toBe('css declaration');
  });

  const GROUPS = [
    '@media x',
    '@MEDIA x',
    '@supports (a: b)',
    '@Supports (a: b)',
    '@layer',
    '@layer a',
    '@layer a.b',
    '@LAYER a.b',
    '@container (width > 1px)',
    '@scope (.a)',
    '@starting-style',
    '@-moz-document url(x)',
  ];
  const RULES = ['.b', 'a', 'a:hover', 'a::before', 'div p:not(.c)'];
  const HOLDERS = ['@font-face', '@FONT-FACE', '@page', '@page :first'];

  it('knows rules from declarations however they are nested', async () => {
    const wrong: string[] = [];
    const check = async (text: string, place: 'selector' | 'declaration') => {
      const found = await at('CSS', text);
      if (found !== `css ${place}`) wrong.push(`${JSON.stringify(text)}: ${found}`);
    };
    for (const group of GROUPS) {
      await check(`${group} { p| }`, 'selector');
      await check(`@media y { ${group} { p| } }`, 'selector');
      await check(`${group} { @media y { p| } }`, 'selector');
      await check(`@layer c.d;\n${group} { .x {} p| }`, 'selector');
      for (const rule of RULES) {
        await check(`${group} { ${rule} { m10| } }`, 'declaration');
        await check(`${group} { ${rule} { color: red; m10| } }`, 'declaration');
        await check(`${rule} { ${group} { m10| } }`, 'declaration');
      }
    }
    for (const rule of RULES) await check(`${rule} { m10| }`, 'declaration');
    for (const holder of HOLDERS) {
      await check(`${holder} { m10| }`, 'declaration');
      await check(`@media y { ${holder} { m10| } }`, 'declaration');
    }
    await check('@layer a.b;\n.c { m10| }', 'declaration');
    await check('@font-face {}\n.c { m10| }', 'declaration');
    await check('@layer a.b\n/* c */\n.d { p| }', 'selector');
    await check('@keyframes k { from { m10| } }', 'declaration');
    expect(wrong).toEqual([]);
  });
});

describe('a host string', () => {
  it('is none where the embedded text runs past it', async () => {
    // The quotes open on the magic's line, so the body starts inside them.
    const state = await stateAt('Python', '%%html """\n<p>a|</p>\n"""\n<p>b</p>');
    const { head } = state.selection.main;
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
    expect(hostString(state, tree, head)).toBeUndefined();
  });
});

describe('wrapContext', () => {
  const wrap = async (language: string, text: string) => {
    const state = await stateAt(language, text);
    const { from, to } = state.selection.main;
    const found = wrapContext(state, from, to);
    return found && found !== 'apart' ? found.syntax : null;
  };

  it('refuses Markdown, whose HTML is only part of it', async () => {
    expect(await wrap('Markdown', '|<p>x</p>|')).toBeNull();
  });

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
