import { describe, expect, it } from 'vitest';
import { maskPython } from './python';

/** What each source is read as: the same length, with the same line breaks. */
const CASES: [string, string, string][] = [
  ['a line magic', '%matplotlib inline', '...###############'],
  ['a command', '!pip install x', '...###########'],
  ['a short one', '!a', '0#'],
  ['the shortest', '!', '0'],
  [
    'an indented body',
    'if x:\n    %time\n    !ls\nelse:\n    !w',
    'if x:\n    ...##\n    ...\nelse:\n    0#',
  ],
  ['a command assigned', 'files = !ls -a', 'files = _0####'],
  ['a short one assigned', 'files = !ls', 'files = _0#'],
  ['a magic assigned', 'a, b = %who_ls', 'a, b = _0#####'],
  ['a command of one character assigned', 'x = !a', 'x = _0'],
  ['a bare `!` assigned', 'x = !', 'x = 0'],
  ['a timed statement', '%time df = load()', '0;    df = load()'],
  ['a timed value assigned', 'y = %time f(1)', 'y =       f(1)'],
  ['a timed `match` value', '%time match.group()', '0;    match.group()'],
  ['a timed `match` statement', '%time match x:', '...###########'],
  ['help with a wildcard', '*foo*?', '...###'],
  ['help on an item’s attribute', 'a.b[0].c?', '...######'],
  ['help before a dotted name', '?a.b', '...#'],
  ['a command assigned to an item', 'x[0] = !ls', 'x[0] = _0#'],
  ['a magic assigned to an item of an attribute', 'x.y[0] = %magic', 'x.y[0] = _0####'],
  ['a command assigned to a nested item', 'x[f(a)[0]] = !ls', 'x[f(a)[0]] = _0#'],
  ['a command assigned under a key with a bracket', 'x["a]"] = !ls', 'x["a]"] = _0#'],
  ['help on a nested item’s attribute', 'a.b[c[0]].d?', '...#########'],
  ['help on an item keyed by a quoted bracket', "a['\\']'].d?", '...########'],
  ['a timed call of `match` before a block', '%time match(a)\nif x:', '0;    match(a)\nif x:'],
  ['a command after a comment with a bracket', 'x = 1  # (\n!ls', 'x = 1  # (\n...'],
  ['a command after a quote left open', 's = "abc\n!ls', 's = "abc\n...'],
  ['a timed block', '%time for i in x: pass', '...###################'],
  ['help after', 'len?', '...#'],
  ['more help', 'np.linspace??', '...##########'],
  ['help before', '?print', '...###'],
  ['help on a magic', '%time?', '...###'],
  [
    'a continued command',
    '!pip install \\\n  numpy \\\n  scipy\nx',
    '...###########\n#########\n#######\nx',
  ],
  ['CRLF', '!ls\r\nx = 1\r\n%who\r\n', '...\r\nx = 1\r\n...#\r\n'],
  ['non-ASCII', '!echo é🪐\nimport é', '...######\nimport é'],
  ['a `%%` magic of another language', '%%bash\necho "hi\n\nls', '######\n########\n\n##'],
  ['`%%writefile`', '\n%%writefile a.py\n  x', '\n################\n###'],
  ['`%%time`', '%%time\nx = 1\n!ls', '######\nx = 1\n...'],
  ['`%%timeit` with options', '%%timeit -n 3\nf()', '#############\nf()'],
  ['`%%capture` naming its output', '%%capture out\nf()', 'out=_0#######\nf()'],
  ['an empty cell', '', ''],
];

/** Sources that are read as they are. */
const PYTHON = [
  's = """\n%not a magic\n!nor this\n"""',
  "s = '''\nwhat?\n'''",
  'x = (10\n% 3)',
  'x = [1,\n!y]',
  'x = 10 \\\n% 3',
  's = "a\\\n%b"',
  'x %= 3\ny != x\nz = x % y',
  '# %not\n#!nor?',
  'a = b == !c',
  'print("?")\nd = {"a?": 1}',
];

