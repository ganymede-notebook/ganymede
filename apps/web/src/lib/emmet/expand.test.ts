import '../../test/notebook-env';
import { describe, expect, it } from 'vitest';
import { marked, stateAt } from '../../test/emmet';
import { emmetContext, wrapContext, type EmmetContext } from './context';
import { encode } from './expand';
import { expandAt, meantAsMarkup, meantAsStyle, wrapWith } from './expand';
import { snippet } from '@codemirror/autocomplete';
import type { EditorState, Transaction } from '@codemirror/state';

const apply = (state: EditorState, made: { from: number; to: number; template: string }) => {
  let tr: Transaction | undefined;
  snippet(made.template)({ state, dispatch: t => (tr = t) }, null, made.from, made.to);
  return tr!.state;
};

/** The text after expanding at `|`, with the cursor (or selection) marked; null for nothing. */
async function expand(language: string, text: string) {
  const state = await stateAt(language, text);
  const pos = state.selection.main.head;
  const context = emmetContext(state, pos);
  const made = context && expandAt(state, pos, context);
  return made ? marked(apply(state, made)) : null;
}

describe('expandAt', () => {
  it('writes markup with the cursor in the first place to type', async () => {
    expect(await expand('HTML', 'ul>li.item*3|')).toBe(
      '<ul>\n  <li class="item">|</li>\n  <li class="item"></li>\n  <li class="item"></li>\n</ul>',
    );
  });

  it('keeps the line’s indentation', async () => {
    expect(await expand('HTML', '<div>\n    ul>li|\n</div>')).toBe(
      '<div>\n    <ul>\n      <li>|</li>\n    </ul>\n</div>',
    );
  });

  it.each([
    ['.a {\n  m10|\n}', '.a {\n  margin: 10px;|\n}'],
    ['.a { df| }', '.a { display: flex;| }'],
    ['.a { m10+p5| }', '.a { margin: 10px;\npadding: 5px;| }'],
  ])('writes declarations for %j', async (text, out) => {
    expect(await expand('CSS', text)).toBe(out);
  });

  it('writes a style attribute on one line, with the other quote', async () => {
    expect(await expand('HTML', '<p style="m10+p5|">')).toBe(
      '<p style="margin: 10px; padding: 5px;|">',
    );
    expect(await expand('HTML', '<p style="ffa|">')).toContain("'Helvetica Neue'");
    expect(await expand('HTML', "<p style='ffa|'>")).toContain('"Helvetica Neue"');
  });

  it('writes JSX: className, htmlFor and self-closed tags', async () => {
    expect(await expand('TSX', 'const a = <div>.a>br+label|</div>;')).toBe(
      'const a = <div><div className="a"><br /><label htmlFor="|"></label></div></div>;',
    );
  });

  it('finds a declaration after a long run without spaces, without a stall', async () => {
    const url = 'a'.repeat(200_000);
    const start = performance.now();
    expect(await expand('CSS', `.a { background: url(${url}); m10| }`)).toContain('margin: 10px;');
    const state = await stateAt('CSS', `.a { ${url}| }`);
    const context = emmetContext(state, state.selection.main.head);
    expect(context?.place).toBe('declaration');
    expandAt(state, state.selection.main.head, context!);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it.each([
    '{{ a|',
    '{{ a| }}',
    '{% if x %}{% a|',
    'x }} {{ ul>li|',
    '<style>.a{ {{ m10| }}</style>',
    '<p style="{{ m10|">',
  ])('leaves a template language’s expression alone: %j', async text => {
    expect(await expand('HTML', text)).toBeNull();
  });

  it('expands after two braces in JSX text, where they are code', async () => {
    expect(await expand('TSX', 'const a = <p>{{}}{"{{"} ul|</p>;')).toContain('<ul>');
  });

  it.each(['{{ x }} ul|', '{% if x %} ul|'])('expands after an expression: %j', async text => {
    expect(await expand('HTML', text)).toContain('<ul>|</ul>');
  });

  it('takes the brackets closed ahead of the cursor', async () => {
    expect(await expand('HTML', 'p{Hi|}')).toBe('<p>Hi</p>|');
    expect(await expand('HTML', 'a[href=x|]')).toBe('<a href="x">|</a>');
  });

  it.each([
    'hello|',
    'See the example.|',
    'the end.|',
    'e.g|',
    'example.com|',
    'issue #12|',
    'see [1]|',
    'x {y}|',
    'Wait...|',
    '2.5|',
    'and/or|',
    'well-known|',
  ])('leaves prose %j', async text => {
    expect(await expand('HTML', text)).toBeNull();
  });

  it('never expands after <', async () => {
    expect(await expand('HTML', 'a <ul|')).toBeNull();
    expect(await expand('TSX', 'const a = <div></ul|')).toBeNull();
    // Nor after `&`: the start of an entity.
    expect(await expand('HTML', '<p>Q&a|</p>')).toBeNull();
  });

  describe('in a TypeScript template', () => {
    const inside = (body: string) => `const a = html\`${body}\`;`;

    it('writes HTML, its lines indented', async () => {
      expect(await expand('TypeScript', inside('\n  ul>li|\n'))).toBe(
        inside('\n  <ul>\n    <li>|</li>\n  </ul>\n'),
      );
    });

    it('escapes a backtick again', async () => {
      expect(await expand('TypeScript', inside('p{a \\` b|}'))).toBe(inside('<p>a \\` b</p>|'));
    });

    it('takes nothing from before a hole', async () => {
      expect(await expand('TypeScript', inside('<p>${x}ul|</p>'))).toBe(
        inside('<p>${x}<ul>|</ul></p>'),
      );
    });

    it('leaves an escape it wouldn’t read the same', async () => {
      expect(await expand('TypeScript', inside('p{a\\nb|}'))).toBeNull();
    });
  });

  describe('in a Python string', () => {
    it('uses the other quote for attributes', async () => {
      expect(await expand('Python', 'HTML("p.a|")')).toBe('HTML("<p class=\'a\'>|</p>")');
      expect(await expand('Python', "HTML('p.a|')")).toBe('HTML(\'<p class="a">|</p>\')');
    });

    it('writes one line in a one-line string', async () => {
      expect(await expand('Python', 'HTML("ul>li*2|")')).toBe(
        'HTML("<ul><li>|</li><li></li></ul>")',
      );
    });

    it('writes lines in a triple-quoted one', async () => {
      expect(await expand('Python', 'HTML("""\n  ul>li.a|\n""")')).toBe(
        'HTML("""\n  <ul>\n    <li class="a">|</li>\n  </ul>\n""")',
      );
    });

    it('escapes the string’s quote in text', async () => {
      expect(await expand('Python', 'HTML("p{say \\"x\\"}|")')).toBe('HTML("<p>say \\"x\\"</p>|")');
    });

    it('doubles an f-string’s braces', async () => {
      expect(await expand('Python', 'HTML(f"p{{a}}|")')).toBe('HTML(f"<p>a</p>|")');
      expect(await expand('Python', 'HTML(f"p{{{{a}}}}|")')).toBe('HTML(f"<p>{{a}}</p>|")');
      expect(await expand('Python', 'css(f""".a {{\n  @kf|\n}}""")')).toContain('{{\n');
    });

    it('keeps a raw string’s text, with no escaped quote', async () => {
      expect(await expand('Python', 'HTML(r"a.b|")')).toBe("HTML(r\"<a href='|' class='b'></a>\")");
      expect(await expand('Python', "css(r'.a { cnt| }')")).toBe('css(r\'.a { content: ""|; }\')');
    });

    it('writes into a %%html cell as into a file', async () => {
      expect(await expand('Python', '%%html\np.a|')).toBe('%%html\n<p class="a">|</p>');
    });

    it('writes a style attribute in a string', async () => {
      expect(await expand('Python', 'HTML("<p style=\\"ffa|\\">")')).toContain("'Helvetica Neue'");
    });
  });
});

describe('what would be wrong in its host (review of #1526)', () => {
  it.each(["'", '"'])('writes into a %%html cell after a lone %s', async q => {
    expect(await expand('Python', `%%html\n<p>Don${q}t</p> <p style="ffa|">`)).toBe(
      `%%html\n<p>Don${q}t</p> <p style="font-family: Arial, 'Helvetica Neue', Helvetica, sans-serif;|">`,
    );
    expect(await expand('Python', `%%html\n<p>Don${q}t</p> p.a|`)).toBe(
      `%%html\n<p>Don${q}t</p> <p class="a">|</p>`,
    );
  });

  it.each(["'", '"'])('writes into a %%css cell after a lone %s', async q => {
    const out = await expand('Python', `%%css\n/* Don${q}t */ .b { cnt| }`);
    expect(out).toContain("content: ''|;");
  });

  it.each([
    ['CSS', '.a{m10|}', '.a{margin: 10px;|}'],
    ['CSS', '.a{color:red;m10|}', '.a{color:red;margin: 10px;|}'],
    ['HTML', '<style>.a{m10|}</style>', '<style>.a{margin: 10px;|}</style>'],
    ['HTML', '<style>.a{color:red;m10|}</style>', '<style>.a{color:red;margin: 10px;|}</style>'],
  ])('leaves a rule’s own brace in %s: %j', async (language, text, out) => {
    expect(await expand(language, text)).toBe(out);
  });

  it.each(['c|', '!|', '!!!|'])('writes no `<!` into JSX for %j', async abbreviation => {
    expect(await expand('TSX', `const a = <div>${abbreviation}</div>;`)).toBeNull();
  });

  it('still writes a comment and a doctype into HTML', async () => {
    expect(await expand('HTML', 'c|')).toContain('<!--');
    expect(await expand('HTML', '!|')).toContain('<!DOCTYPE');
  });

  it.each([`HTML(r'<p style="ffa|">')`, `HTML(r"<p style='ffa|'>")`])(
    'refuses where no quote is free: %s',
    async text => {
      expect(await expand('Python', text)).toBeNull();
    },
  );

  it.each([
    [`HTML(r'<p style="m10|">')`, `<p style="margin: 10px;|">`],
    [`HTML(r'''<p style="ffa|">''')`, `style="font-family: Arial, 'Helvetica Neue'`],
    [`HTML(r"""<p style="ffa|">""")`, `style="font-family: Arial, 'Helvetica Neue'`],
    [`HTML(r'''<p style='ffa|'>''')`, `style='font-family: Arial, "Helvetica Neue"`],
    [`HTML(r"""<p style='ffa|'>""")`, `style='font-family: Arial, "Helvetica Neue"`],
  ])('writes where a quote is free: %s', async (text, out) => {
    expect(await expand('Python', text)).toContain(out);
  });

  it.each([
    [
      `HTML('<p style="ffa|">')`,
      `HTML('<p style="font-family: Arial, \\'Helvetica Neue\\', Helvetica, sans-serif;|">')`,
    ],
    [
      `HTML("<p style='ffa|'>")`,
      `HTML("<p style='font-family: Arial, \\"Helvetica Neue\\", Helvetica, sans-serif;|'>")`,
    ],
  ])('escapes the quote where the string isn’t raw: %s', async (text, out) => {
    expect(await expand('Python', text)).toBe(out);
  });

  it.each(['<div style=m10|>', '<div style=m10|></div>'])(
    'leaves an unquoted style attribute: %s',
    async text => {
      expect(await expand('HTML', text)).toBeNull();
    },
  );
});

describe('limits', () => {
  it('repeats no more than a thousand times', async () => {
    const out = await expand('HTML', 'i*5000|');
    expect(out!.match(/<i>/g)).toHaveLength(1000);
  });
});

describe('encode', () => {
  const python = {
    kind: 'python',
    from: 0,
    holes: [],
    quote: '"',
    raw: false,
    format: true,
  } as const;

  it('writes text for each string', () => {
    expect(encode('a`b ${c} \\', { kind: 'template', from: 0, holes: [] })).toBe(
      'a\\`b \\${c} \\\\',
    );
    expect(encode('"{a}" \\', python)).toBe('\\"{{a}}\\" \\\\');
    expect(encode('it\'s """', { ...python, quote: '"""', format: false })).toBe('it\'s \\"\\"\\"');
    expect(encode('"a"', { ...python, raw: true, format: false })).toBe("'a'");
    expect(encode('\\d', { ...python, raw: true, format: false })).toBe('\\d');
    expect(encode('<b>', undefined)).toBe('<b>');
  });
});

describe('what is meant as an abbreviation', () => {
  it.each([
    'ul',
    'a',
    'h1',
    '!',
    'input:t',
    'lorem10',
    '.card',
    '#main',
    'ul>li',
    'x>y',
    'foo*3',
    'my-el.big',
    '(header>nav)+footer',
  ])('markup: %s', text => expect(meantAsMarkup(text)).toBe(true));
  it.each(['hello', 'e.g', 'a.', 'word+word', '#12', '[1]', '{x}', 'foo.bar'])(
    'not markup: %s',
    text => expect(meantAsMarkup(text)).toBe(false),
  );
  it.each(['m10', 'df', 'p10-20', 'c#f00', 'fz14', 'pos:r', '@m', 'box-shadow', 'margin-top'])(
    'style: %s',
    text => expect(meantAsStyle(text)).toBe(true),
  );
  it.each(['hello', 'red', 'display:flex', 'a:hover', 'the', '.b', 'x.y', 'z-index:1'])(
    'not style: %s',
    text => expect(meantAsStyle(text)).toBe(false),
  );
});

describe('wrapWith', () => {
  const wrap = async (language: string, text: string, abbreviation: string) => {
    const state = await stateAt(language, text);
    const { from, to } = state.selection.main;
    const made = wrapWith(
      state,
      from,
      to,
      wrapContext(state, from, to) as EmmetContext,
      abbreviation,
    );
    return made && apply(state, made).doc.toString();
  };

  it('puts the lines inside', async () => {
    expect(await wrap('HTML', '  |<p>a</p>\n  <p>b</p>|', 'div.c')).toBe(
      '  <div class="c">\n    <p>a</p>\n    <p>b</p>\n  </div>',
    );
  });

  it('repeats for each line', async () => {
    expect(await wrap('HTML', '|one\ntwo {x}|', 'ul>li*')).toBe(
      '<ul>\n  <li>one</li>\n  <li>two {x}</li>\n</ul>',
    );
  });

  it('leaves the host’s own escapes and holes as they were', async () => {
    expect(await wrap('TypeScript', 'html`|${a} \\` b|`', 'p')).toBe('html`<p>${a} \\` b</p>`');
    expect(await wrap('Python', 'HTML(f"|{a} \\" b|")', 'p.q')).toBe(
      'HTML(f"<p class=\'q\'>{a} \\" b</p>")',
    );
  });

  it('writes JSX', async () => {
    expect(await wrap('TSX', 'const a = |<p>x</p>|;', 'div.a')).toBe(
      'const a = <div className="a"><p>x</p></div>;',
    );
  });

  it('is nothing for an abbreviation that drops the lines', async () => {
    expect(await wrap('HTML', '|x|', 'lorem')).toBeNull();
  });

  it('is nothing for what Emmet can’t read', async () => {
    expect(await wrap('HTML', '|x|', 'li)')).toBeNull();
  });
});
