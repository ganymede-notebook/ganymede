// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { Contents, KernelSpec } from '@jupyterlab/services';
import {
  addExamples,
  copyExamples,
  exampleNames,
  examplesKernel,
  prepare,
  pythonKernel,
} from './examples';
import {
  agentNames,
  classifyProvenance,
  isJournalNotebook,
  requestAnswer,
  requestState,
  revisionsOf,
  sourceOf,
} from './journal';
import { DATA_FILES, NOTEBOOKS } from './example-notebooks';
// The script that builds the notebooks from examples/src (#414).
// @ts-expect-error: a plain .mjs script, with no types.
import * as script from '../../scripts/examples.mjs';

const {
  buildNotebook,
  guides,
  languageOf,
  notebookName,
  parseGuide,
  parseSource,
  rebuild,
  serialize,
  snapshotViews,
  sources,
} = script;

type Cell = {
  id: string;
  cell_type: string;
  source: string | string[];
  metadata: Record<string, unknown>;
  execution_count?: number | null;
  outputs?: { output_type: string }[];
};
type Notebook = {
  nbformat: number;
  metadata: { kernelspec: { name: string } };
  cells: Cell[];
};
type Source = {
  stem: string;
  cells: { cell_type: string; source: string; run?: boolean; error?: boolean }[];
};

const read = (name: string): Notebook => JSON.parse(readFileSync(`examples/${name}`, 'utf8'));

