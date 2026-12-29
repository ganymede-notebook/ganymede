import '../test/notebook-env';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { closeBrackets } from '@codemirror/autocomplete';
import { cssLanguage } from '@codemirror/lang-css';
import { htmlLanguage } from '@codemirror/lang-html';
import { markdown } from '@codemirror/lang-markdown';
import { javascriptLanguage } from '@codemirror/lang-javascript';
import { ensureSyntaxTree, type LanguageSupport } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { EditorLanguageRegistry, PythonBuiltin } from '@jupyterlab/codemirror';
import { IterMode, NodeProp, TreeFragment, type Parser, type Tree } from '@lezer/common';
import { classHighlighter, highlightCode } from '@lezer/highlight';
import { highlightCodeRuns, notebookLanguageRegistry } from './code-highlight';
import { MAX_EMBEDDED_RANGES } from './embedded-languages';
import { builtinMarks } from './python-builtin';
import { withEmbeddedLanguages } from './sql-languages';

const registry = new EditorLanguageRegistry();
for (const l of withEmbeddedLanguages(EditorLanguageRegistry.getDefaultLanguages())) {
  registry.addLanguage(l);
}

const supports: Record<string, LanguageSupport> = {};
beforeAll(async () => {
  for (const name of ['TypeScript', 'Javascript', 'TSX', 'JSX', 'Python', 'ipython']) {
    supports[name] = (await registry.getLanguage(name))!.support!;
  }
});
const ts = () => supports['TypeScript']!.language.parser;
const py = () => supports['Python']!.language.parser;

function languageName(parser: Parser): string {
  if (parser === htmlLanguage.parser) return 'html';
  if (parser === cssLanguage.parser) return 'css';
  if (parser === javascriptLanguage.parser) return 'javascript';
  return 'sql';
}

/** What the host's rule embedded: [language, the text it parses], in order. */
function embedded(tree: Tree, code: string): [string, string][] {
  const out: [string, string][] = [];
  const cursor = tree.cursor(IterMode.IgnoreMounts);
  do {
    const mount = cursor.tree?.prop(NodeProp.mounted);
    if (mount?.overlay) {
      const text = mount.overlay.map(r => code.slice(cursor.from + r.from, cursor.from + r.to));
      out.push([languageName(mount.parser), text.join('')]);
    }
  } while (cursor.next());
  return out;
}

const found = (parser: Parser, code: string) => embedded(parser.parse(code), code);

/** Each highlighted token as [classes, text]. */
function classed(tree: Tree, code: string): [string, string][] {
  const out: [string, string][] = [];
  highlightCode(
    code,
    tree,
    classHighlighter,
    (text, classes) => {
      if (classes && text.trim()) out.push([classes.replace(/tok-/g, ''), text.trim()]);
    },
    () => {},
  );
  return out;
}

/** The texts highlighted with `cls`. */
const texts = (parser: Parser, code: string, cls: string) =>
  classed(parser.parse(code), code)
    .filter(([c]) => c.split(' ').includes(cls))
    .map(([, t]) => t);

/** HTML tag names are `typeName`, attribute names `propertyName`. */
const tags = (parser: Parser, code: string) => texts(parser, code, 'typeName');