describe('maskPython', () => {
  it.each(CASES)('reads %s', (_, source, read) => {
    const { text } = maskPython(source);
    expect(text).toBe(read);
    expect(text).toHaveLength(source.length);
  });

  it.each(PYTHON)('leaves %j alone', source => {
    expect(maskPython(source).text).toBe(source);
  });

  it('finds the magic after a string that ends', () => {
    const before = "s = f'{a}' '# (' '\\' '\n";
    expect(maskPython(`${before}%ls`).text).toBe(`${before}...`);
  });

  /** Whether the diagnostic on the first `at` of `source` is dropped. */
  const ignored = (source: string, at: string, d: object) => {
    const from = source.indexOf(at);
    expect(from).toBeGreaterThanOrEqual(0);
    return maskPython(source).ignores({ message: '', ...d }, from, from + at.length);
  };
  const AWAIT = { source: 'Pyright', message: '"await" allowed only within async function' };
  const ASYNC = {
    source: 'basedpyright',
    message: 'Use of "async" not allowed outside of async function',
  };
  const PLE = {
    source: 'Ruff',
    code: 'PLE1142',
    message: '`await` should be used within an async function',
  };
  const F704 = { source: 'Ruff', code: 'F704', message: '`await` statement outside of a function' };
  const UNUSED = { source: 'Pyright', code: 'reportUnusedExpression' };

  it('drops top-level await, async for and async with', () => {
    for (const d of [AWAIT, PLE, F704]) {
      expect(ignored('await f()', 'await f()', d)).toBe(true);
      expect(ignored('if x:\n    y = await f()', 'await f()', d)).toBe(true);
      expect(ignored('def g():\n    pass\nawait f()', 'await f()', d)).toBe(true);
    }
    expect(ignored('async for x in y:\n    pass', 'async', ASYNC)).toBe(true);
    expect(ignored('for i in x:\n    async with y:\n        pass', 'async', ASYNC)).toBe(true);
    expect(ignored('def g(a=await f()):\n    pass', 'await', AWAIT)).toBe(true);
  });

  it('keeps await inside a def or class', () => {
    for (const source of [
      'def g():\n    await f()',
      'def g():\n    if x:\n        await f()',
      'def g(): await f()',
      'def g(\n    a: int,\n) -> None: await f()',
      'class C:\n    await f()',
      '@d\ndef g(x={1: 2}): await f()',
      'def g():\n# a note\n\n    await f()',
    ]) {
      expect(ignored(source, 'await f()', AWAIT), source).toBe(false);
      expect(ignored(source, 'await f()', PLE), source).toBe(false);
    }
    expect(
      ignored('yield 1', 'yield 1', {
        code: 'F704',
        message: '`yield` statement outside of a function',
      }),
    ).toBe(false);
  });

  it('drops an unused expression only on the cell’s last statement', () => {
    for (const code of ['reportUnusedExpression', 'B018', 'B015', 'E703']) {
      const d = { code };
      expect(ignored('x = 1\nx', '\nx', d)).toBe(false);
      expect(maskPython('x = 1\nx').ignores({ message: '', ...d }, 6, 7)).toBe(true);
      expect(maskPython('x\ny = 1').ignores({ message: '', ...d }, 0, 1)).toBe(false);
    }
    expect(ignored('a = 1\n[a,\n a]\n# done', '[a,', UNUSED)).toBe(true);
    expect(ignored('a; b.c', 'b.c', UNUSED)).toBe(true);
    expect(ignored('a; b.c', 'a', UNUSED)).toBe(false);
    expect(ignored('df.head();', 'df', UNUSED)).toBe(true);
    // Not shown: nested in a block, or followed by a command.
    expect(ignored('if x:\n    y', 'y', UNUSED)).toBe(false);
    expect(ignored('for i in x: y', 'y', UNUSED)).toBe(false);
    expect(ignored('y\n%matplotlib inline', 'y', UNUSED)).toBe(false);
  });

  it('takes `match` and `case` as names unless the line ends in `:`', () => {
    for (const source of [
      'match',
      'x = 1\nmatch[0]',
      'match.group()',
      'case',
      'match(a, b)  # c:',
      'match[1:2]',
      'match.group(":")',
      'match (\n x)',
      'match({1:\n2})',
    ]) {
      const from = source.indexOf(source.startsWith('x') ? '\n' : source[0]!);
      const d = { message: '', ...UNUSED };
      expect(maskPython(source).ignores(d, from + 1, source.length), source).toBe(true);
    }
    for (const source of [
      'match x:\n    case 1:\n        y',
      'match (\n    x\n):  # c\n    case _:\n        y',
      'match x \\\n:\n    case _:\n        y',
    ]) {
      expect(ignored(source, 'match', UNUSED), source).toBe(false);
    }
    // Still being typed, with no body yet.
    for (const source of ['match (\n    x\n):', 'match x \\\n:']) {
      expect(ignored(source, 'match', UNUSED), source).toBe(false);
    }
  });

  it('reads strings while looking for the `:` of `match`', () => {
    // A value: the `:` isn't the last thing.
    expect(ignored('match: "T"', 'match', UNUSED)).toBe(true);
    // Blocks, whose strings hold a quote.
    for (const source of ['match x.split("\\""):', 'match """a"b""":', "match '''it's''':"]) {
      expect(ignored(source, 'match', UNUSED), source).toBe(false);
    }
  });

  it.each(['x[[[[', 'a.a.a.', 'a,a,a,', 'x["', "x['\\"])(
    'reads a long line of %j without backtracking',
    piece => {
      const line = piece.repeat(Math.ceil(10_000 / piece.length));
      const started = performance.now();
      maskPython(line);
      maskPython(`${line}?`);
      // Far above what it takes, and far below what backtracking would.
      expect(performance.now() - started).toBeLessThan(500);
    },
  );

  it('looks past a comment after `;` for the last statement', () => {
    expect(ignored('x;  # done', 'x', UNUSED)).toBe(true);
  });

  it('keeps another tool’s message that reads like pyright’s', () => {
    expect(ignored('await f()', 'await f()', { ...AWAIT, source: 'other' })).toBe(false);
    expect(ignored('def g(x: int = await f()):\n    pass', 'await f()', AWAIT)).toBe(true);
  });

  it('drops what is said about text it wrote over', () => {
    expect(ignored('if x:\n    !ls', '!ls', { code: 'PIE790' })).toBe(true);
    expect(ignored('%time x', '%time', { code: 'E702' })).toBe(true);
    expect(ignored('%%bash\nls', 'ls', { code: 'F821' })).toBe(true);
    expect(ignored('!ls\nzz', 'zz', { code: 'F821' })).toBe(false);
  });

  it('knows the names IPython adds, and imports at the top of a cell', () => {
    for (const code of ['F821', 'reportUndefinedVariable']) {
      expect(ignored('display(1)', 'display', { code })).toBe(true);
      expect(ignored('get_ipython()', 'get_ipython', { code })).toBe(true);
      expect(ignored('displays(1)', 'displays', { code })).toBe(false);
    }
    const E402 = { code: 'E402' };
    expect(
      ignored('# setup\n%load_ext x\nimport a\nfrom b import c', 'from b import c', E402),
    ).toBe(true);
    expect(ignored('x = 1\nimport a', 'import a', E402)).toBe(false);
  });

  it.each(
    '_ __ ___ In Out exit quit _i _ii _iii _oh _ih _dh _1 _12 _i1 _i12 display get_ipython'.split(
      ' ',
    ),
  )('knows `%s`, which IPython defines', name => {
    for (const code of [
      'F821',
      'reportUndefinedVariable',
      'reportUnboundVariable',
      'reportPossiblyUnbound',
      'reportPossiblyUnboundVariable',
    ]) {
      expect(ignored(`x = ${name}`, name, { code }), code).toBe(true);
    }
  });

  it('keeps names that are only like IPython’s, and a local unbound in a `def`', () => {
    for (const name of ['____', '_x', '_iiii', '_o1', '_h', 'in_', 'Outs', 'a_1', '_1a']) {
      expect(ignored(`x = ${name}`, name, { code: 'F821' }), name).toBe(false);
    }
    const unbound = { code: 'reportUnboundVariable' };
    expect(ignored('def f():\n    print(_)\n    _ = 1', '_)', unbound)).toBe(false);
    expect(
      maskPython('def f():\n    g(_)\n    _ = 1').ignores({ message: '', ...unbound }, 15, 16),
    ).toBe(false);
    expect(ignored('x = zz\nzz = 1', 'zz', unbound)).toBe(false);
  });

  it('keeps other mistakes', () => {
    expect(ignored('zz', 'zz', { code: 'reportUndefinedVariable', source: 'Pyright' })).toBe(false);
  });
});

describe('maskPython’s masks', () => {
  it('knows the text written over, up to where Python starts again', () => {
    const { masks } = maskPython('%time f(x)');
    expect([masks(0, 0), masks(4, 4), masks(3, 7)]).toEqual([true, true, true]);
    expect([masks(5, 5), masks(5, 10), masks(8, 8)]).toEqual([false, false, false]);
    // Before it, nothing is.
    const later = maskPython('x\n!ls').masks;
    expect([later(0, 0), later(1, 1), later(2, 2), later(0, 2)]).toEqual([
      false,
      false,
      true,
      false,
    ]);
    expect(maskPython('%%bash\nls').masks(8, 8)).toBe(true);
  });
});