describe('the example notebooks', () => {
  const all = sources() as Source[];

  it('are built from every source, in order', () => {
    expect(exampleNames(NOTEBOOKS)).toEqual(all.map(s => notebookName(s.stem, s.cells)));
    expect(exampleNames(NOTEBOOKS)[0]).toBe('01 Start Here.ipynb');
  });

  it('read only data files that are copied with them', () => {
    for (const { stem, cells } of all) {
      const read = cells
        .filter(c => c.cell_type === 'code')
        .flatMap(c => [
          ...c.source.matchAll(/(?:\bfrom |\bload\("\w+", |\bread_csv\()['"]([\w-]+\.\w+)['"]/g),
        ])
        .map(m => m[1]);
      for (const name of read) expect(Object.keys(DATA_FILES), stem).toContain(name);
    }
  });

  it('match their sources (node scripts/examples.mjs --run)', () => {
    for (const { stem, cells } of all) {
      const name = notebookName(stem, cells);
      expect(readFileSync(`examples/${name}`, 'utf8'), name).toBe(
        serialize(rebuild(stem, cells, `examples/${name}`)),
      );
    }
  });

  it('keep their outputs when a cell is added before them', () => {
    const { stem, cells } = all[0];
    const path = `examples/${notebookName(stem, cells)}`;
    const added = [{ cell_type: 'markdown', source: 'New.' }, ...cells];
    const nb = rebuild(stem, added, path);
    const was = read(notebookName(stem, cells));
    expect(nb.cells.slice(1).map((c: { outputs?: unknown }) => c.outputs)).toEqual(
      was.cells.map((c: { outputs?: unknown }) => c.outputs),
    );
  });

  it('save a snapshot with every widget, for the docs site', () => {
    const view = 'application/vnd.jupyter.widget-view+json';
    for (const name of exampleNames(NOTEBOOKS)) {
      const outputs = read(name).cells.flatMap(c => c.outputs ?? []) as {
        data?: Record<string, unknown>;
        metadata?: { docs?: { state?: object } };
      }[];
      for (const o of outputs.filter(o => o.data?.[view]))
        expect(o.metadata?.docs?.state, name).toBeTypeOf('object');
    }
  });

  it("snapshot each of a cell's widgets, and what was sent to the first", () => {
    const view = (model_id: string) => ({
      data: { 'application/vnd.jupyter.widget-view+json': { model_id } },
      metadata: {} as { docs?: unknown },
    });
    const views = [view('a'), view('b')];
    snapshotViews(
      views,
      { snapshot: (id: string) => ({ state: { id } }) },
      { sent: 'a click', sends: { type: 'send' } },
    );
    expect(views.map(v => v.metadata.docs)).toEqual([
      { state: { id: 'a' }, view_sent: 'a click', view_sends: { type: 'send' } },
      { state: { id: 'b' } },
    ]);
  });

  it('show no build-server URLs in tracebacks', () => {
    for (const name of exampleNames(NOTEBOOKS)) {
      expect(NOTEBOOKS[name], name).not.toMatch(/127\.0\.0\.1|localhost:/);
    }
  });

  it('carry the outputs of every cell that runs', () => {
    for (const { stem, cells } of all) {
      const name = notebookName(stem, cells);
      const nb = read(name);
      expect(nb.nbformat).toBe(4);
      expect(nb.metadata.kernelspec.name).toBe(
        languageOf(cells) === 'python' ? 'python' : 'cdp-browser',
      );
      cells.forEach((cell, i) => {
        if (cell.cell_type !== 'code') return;
        const saved = nb.cells[i];
        const where = `${name}, cell ${i + 1}`;
        if (!cell.run) {
          expect(saved.execution_count, where).toBeNull();
          expect(saved.outputs, where).toEqual([]);
          return;
        }
        expect(saved.execution_count, `${where} has not run`).not.toBeNull();
        const failed = saved.outputs!.some(o => o.output_type === 'error');
        expect(failed, where).toBe(!!cell.error);
      });
    }
  });
});

describe('the notebooks behind the guides', () => {
  const all = guides() as (Source & { path: string })[];

  it('match their pages, and every cell ran (node scripts/examples.mjs --run probe-guide)', () => {
    expect(all.length).toBeGreaterThan(0);
    for (const { stem, cells, path } of all) {
      const saved = readFileSync(path, 'utf8');
      expect(cells.length, stem).toBeGreaterThan(0);
      expect(saved, stem).toBe(serialize(rebuild(stem, cells, path)));
      for (const cell of (JSON.parse(saved) as Notebook).cells) {
        expect(cell.execution_count, `${stem}: ${String(cell.source)}`).not.toBeNull();
        expect(cell.outputs!.some(o => o.output_type === 'error')).toBe(false);
      }
    }
  });

  it('save a widget as the message to it left it', () => {
    const { path } = all.find(g => g.stem === 'probe-guide')!;
    const saved = JSON.parse(readFileSync(path, 'utf8')) as {
      cells: { outputs: { metadata?: { docs?: { state: Record<string, unknown> } } }[] }[];
    };
    const [form] = saved.cells.flatMap(c => c.outputs).flatMap(o => o.metadata?.docs ?? []);
    expect(form!.state.answer).toMatchObject({ html: expect.stringContaining('200') });
    expect(Object.keys(form!.state).filter(k => k.startsWith('_'))).toEqual([]);
  });

  it('are out of date once the page sends a widget something else', () => {
    const { stem, cells, path } = all.find(g => g.stem === 'probe-guide')!;
    const saved = readFileSync(path, 'utf8');
    const change = (to: object) => cells.map(c => ('sends' in c ? { ...c, ...to } : c));
    for (const to of [{ sent: 'a click' }, { sends: { type: 'send', values: [] } }]) {
      expect(serialize(rebuild(stem, change(to), path))).not.toBe(saved);
    }
  });

  it('take only the `ts cell` fences, with what each view sends', () => {
    const page =
      '```ts no-run\na\n```\n\n```ts cell\nb\n```\n\n<!-- view sends for a click: {"type":"x"} -->\n\n```ts cell\nc\n```\n';
    expect(parseGuide(page)).toMatchObject([
      { source: 'b', sent: 'a click', sends: { type: 'x' } },
      { source: 'c' },
    ]);
    expect(() => parseGuide('<!-- view sends for a click: {} -->')).toThrow('no cell before it');
  });
});

describe('a source', () => {
  it('takes a ```sql fence as a code cell, and only with its %%sql line', () => {
    const source = 'A query:\n\n```sql\n%%sql --out rows\nselect 1\n```\n\n```ts\nrows;\n```\n';
    expect(parseSource(source)).toMatchObject([
      { cell_type: 'markdown' },
      { cell_type: 'code', source: '%%sql --out rows\nselect 1', run: true, error: false },
      { cell_type: 'code', source: 'rows;' },
    ]);
    expect(parseSource('```sql no-run\n%%sql\nselect 1\n```')[0]).toMatchObject({ run: false });
    expect(() => parseSource('```sql\nselect 1\n```')).toThrow('starts with a %%sql line');
    expect(() => parseSource('```sql\n%%sql\nselect 1')).toThrow('```sql fence is not closed');
  });
});

describe('the journal example', () => {
  const { cells } = read('16 A Journal with an Agent.ipynb');

  it('opens as a journal, with a request answered by an agent and a revised answer', () => {
    expect(isJournalNotebook({}, cells)).toBe(true);
    const requests = cells.filter(c => requestState(c, agentNames(cells)));
    expect(requests.map(c => requestState(c))).toEqual(['answered']);
    const answer = cells.find(c => c.id === requestAnswer(requests[0]))!;
    expect(classifyProvenance(answer).kind).toBe('note');
    expect(String(sourceOf(answer))).toMatch(/^\*\*No\./);
    expect(cells.map(c => revisionsOf(c).length).filter(Boolean)).toEqual([2]);
  });

  it('has cell metadata only where its source gives some', () => {
    const [a, b] = parseSource(
      'A\n\n<!-- cell {"agent": {"by": "x"}} -->\n\nB\n\n<!-- cell -->\n\nC',
    );
    expect([a.ganymede, b.ganymede]).toEqual([undefined, { agent: { by: 'x' } }]);
    const [code, after] = parseSource('<!-- cell {"agent": {}} -->\n\n```ts\n1\n```\n\nA person.');
    expect([code.ganymede, after.ganymede]).toEqual([{ agent: {} }, undefined]);
  });
});

describe('a Python source', () => {
  it('makes a Python notebook of its py cells', () => {
    const cells = parseSource('# P\n\n```py\n1 + 1\n```\n\n```py no-run\n%pip install x\n```');
    expect(cells.map((c: { run?: boolean }) => c.run)).toEqual([undefined, true, false]);
    expect(buildNotebook('20-p', cells).metadata).toMatchObject({
      kernelspec: { name: 'python', language: 'python' },
      language_info: { name: 'python' },
    });
  });

  it('has no other cells', () => {
    expect(() => parseSource('```py\n1\n```\n\n```ts\n1\n```')).toThrow(/one kernel/);
  });
});

const spec = (name: string, language = 'typescript') => ({
  name,
  display_name: name.toUpperCase(),
  language,
  argv: [],
  resources: {},
});

describe('examplesKernel', () => {
  it('asks for the kernel the app runs itself when there is one', () => {
    const specs = {
      default: 'cdp-node',
      kernelspecs: { 'cdp-node': spec('cdp-node'), 'cdp-browser': spec('cdp-browser') },
    } as KernelSpec.ISpecModels;
    expect(examplesKernel(specs).name).toBe('cdp-browser');
  });

  it('else a TypeScript kernel, as for the sample', () => {
    const specs = {
      default: 'python3',
      kernelspecs: { python3: spec('python3', 'python'), 'cdp-node': spec('cdp-node') },
    } as KernelSpec.ISpecModels;
    expect(examplesKernel(specs).name).toBe('cdp-node');
  });
});

describe('pythonKernel', () => {
  const own = { name: 'python', display_name: 'Python (Pyodide)', language: 'python' };
  const specs = (...names: string[]) =>
    ({
      default: 'python3',
      kernelspecs: {
        'cdp-browser': spec('cdp-browser'),
        ...Object.fromEntries(names.map(n => [n, spec(n, 'python')])),
      },
    }) as KernelSpec.ISpecModels;

  it("asks for the app's Python, which has the packages, before the default one", () => {
    expect(pythonKernel(own, specs('conda', 'python3', 'python')).name).toBe('python');
  });

  it('else another Python kernel, the default first, and never a TypeScript one', () => {
    expect(pythonKernel(own, specs('conda', 'python3')).name).toBe('python3');
    expect(pythonKernel(own, specs('conda')).name).toBe('conda');
    expect(pythonKernel(own, specs())).toEqual(own);
    expect(pythonKernel(own, null)).toEqual(own);
    expect(pythonKernel(own, { ...specs('conda'), default: 'cdp-browser' }).name).toBe('conda');
    const named = { ...specs('conda').kernelspecs, python: spec('python', 'typescript') };
    expect(pythonKernel(own, { default: '', kernelspecs: named }).name).toBe('conda');
  });
});

describe('prepare', () => {
  it('marks code cells trusted and sets the kernel', () => {
    const text = JSON.stringify({
      metadata: { kernelspec: { name: 'cdp-browser', language: 'typescript' } },
      cells: [
        { cell_type: 'markdown', metadata: {} },
        { cell_type: 'code', metadata: { tags: ['x'] } },
      ],
    });
    const specs = { default: '', kernelspecs: { 'cdp-node': spec('cdp-node') } };
    const nb = prepare(text, specs as unknown as KernelSpec.ISpecModels);
    expect(nb.metadata.kernelspec).toEqual({
      name: 'cdp-node',
      display_name: 'CDP-NODE',
      language: 'typescript',
    });
    expect(nb.cells[0].metadata).toEqual({});
    expect(nb.cells[1].metadata).toEqual({ tags: ['x'], trusted: true });
  });
});

/** A contents manager over the paths at `existing`. */
function contents(existing: string[] = []) {
  const files = new Map<string, unknown>(existing.map(p => [p, null]));
  return {
    files,
    get: vi.fn(async (path: string) => {
      if (!files.has(path)) throw new Error(`Could not find file with path ${path}`);
      return { path, type: files.get(path) === null ? 'directory' : 'notebook' };
    }),
    newUntitled: vi.fn(async ({ path }: { path: string }) => {
      const made = path ? `${path}/Untitled Folder` : 'Untitled Folder';
      files.set(made, null);
      return { path: made };
    }),
    rename: vi.fn(async (from: string, to: string) => {
      files.delete(from);
      files.set(to, null);
      return { path: to };
    }),
    delete: vi.fn(async (path: string) => {
      files.delete(path);
    }),
    save: vi.fn(async (path: string, model: Partial<Contents.IModel>) => {
      files.set(path, model.content);
      return { path };
    }),
  };
}

describe('copyExamples', () => {
  it('copies every notebook into a new Examples folder', async () => {
    const c = contents();
    const first = await copyExamples(c as unknown as Contents.IManager, 'work', null);
    expect(first).toBe('work/Examples/01 Start Here.ipynb');
    expect(c.rename).toHaveBeenCalledWith('work/Untitled Folder', 'work/Examples');
    const saved = [...c.files.keys()].filter(p => p.endsWith('.ipynb'));
    expect(saved).toEqual(exampleNames(NOTEBOOKS).map(n => `work/Examples/${n}`));
    const nb = c.files.get(first) as Notebook;
    expect(
      nb.cells.filter(cell => cell.cell_type === 'code').every(cell => cell.metadata.trusted),
    ).toBe(true);
  });

  it("asks for kernels the backend has, each in its notebook's language", async () => {
    const c = contents();
    const specs = {
      default: 'cdp-node',
      kernelspecs: { 'cdp-node': spec('cdp-node'), python3: spec('python3', 'python') },
    } as KernelSpec.ISpecModels;
    await copyExamples(c as unknown as Contents.IManager, '', specs);
    const kernel = (name: string) =>
      (c.files.get(`Examples/${name}.ipynb`) as Notebook).metadata.kernelspec.name;
    expect(kernel('01 Start Here')).toBe('cdp-node');
    expect(kernel('15 Python')).toBe('python3');
  });

  it('copies the data files the notebooks read beside them', async () => {
    const c = contents();
    await copyExamples(c as unknown as Contents.IManager, 'work', null);
    expect(Object.keys(DATA_FILES)).toContain('runs.csv');
    for (const [name, text] of Object.entries(DATA_FILES)) {
      expect(c.files.get(`work/Examples/${name}`), name).toBe(text);
      expect(c.save).toHaveBeenCalledWith(
        `work/Examples/${name}`,
        expect.objectContaining({ type: 'file', format: 'text' }),
      );
    }
  });

  it('numbers the folder when one is already there', async () => {
    const c = contents(['Examples', 'Examples 2']);
    const first = await copyExamples(c as unknown as Contents.IManager, '', null);
    expect(first).toBe('Examples 3/01 Start Here.ipynb');
  });

  it('removes its new folder when the name is taken meanwhile', async () => {
    const c = contents();
    c.rename.mockRejectedValueOnce(new Error('File already exists: Examples'));
    await expect(copyExamples(c as unknown as Contents.IManager, '', null)).rejects.toThrow(
      'already exists',
    );
    expect(c.delete).toHaveBeenCalledWith('Untitled Folder');
    expect([...c.files.keys()]).toEqual([]);
  });
});

describe('addExamples', () => {
  it('copies the examples into Examples when it is missing', async () => {
    const c = contents();
    const folder = await addExamples(c as unknown as Contents.IManager, '', null);
    expect(folder).toBe('Examples');
    expect(c.files.has('Examples/01 Start Here.ipynb')).toBe(true);
  });

  it('copies beside a file named Examples', async () => {
    const c = contents(['Examples']);
    c.get.mockImplementation(async (path: string) => {
      if (!c.files.has(path)) throw new Error(`Could not find file with path ${path}`);
      return { path, type: path === 'Examples' ? 'file' : 'directory' };
    });
    expect(await addExamples(c as unknown as Contents.IManager, '', null)).toBe('Examples 2');
    expect(c.files.has('Examples 2/01 Start Here.ipynb')).toBe(true);
  });

  it('leaves an earlier copy beside a file named Examples', async () => {
    const c = contents(['Examples', 'Examples 2']);
    c.get.mockImplementation(async (path: string) => {
      if (!c.files.has(path)) throw new Error(`Could not find file with path ${path}`);
      return { path, type: path === 'Examples' ? 'file' : 'directory' };
    });
    expect(await addExamples(c as unknown as Contents.IManager, '', null)).toBeNull();
    expect(c.save).not.toHaveBeenCalled();
  });

  it('leaves a folder that is already there and copies nothing', async () => {
    const c = contents(['work/Examples']);
    expect(await addExamples(c as unknown as Contents.IManager, 'work', null)).toBeNull();
    expect(c.newUntitled).not.toHaveBeenCalled();
    expect(c.save).not.toHaveBeenCalled();
  });
});

describe('multi-root examples target resolution (#465)', () => {
  function multiRootContents(
    mounts: { name: string; writable: boolean }[],
    existing: string[] = [],
  ) {
    const base = contents(existing);
    const origGet = base.get;
    base.get = vi.fn(async (path: string) => {
      if (path === '') {
        return {
          path: '',
          name: '',
          type: 'directory',
          writable: false,
          content: mounts.map(m => ({
            path: m.name,
            name: m.name,
            type: 'directory',
            writable: m.writable,
          })),
        };
      }
      return origGet(path);
    });
    const origNewUntitled = base.newUntitled;
    base.newUntitled = vi.fn(async ({ path }: { path: string }) => {
      if (path === '') {
        throw Object.assign(new Error('Forbidden'), { response: { status: 403 } });
      }
      return origNewUntitled({ path });
    });
    return base;
  }

  it('copyExamples targets writable Ganymede when at read-only virtual root', async () => {
    const mounts = [
      { name: 'Archive', writable: false },
      { name: 'Work', writable: true },
      { name: 'Ganymede', writable: true },
    ];
    const c = multiRootContents(mounts);
    const first = await copyExamples(c as unknown as Contents.IManager, '', null);
    expect(first).toBe('Ganymede/Examples/01 Start Here.ipynb');
    expect(c.newUntitled).toHaveBeenCalledWith({ type: 'directory', path: 'Ganymede' });
    expect(c.files.has('Ganymede/Examples/01 Start Here.ipynb')).toBe(true);
  });

  it('copyExamples falls back to the first writable mount when Ganymede is absent or read-only', async () => {
    const mounts = [
      { name: 'Archive', writable: false },
      { name: 'Ganymede', writable: false },
      { name: 'Work', writable: true },
    ];
    const c = multiRootContents(mounts);
    const first = await copyExamples(c as unknown as Contents.IManager, '', null, mounts);
    expect(first).toBe('Work/Examples/01 Start Here.ipynb');
    expect(c.newUntitled).toHaveBeenCalledWith({ type: 'directory', path: 'Work' });
  });

  it('copyExamples throws a clean error when no writable mount exists', async () => {
    const mounts = [{ name: 'Archive', writable: false }];
    const c = multiRootContents(mounts);
    await expect(copyExamples(c as unknown as Contents.IManager, '', null, mounts)).rejects.toThrow(
      /No writable folder/,
    );
    expect(c.newUntitled).not.toHaveBeenCalled();

    const empty = multiRootContents([]);
    await expect(copyExamples(empty as unknown as Contents.IManager, '', null)).rejects.toThrow(
      /No writable folder/,
    );
    expect(empty.newUntitled).not.toHaveBeenCalled();
  });

  it('addExamples targets writable Ganymede or first writable mount, and skips if already present', async () => {
    const mounts = [
      { name: 'Work', writable: true },
      { name: 'Ganymede', writable: true },
    ];
    const c = multiRootContents(mounts);
    expect(await addExamples(c as unknown as Contents.IManager, '', null, mounts)).toBe(
      'Ganymede/Examples',
    );
    expect(c.files.has('Ganymede/Examples/01 Start Here.ipynb')).toBe(true);

    // Calling again finds Ganymede/Examples and returns null without writing.
    c.newUntitled.mockClear();
    expect(await addExamples(c as unknown as Contents.IManager, '', null, mounts)).toBeNull();
    expect(c.newUntitled).not.toHaveBeenCalled();
  });

  it('addExamples returns a clean error when no writable mount exists, and keeps explicit dir', async () => {
    const ro = [{ name: 'Archive', writable: false }];
    const c = multiRootContents(ro);
    await expect(addExamples(c as unknown as Contents.IManager, '', null, ro)).rejects.toThrow(
      /No writable folder/,
    );

    const w = multiRootContents([
      { name: 'Ganymede', writable: true },
      { name: 'Work', writable: true },
    ]);
    expect(await addExamples(w as unknown as Contents.IManager, 'Work/sub', null)).toBe(
      'Work/sub/Examples',
    );
  });
});