describe('TypeScript and JavaScript templates', () => {
  it.each([
    ['html', 'const a = html`<p>x</p>`', 'html'],
    ['jupyter.html', 'jupyter.html`<p>x</p>`', 'html'],
    ['ganymede.html', 'await ganymede.html`<p>x</p>`', 'html'],
    ['a deeper member', 'x.y.html`<p>x</p>`', 'html'],
    ['a type argument', 'html<Row>`<p>x</p>`', 'html'],
    ['a comment before the template', 'html /* c */ `<p>x</p>`', 'html'],
    ['css', 'const s = css`p { color: red }`', 'css'],
    ['jupyter.css', 'jupyter.css`p { color: red }`', 'css'],
  ])('embeds after %s', (_, code, language) => {
    const text = code.slice(code.indexOf('`') + 1, -1);
    expect(found(ts(), code)).toEqual([[language, text]]);
  });

  it.each([
    ['another tag', 'md`<p>x</p>`'],
    ['a longer name', 'innerHtml`<p>x</p>`'],
    ['another case', 'HTML`<p>x</p>`'],
    ['an untagged template', 'const s = `<p>x</p>`'],
    ['a call', 'html(`<p>x</p>`)'],
    ['a string', 'html("<p>x</p>")'],
    ['an object key', 'constructor`<p>x</p>`'],
  ])('leaves %s alone', (_, code) => {
    expect(found(ts(), code)).toEqual([]);
  });

  it.each(['TypeScript', 'Javascript', 'TSX', 'JSX', 'typescript', 'js'])(
    'highlights tags, attributes, style and script in %s',
    async name => {
      const support = (await registry.getLanguage(name))!.support!;
      const code =
        'html`<div style="color: red"><style>p { margin: 0 }</style><script>let x = 1</script></div>`';
      const parser = support.language.parser;
      expect(tags(parser, code)).toEqual(expect.arrayContaining(['div', 'style', 'script', 'p']));
      expect(texts(parser, code, 'propertyName')).toEqual(
        expect.arrayContaining(['style', 'color', 'margin']),
      );
      expect(texts(parser, code, 'keyword')).toContain('let');
      expect(texts(parser, 'css`p { margin: 0 }`', 'propertyName')).toContain('margin');
    },
  );

  it('leaves the holes to JavaScript, around and inside tags', () => {
    const code = 'html`<p class="a ${cls}">${await f(const_)}</p><${tag}>`; const z = 1;';
    expect(found(ts(), code)).toEqual([['html', '<p class="a "></p><>']]);
    expect(texts(ts(), code, 'keyword')).toEqual(['await', 'const']);
    expect(classed(ts().parse(code), code).find(([, t]) => t === 'cls')?.[0]).toBe('variableName');
  });

  it('nests SQL and HTML in one cell, and in each other’s holes', () => {
    const code = [
      'const rows = await jupyter.sql`select a from t`;',
      'html`<ul>${rows.map(r => html`<li>${sql`select 1`}</li>`)}</ul>`;',
      'css`a { b: ${x} }`',
    ].join('\n');
    expect(found(ts(), code)).toEqual([
      ['sql', 'select a from t'],
      ['html', '<ul></ul>'],
      ['html', '<li></li>'],
      ['sql', 'select 1'],
      ['css', 'a { b:  }'],
    ]);
    expect(texts(ts(), code, 'keyword')).toEqual(
      expect.arrayContaining(['const', 'await', 'select', 'from']),
    );
    expect(tags(ts(), code)).toEqual(expect.arrayContaining(['ul', 'li', 'a']));
  });

  it('reads an escaped quote, backslash, dollar and backtick as the character', () => {
    const code = 'html`<a title=\\"x\\">\\`\\${y}\\\\n\\n</a>`; const after = 1;';
    expect(found(ts(), code)).toEqual([['html', '<a title="x">`${y}\\n\\n</a>']]);
    expect(texts(ts(), code, 'string')).toEqual(expect.arrayContaining(['"x']));
    expect(texts(ts(), code, 'keyword')).toContain('const');
  });

  it('leaves out the backslash of an escaped quote or line end', () => {
    expect(found(ts(), "html`a\\'b`")).toEqual([['html', "a'b"]]);
    expect(found(ts(), 'html`a\\\nb`')).toEqual([['html', 'a\nb']]);
    expect(found(ts(), 'html`a\\\r\nb`')).toEqual([['html', 'a\r\nb']]);
  });

  it.each([
    ['holes', ts, (n: number) => 'html`' + '<p>${x}</p>'.repeat(n - 1) + '`'],
    ['escapes', py, (n: number) => 'HTML("' + 'a\\"'.repeat(n - 1) + 'a")'],
  ])('leaves a string with too many %s as a string', (_, parser, make) => {
    // `n - 1` holes or escapes make `n` ranges.
    expect(found(parser(), make(MAX_EMBEDDED_RANGES))).toHaveLength(1);
    expect(found(parser(), make(MAX_EMBEDDED_RANGES + 1))).toEqual([]);
  });

  it.each([
    'html`<div',
    'html`<div class="',
    'html`<p>${',
    'html`<style>p {',
    'html`<!-- ',
    'html`a\\`',
    'css`p {',
    'html`',
    'html``',
  ])('takes unfinished %j', code => {
    expect(() => classed(ts().parse(code), code)).not.toThrow();
  });

  it('takes the text of an unterminated template to the end', () => {
    expect(found(ts(), 'html`<div>a')).toEqual([['html', '<div>a']]);
    expect(found(ts(), 'html`<div>a\\`')).toEqual([['html', '<div>a`']]);
  });

  it.each([
    ['unclosed tag', 'html`<div`;'],
    ['unclosed attribute', 'html`<div title="`;'],
    ['unclosed comment', 'html`<!--`;'],
    ['unclosed style', 'html`<style>p {`;'],
    ['unclosed rule', 'css`p { a: "`;'],
  ])('keeps the colors after %s', (_, first) => {
    const code = `${first}\nconst after = 'x';`;
    expect(texts(ts(), code, 'keyword')).toContain('const');
    expect(texts(ts(), code, 'string')).toContain("'x'");
  });
});

describe('Python strings', () => {
  it.each([
    ['HTML', 'HTML("<p>x</p>")', 'html'],
    ['html', "html('<p>x</p>')", 'html'],
    ['display.HTML', 'display.HTML("<p>x</p>")', 'html'],
    ['a deeper member', 'IPython.display.HTML("<p>x</p>")', 'html'],
    ['css', 'css("p { a: b }")', 'css'],
    ['display.css', 'display.css("p { a: b }")', 'css'],
    ['IPython.display.css', 'IPython.display.css("p { a: b }")', 'css'],
    ['ganymede.css', 'ganymede.css("p { a: b }")', 'css'],
    ['html of any object', 'ui.html("<p>x</p>")', 'html'],
    ['more arguments', 'HTML("<p>x</p>", metadata=m)', 'html'],
    ['a comment first', 'HTML(  # c\n    "<p>x</p>"\n)', 'html'],
  ])('embeds the first argument of %s', (_, code, language) => {
    const text = /["'](.*)["']/.exec(code)![1]!;
    expect(found(py(), code)).toEqual([[language, text]]);
  });

  it.each([
    ['another call', 'print("<p>x</p>")'],
    ['another case', 'Html("<p>x</p>")'],
    ['a longer name', 'to_html("<p>x</p>")'],
    ['an object key', 'constructor("<p>x</p>")'],
    ['a selector', 'response.css("div.a")'],
    ['a selector on a page', 'page.css("p > a")'],
    ['a chained selector', 'response.css("div").css("p")'],
    ['css of a deeper display', 'x.display.css("p { a: b }")'],
    ['a method of HTML', 'html.escape("<p>x</p>")'],
    ['a later argument', 'HTML(x, "<p>x</p>")'],
    ['a keyword argument', 'HTML(data="<p>x</p>")'],
    ['a starred argument', 'HTML(*"<p>x</p>")'],
    ['an expression', 'HTML("<p>" + x)'],
    ['a nested call', 'HTML(f("<p>x</p>"))'],
    ['a plain string', 'x = "<p>x</p>"'],
    ['a t-string', 'HTML(t"<p>{x}</p>")'],
    ['an empty string', 'HTML("")'],
  ])('leaves %s alone', (_, code) => {
    expect(found(py(), code)).toEqual([]);
  });

  it.each([
    '"',
    "'",
    '"""',
    "'''",
    'r"',
    "R'",
    'b"',
    'rb"',
    'Rb"""',
    'br"',
    'u"',
    'f"',
    "F'",
    'rf"',
    'fr"""',
    'f"""',
  ])('takes the content of a %s string', open => {
    const quote = open.replace(/^[a-z]+/i, '');
    const code = `HTML(${open}<p>x</p>${quote})`;
    expect(found(py(), code)).toEqual([['html', '<p>x</p>']]);
    expect(tags(py(), code)).toContain('p');
  });

  it('joins implicitly concatenated strings', () => {
    expect(found(py(), 'HTML("<ul>" f"<li>{x}</li>"\n     "</ul>")')).toEqual([
      ['html', '<ul><li></li></ul>'],
    ]);
  });

  it('leaves the {…} of an f-string to Python', () => {
    const code = 'HTML(f"<p class=\'{cls!r:>{width}}\'>{len(x)}{y=}</p>")';
    expect(found(py(), code)).toEqual([['html', "<p class=''></p>"]]);
    const all = classed(py().parse(code), code);
    for (const name of ['cls', 'width', 'len', 'x', 'y']) {
      expect(all.find(([, t]) => t === name)?.[0]).toMatch(/variableName/);
    }
  });

  it('reads doubled braces of an f-string as text', () => {
    const code = 'css(f"p {{ color: {c}; }} q {{ margin: 0 }}")';
    expect(found(py(), code)).toEqual([['css', 'p { color: ; } q { margin: 0 }']]);
    expect(texts(py(), code, 'propertyName')).toEqual(expect.arrayContaining(['color', 'margin']));
    // Not in a plain string, where they are two braces.
    expect(found(py(), 'css("p {{}}")')).toEqual([['css', 'p {{}}']]);
    expect(found(py(), 'css(rf"p {{ a: \\b }}")')).toEqual([['css', 'p { a: \\b }']]);
  });

  it('reads an escaped quote and backslash as the character, but not in raw strings', () => {
    expect(found(py(), 'HTML("<a b=\\"c\\">\\\\</a>")')).toEqual([['html', '<a b="c">\\</a>']]);
    expect(found(py(), 'HTML(f"<a b=\\"c\\">{{\\\\</a>")')).toEqual([['html', '<a b="c">{\\</a>']]);
    expect(found(py(), 'HTML("a\\\nb\\n")')).toEqual([['html', 'a\nb\\n']]);
    expect(found(py(), 'HTML(r"<a b=\\"c\\">")')).toEqual([['html', '<a b=\\"c\\">']]);
    const code = 'HTML("<a href=\\"u\\">t</a>"); x = 1';
    expect(texts(py(), code, 'string')).toContain('"u');
    expect(tags(py(), code)).toEqual(['a', 'a']);
  });

  it('reads a raw or format prefix in either case', () => {
    expect(found(py(), 'HTML(R"<a b=\\"c\\">")')).toEqual([['html', '<a b=\\"c\\">']]);
    expect(found(py(), 'css(F"p {{ }}")')).toEqual([['css', 'p { }']]);
  });

  it('leaves out the backslash of an escaped quote or line end in an f-string', () => {
    expect(found(py(), `HTML(f"a\\'b")`)).toEqual([['html', "a'b"]]);
    expect(found(py(), `HTML("a\\'b")`)).toEqual([['html', "a'b"]]);
    expect(found(py(), 'HTML(f"a\\\nb")')).toEqual([['html', 'a\nb']]);
  });

  it.each([
    'HTML("<div',
    'HTML("""<div class="',
    'HTML(f"<p>{',
    'HTML(f"<p>{x',
    'HTML(f"""<style>p {{',
    'HTML("a\\"',
    'HTML(',
    'HTML("',
    '%%html',
    '%%html\n',
    '%%html\n<div',
  ])('takes unfinished %j', code => {
    expect(() => classed(py().parse(code), code)).not.toThrow();
  });

  it('takes the text of an unterminated string to where it ends', () => {
    expect(found(py(), 'HTML("<div>a')).toEqual([['html', '<div>a']]);
    expect(found(py(), 'HTML("""<div>\na')).toEqual([['html', '<div>\na']]);
    expect(found(py(), 'HTML("a\\"')).toEqual([['html', 'a"']]);
  });

  it('keeps the colors after an unclosed tag, attribute and comment', () => {
    for (const html of ['<div', '<div title=\\"', '<!--', '<style>p {']) {
      const code = `HTML("${html}")\ndef f(): return 1`;
      expect(texts(py(), code, 'keyword')).toEqual(['def', 'return']);
    }
  });
});

describe('cell magics', () => {
  it.each([
    ['%%html', 'html'],
    ['%%HTML', 'html'],
    ['%%html --isolated', 'html'],
    ['\n\n%%html', 'html'],
    ['%%javascript', 'javascript'],
    ['%%js', 'javascript'],
    ['%%css', 'css'],
    ['%%sql', 'sql'],
  ])('parses the body after %j', (line, language) => {
    expect(found(py(), `${line}\nbody`)).toEqual([[language, '\nbody']]);
  });

  it.each([
    '%%htmlx\n<p>',
    '%html <p>',
    '%%time\nx = 1',
    '%%constructor\nx',
    'x = 1\n%%html\n<p>',
    ' %%html\n<p>',
    '%%html',
  ])('leaves %j alone', code => {
    expect(found(py(), code)).toEqual([]);
  });

  it('highlights a whole %%html cell, with no Python rule applied inside', () => {
    const code = [
      '%%html',
      '<div id="a">HTML("<b>")</div>',
      '<style>p { color: red }</style>',
      '<script>const n = 1;</script>',
    ].join('\n');
    expect(found(py(), code)).toEqual([['html', code.slice('%%html'.length)]]);
    expect(tags(py(), code)).toEqual(expect.arrayContaining(['div', 'style', 'script']));
    expect(texts(py(), code, 'keyword')).toEqual(['const']);
    expect(texts(py(), code, 'propertyName')).toEqual(expect.arrayContaining(['id', 'color']));
  });

  it('highlights %%sql and %%javascript cells', () => {
    expect(texts(py(), '%%sql\nselect a from t', 'keyword')).toEqual(['select', 'from']);
    expect(texts(py(), '%%javascript\nconst a = 1;', 'keyword')).toEqual(['const']);
  });

  // The range starts at the magic line's newline: what follows a newline in
  // an indented or quoted fence isn't all the fence's code.
  it.each([
    ['below other text', 'Text first.\n\n```python\n%%html\n<p>x</p>\n```\n'],
    ['in a list item', '- item\n\n  ```python\n  %%html\n  <p>x</p>\n  ```\n'],
    ['in a block quote', '> ```python\n> %%html\n> <p>x</p>\n> ```\n'],
    ['with %%css', '- item\n\n  ```python\n  %%css\n  p { margin: 0 }\n  ```\n'],
  ])('colors a Markdown fence %s where it is', (_, code) => {
    const parser = markdown({ codeLanguages: () => supports['Python']!.language }).language.parser;
    if (code.includes('%%css')) {
      expect(texts(parser, code, 'typeName')).toEqual(['p']);
      expect(texts(parser, code, 'propertyName')).toEqual(['margin']);
    } else expect(tags(parser, code)).toEqual(['p', 'p']);
  });

  it('works for the ipython language too', () => {
    const parser = supports['ipython']!.language.parser;
    expect(found(parser, '%%html\n<p>')).toEqual([['html', '\n<p>']]);
  });
});

describe('language data and closing tags', () => {
  const stateAt = (language: string, marked: string) => {
    const at = marked.indexOf('|');
    const doc = marked.slice(0, at) + marked.slice(at + 1);
    const state = EditorState.create({
      doc,
      selection: { anchor: at },
      extensions: [supports[language]!],
    });
    ensureSyntaxTree(state, doc.length, 5000);
    return state;
  };
  const comment = (language: string, marked: string) => {
    const state = stateAt(language, marked);
    const [data] = state.languageDataAt<{ line?: string; block?: { open: string } }>(
      'commentTokens',
      state.selection.main.head,
    );
    return data?.line ?? data?.block?.open;
  };

  it.each([
    ['TypeScript', 'html`<p>|x</p>`', '<!--'],
    ['TypeScript', 'html`<style>p {| }</style>`', '/*'],
    ['TypeScript', 'html`<script>let| a</script>`', '//'],
    ['TypeScript', 'html`<p>${a| + 1}</p>`', '//'],
    ['TypeScript', 'css`p {| }`', '/*'],
    ['TypeScript', 'sql`select| 1`', '--'],
    ['TypeScript', 'const a| = html`<p>`', '//'],
    ['Python', 'HTML("""\n<p>|x</p>""")', '<!--'],
    ['Python', 'HTML(f"<p>{a|}</p>")', '#'],
    ['Python', '%%html\n<p>|x</p>', '<!--'],
    ['Python', '%%html\n<style>\np {| }\n</style>', '/*'],
    ['Python', '%%javascript\nlet| a', '//'],
    ['Python', '%%sql\nselect| 1', '--'],
    ['Python', 'x| = HTML("")', '#'],
  ])('comments in %s %j with %s', (language, marked, token) => {
    expect(comment(language, marked)).toBe(token);
  });

  const type = (language: string, marked: string, text: string) => {
    const view = new EditorView({ state: stateAt(language, marked) });
    const at = view.state.selection.main.head;
    const insert = () => view.state.update(view.state.replaceSelection(text));
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some(handler => handler(view, at, at, text, insert));
    if (!handled) view.dispatch(insert());
    const doc = view.state.doc.toString();
    view.destroy();
    return doc;
  };

  it.each([
    ['TypeScript', 'html`<div|`', '>', 'html`<div></div>`'],
    ['TypeScript', 'html`<div><|`', '/', 'html`<div></div>`'],
    ['TSX', 'html`<div|`', '>', 'html`<div></div>`'],
    ['TSX', 'const a = <div|', '>', 'const a = <div></div>'],
    ['Python', 'HTML("<div|")', '>', 'HTML("<div></div>")'],
    ['Python', '%%html\n<div|', '>', '%%html\n<div></div>'],
    ['Python', 'HTML(f"<p>{a |}")', '>', 'HTML(f"<p>{a >}")'],
    ['Python', 'x = "<div|"', '>', 'x = "<div>"'],
    ['TypeScript', 'const a = b <div|', '>', 'const a = b <div>'],
  ])('typing in %s %j gives %s', (language, marked, text, want) => {
    expect(type(language, marked, text)).toBe(want);
  });
});

describe('Python builtins', () => {
  const view = (doc: string) =>
    new EditorView({
      parent: document.body,
      state: EditorState.create({ doc, extensions: [supports['Python']!] }),
    });
  const marked = (doc: string) => {
    const editor = view(doc);
    ensureSyntaxTree(editor.state, doc.length, 5000);
    editor.dispatch({});
    const out = [...editor.dom.querySelectorAll('.cm-builtin')].map(e => e.textContent);
    editor.destroy();
    return out;
  };

  it('are marked in code and f-string holes, not in embedded text', () => {
    const doc = 'print(HTML(f"<p>id {len(x)} list</p>"))\nx = str(1)';
    expect(marked(doc)).toEqual(['print', 'len', 'str']);
    expect(marked('%%html\n<p>print</p>\nprint\n<script>id = 1</script>')).toEqual([]);
    expect(marked('%%time\nprint(1)')).toEqual(['print']);
  });

  it('are marked as they are typed, but not as attribute names', () => {
    const editor = view('x = a.print\nlex(x)');
    expect(editor.dom.querySelectorAll('.cm-builtin')).toHaveLength(0);
    // The same length, so nothing but the text changes.
    const at = editor.state.doc.toString().indexOf('lex') + 2;
    editor.dispatch({ changes: { from: at, to: at + 1, insert: 'n' } });
    expect([...editor.dom.querySelectorAll('.cm-builtin')].map(e => e.textContent)).toEqual([
      'len',
    ]);
    editor.destroy();
  });

  it('are marked by ours alone, not by JupyterLab’s plugin as well', () => {
    const theirs = vi.spyOn(PythonBuiltin.prototype, 'buildDeco');
    expect(marked('print(1)')).toEqual(['print']);
    expect(theirs).not.toHaveBeenCalled();
    theirs.mockRestore();
  });

  /** The nodes walked to mark the first two lines of `doc`. */
  const walked = (doc: string) => {
    const state = EditorState.create({ doc, extensions: [supports['Python']!] });
    expect(ensureSyntaxTree(state, doc.length, 20000)).not.toBeNull();
    let count = 0;
    const to = state.doc.line(2).to;
    builtinMarks(state, [{ from: 0, to }], supports['Python']!.language, () => count++);
    return count;
  };

  it.each([
    ['an HTML string', (body: string) => `x = 1\nHTML("""\n${body}""")`],
    ['a %%html cell', (body: string) => `%%html\n<div>\n${body}</div>`],
  ])('walk no more for more embedded text out of view, in %s', (_, make) => {
    const body = (n: number) => '<p class="a"><b>print</b></p>\n'.repeat(n);
    const small = walked(make(body(10)));
    expect(walked(make(body(1000)))).toBe(small);
    expect(small).toBeLessThan(20);
  });
});

// The cells don't close brackets as you type; an editor that does (CodeMirror's
// `closeBrackets`) must still step over the quote that ends the host's string.
describe('typing the closing quote of a host string', () => {
  /** Types `keys` one at a time, as the editor handles them. */
  const typed = (language: string, start: string, keys: string) => {
    const view = new EditorView({
      state: EditorState.create({
        doc: start,
        selection: { anchor: start.length },
        extensions: [supports[language]!, closeBrackets()],
      }),
    });
    for (const text of keys) {
      const { from, to } = view.state.selection.main;
      ensureSyntaxTree(view.state, view.state.doc.length, 5000);
      const insert = () => view.state.update(view.state.replaceSelection(text));
      const handled = view.state
        .facet(EditorView.inputHandler)
        .some(handler => handler(view, from, to, text, insert));
      if (!handled) view.dispatch(insert());
    }
    const doc = view.state.doc.toString();
    view.destroy();
    return doc;
  };

  it.each([
    ['TypeScript', 'x = html ', '`a`', 'x = html `a`'],
    ['TypeScript', 'x = css ', '`a {}`', 'x = css `a {}`'],
    // One quote steps over all three, as in any Python string.
    ['Python', 'x = HTML', '("""a"', 'x = HTML("""a""")'],
    ['Python', 'x = css', "('''a'", "x = css('''a''')"],
    ['Python', 'x = print', '("""a"', 'x = print("""a""")'],
  ])('%s: %j then %j', (language, start, keys, want) => {
    expect(typed(language, start, keys)).toBe(want);
  });
});

/** Parses `before`, then `after` reusing what the edit left, as the editor does. */
function reparse(parser: Parser, before: string, after: string): Tree {
  let from = 0;
  while (from < before.length && before[from] === after[from]) from++;
  let end = 0;
  const max = Math.min(before.length, after.length) - from;
  while (end < max && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const fragments = TreeFragment.applyChanges(
    TreeFragment.addTree(parser.parse(before)),
    [{ fromA: from, toA: before.length - end, fromB: from, toB: after.length - end }],
    2,
  );
  return parser.parse(after, fragments);
}

const same = (parser: Parser, before: string, after: string) => {
  const incremental = reparse(parser, before, after);
  const fresh = parser.parse(after);
  expect(embedded(incremental, after)).toEqual(embedded(fresh, after));
  expect(classed(incremental, after)).toEqual(classed(fresh, after));
};

describe('edits', () => {
  // Long enough that the parser reuses whole nodes around an edit.
  const body = '<li class="row">one two three</li>\n'.repeat(40);
  const rows = 'const n = compute(1, 2, 3);\n'.repeat(20);

  it.each([
    ['the tag to another', 'html`', 'text`'],
    ['another to the tag', 'text`', 'html`'],
    ['html to css', 'html`', 'css`'],
    ['no tag to a tag', '`', 'html`'],
  ])('TypeScript: %s', (_, from, to) => {
    same(ts(), `${rows}x(${from}${body}\`)\n${rows}`, `${rows}x(${to}${body}\`)\n${rows}`);
  });

  it.each([
    ['the query method', 'jupyter.sql.run(', 'jupyter.sql.query('],
    ['away from it', 'jupyter.sql.query(', 'jupyter.sql.run('],
    ['the object', 'jupyter.sql.query(', 'jupyter.md.query('],
  ])('TypeScript: %s', (_, from, to) => {
    const sql = 'select a, b, c from t where a > 1\n'.repeat(30);
    same(ts(), `${rows}${from}\`${sql}\`)`, `${rows}${to}\`${sql}\`)`);
  });

  const python = 'n = compute(1, 2, 3)\n'.repeat(20);
  it.each([
    ['a call to HTML', 'show(', 'HTML('],
    ['HTML to a call', 'HTML(', 'show('],
    ['HTML to css', 'HTML(', 'css('],
    ['an f prefix', 'HTML(', 'HTML(f'],
    ['an r prefix', 'HTML(', 'HTML(r'],
    ['a first argument before', 'HTML(', 'HTML(x, '],
  ])('Python: %s', (_, from, to) => {
    const string = `"""${body}<a b=\\"{x}\\">{{}}</a>"""`;
    same(py(), `${python}${from}${string})\n${python}`, `${python}${to}${string})\n${python}`);
  });

  // What the answer depends on, far enough from the string that the parser
  // can reuse the string's node across the edit.
  const note = 'a long note that keeps the string away from the name '.repeat(8);
  // With many holes the string is a tree of its own, not part of a buffer.
  const holes = '<li>${x}</li>\n'.repeat(400);
  const braces = '<li>{x}</li>\n'.repeat(400);
  it.each([
    ['TypeScript', 'html /* ', 'text /* ', `*/ \`${body}\``],
    ['TypeScript', 'text /* ', 'html /* ', `*/ \`${body}\``],
    ['TypeScript', 'jupyter.sql.query( /* ', 'jupyter.sql.runit( /* ', `*/ \`${body}\`)`],
    ['Python', 'HTML( # ', 'show( # ', `\n"""${body}""")`],
    ['Python', 'show( # ', 'HTML( # ', `\n"""${body}""")`],
    ['TypeScript', 'html /* ', 'text /* ', `*/ \`${holes}\``],
    ['TypeScript', 'text /* ', 'html /* ', `*/ \`${holes}\``],
    ['Python', 'HTML( # ', 'show( # ', `\nf"""${braces}""")`],
    ['Python', 'show( # ', 'HTML( # ', `\nf"""${braces}""")`],
  ])('%s: %j to %j with a comment between', (language, from, to, rest) => {
    const parser = supports[language]!.language.parser;
    same(parser, `${from}${note}${rest}\nx = 1\n`, `${to}${note}${rest}\nx = 1\n`);
  });

  const cell = `${body}<p>HTML("<b>")</p>\n${python}x = HTML("<i>")\n`;
  it.each([
    ['adding %%html', cell, `%%html\n${cell}`],
    ['removing %%html', `%%html\n${cell}`, cell],
    ['%%html to %%css', `%%html\n${cell}`, `%%css\n${cell}`],
    ['%%html to %%time', `%%html\n${cell}`, `%%time\n${cell}`],
    ['typing in %%html', `%%html\n${cell}`, `%%html\n<em>${cell}`],
  ])('Python: %s', (_, before, after) => {
    same(py(), before, after);
  });

  /** A fixed sequence of edits, each checked against a fresh parse. */
  it.each([
    [
      'TypeScript',
      `${rows}const h = jupyter.html\`<div a="\${x}">\n${body}</div>\`;\nsql\`select 1\`;\n${rows}`,
    ],
    ['Python', `${python}h = HTML(f"""<div a="{x}">\n${body}</div>""")\ncss("a{}")\n${python}`],
    ['Python', `%%html\n<style>a { b: c }</style>\n${body}<script>let a = 1</script>\n`],
  ])(
    '%s: many edits',
    (language, start) => {
      const parser = supports[language]!.language.parser;
      const inserts = [
        '`',
        '"',
        '"""',
        "'",
        '{',
        '}',
        '$',
        '\\',
        '<',
        '>',
        '(',
        ')',
        'f',
        '\n',
        'x',
      ];
      inserts.push('html', 'HTML(', '${', '<style>', '</', '%%html\n', '#', '/*');
      let seed = 7;
      const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
      let doc = start;
      for (let i = 0; i < 200; i++) {
        // Mostly near the start of an embedding, where an edit changes the answer.
        const spot = doc.search(/html`|HTML\(|%%html|<style|sql`/);
        const at = i % 2 && spot >= 0 ? Math.max(0, spot - 3 + random(12)) : random(doc.length + 1);
        const del = random(3) ? 0 : 1 + random(4);
        const add = del && random(2) ? '' : inserts[random(inserts.length)]!;
        const next = doc.slice(0, at) + add + doc.slice(at + del);
        same(parser, doc, next);
        // Start over before the text is mostly errors.
        doc = i % 25 === 24 ? start : next;
      }
    },
    60_000,
  );
});

describe('read-only code', () => {
  it('colors an agent’s fences as cells', async () => {
    const languages = notebookLanguageRegistry();
    const classOf = async (name: string, code: string, text: string) => {
      const runs = await highlightCodeRuns(code, languages.findBest(name, false)!);
      return runs?.find(r => r.text === text)?.className ?? '';
    };
    const tag = await classOf('html', '<div>', 'div');
    expect(tag).not.toBe('');
    expect(await classOf('typescript', 'html`<div>`', 'div')).toBe(tag);
    expect(await classOf('python', 'HTML("<div>")', 'div')).toBe(tag);
    expect(await classOf('python', '%%html\n<div>', 'div')).toBe(tag);
  });
});
