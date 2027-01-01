// file.html, the Apple apps' text editor (ganymede#1502), with a stand-in for
// the app's `ganymedeFile` message handler: what the page tells the app, what
// the app can ask of it, and that it needs only its own bundle. No server.
import { expect, test, type Page } from '@playwright/test';
// The shapes of `src/lib/file-page.ts`, which the specs' TypeScript project
// doesn't compile.
type FileMessage = { type: string; [key: string]: unknown };
type FileContent = {
  text: string;
  name: string;
  path?: string;
  readOnly: boolean;
  generation: number;
  unlessEditedAfter?: number;
};
type FileText = { generation: number; revision: number; text: string };

declare global {
  interface Window {
    __ganymedeFile?: {
      set(content: FileContent): { accepted: boolean; revision: number };
      setName(name: string, path?: string): void;
      socket(event: { id: number; type: string; data?: string }): void;
      setWrap(on: boolean): void;
      setEmmetTab(on: boolean): void;
      keyboard(on: boolean): void;
      text(): FileText | null;
      command(name: string): boolean;
    };
    ganymedeSetTheme?: (setting: unknown) => void;
  }
}

type Told = Window & {
  told: FileMessage[];
  violations: string[];
};

/** Loads the page as the app does: its globals and handler set before it. */
async function open(page: Page, globals: Record<string, unknown> = {}) {
  await page.addInitScript(values => {
    const win = window as unknown as Told & { webkit: unknown };
    Object.assign(win, values);
    win.told = [];
    win.violations = [];
    win.webkit = {
      messageHandlers: { ganymedeFile: { postMessage: (m: FileMessage) => win.told.push(m) } },
    };
    document.addEventListener('securitypolicyviolation', e =>
      win.violations.push(`${e.violatedDirective} ${e.blockedURI}`),
    );
  }, globals);
  await page.goto('/file.html');
  await expect.poll(() => told(page)).toContainEqual({ type: 'ready' });
}

const told = (page: Page) => page.evaluate(() => (window as unknown as Told).told);

const set = (page: Page, content: Partial<FileContent> & { text: string }) =>
  page.evaluate(c => window.__ganymedeFile!.set(c), {
    name: 'moons.py',
    readOnly: false,
    generation: 1,
    ...content,
  });

const text = (page: Page) =>
  page.evaluate(() => window.__ganymedeFile!.text()) as Promise<FileText>;

test('tells the app of an edit at once, the text after it, and the save key', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => m.type() === 'error' && errors.push(m.text()));
  const origins = new Set<string>();
  page.on('request', r => origins.add(new URL(r.url()).origin));
  await open(page);
  await set(page, { text: 'def moons():\r\n    return 4\r\n' });

  const content = page.locator('.cm-content');
  await expect(content).toHaveAttribute('aria-label', 'moons.py');
  await expect(content).toHaveAttribute('autocorrect', 'off');
  await expect(content).toHaveAttribute('autocapitalize', 'off');
  await expect(content).toHaveAttribute('spellcheck', 'false');
  // Highlighted, from a chunk of the bundle.
  await expect(page.locator('.cm-line span').first()).toBeVisible();

  await content.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('# Io');
  const edits = async () => (await told(page)).filter(m => m.type === 'edited');
  await expect.poll(edits).toEqual([{ type: 'edited', generation: 1, revision: 1 }]);
  await expect
    .poll(async () => (await told(page)).filter(m => m.type === 'text').at(-1))
    .toMatchObject({ generation: 1, text: 'def moons():\r\n    return 4\r\n# Io' });
  expect(await told(page)).toContainEqual({ type: 'history', canUndo: true, canRedo: false });

  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => told(page)).toContainEqual({ type: 'save' });

  await page.evaluate(() => window.__ganymedeFile!.command('undo'));
  await expect.poll(async () => (await text(page)).text).not.toContain('# Io');
  await page.evaluate(() => window.__ganymedeFile!.command('redo'));
  await expect.poll(async () => (await text(page)).text).toContain('# Io');

  await page.evaluate(() => window.__ganymedeFile!.command('find'));
  await page.locator('.cm-search input[name=search]').pressSequentially('return');
  await page.evaluate(() => window.__ganymedeFile!.command('find-next'));
  await expect(page.locator('.cm-searchMatch-selected')).toHaveText('return');
  await page.evaluate(() => window.__ganymedeFile!.command('focus'));
  await expect(content).toBeFocused();

  expect(await page.evaluate(() => (window as unknown as Told).violations)).toEqual([]);
  expect(errors).toEqual([]);
  expect([...origins]).toEqual([new URL(page.url()).origin]);
});

test('loads nothing from anywhere else', async ({ page }) => {
  await open(page);
  await set(page, { text: '' });
  const refused = await page.evaluate(async () => {
    const image = new Image();
    image.src = 'https://example.invalid/io.png';
    const script = document.createElement('script');
    script.src = 'https://example.invalid/io.js';
    document.body.append(image, script);
    // Refused, as the test expects: the violation it raises is what's asserted.
    await fetch('/index.html').catch(() => {
      // The refusal is asserted below, through the violation event.
    });
    await new Promise(done => setTimeout(done, 200));
    return (window as unknown as Told).violations.map(v => v.split(' ')[0]);
  });
  expect(refused.sort()).toEqual(['connect-src', 'img-src', 'script-src-elem']);
});

test('refuses a text from disk when there are edits the app had not heard', async ({ page }) => {
  await open(page);
  await set(page, { text: 'one\n' });
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('mine ');
  const refused = await set(page, { text: 'theirs\n', generation: 2, unlessEditedAfter: 0 });
  expect(refused.accepted).toBe(false);
  expect(await text(page)).toMatchObject({ generation: 1, text: 'mine one\n' });
  const taken = await set(page, { text: 'theirs\n', generation: 3 });
  expect(taken).toEqual({ accepted: true, revision: 0 });
  expect(await text(page)).toEqual({ generation: 3, revision: 0, text: 'theirs\n' });
});

test('follows the theme, the code font and Wrap', async ({ page }) => {
  await open(page, {
    ganymedeTheme: { theme: 'ganymede', appearance: 'dark' },
    ganymedeCodeFont: { font: 'jetbrains-mono', size: 20 },
    ganymedeWrapCode: true,
  });
  await set(page, { text: `${'long '.repeat(400)}\n`, name: 'notes.log' });
  const content = page.locator('.cm-content');
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');
  await expect(content).toHaveCSS('font-size', '20px');
  await expect(content).toHaveCSS('font-family', /JetBrains Mono/);
  await expect(content).toHaveClass(/cm-lineWrapping/);
  const jupyterColor = () =>
    page.evaluate(() =>
      getComputedStyle(document.body).getPropertyValue('--jp-mirror-editor-variable-color'),
    );
  const dark = await jupyterColor();
  expect(dark).not.toBe('');
  await page.evaluate(() => {
    window.__ganymedeFile!.setWrap(false);
    window.ganymedeSetTheme!({ theme: 'ganymede', appearance: 'light' });
  });
  await expect(content).not.toHaveClass(/cm-lineWrapping/);
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'light');
  await expect(page.locator('body')).toHaveAttribute('data-jp-theme-light', 'true');
  await expect.poll(jupyterColor).not.toBe(dark);
});

test('Tab expands an Emmet abbreviation unless the app says it is off', async ({ page }) => {
  await open(page, { ganymedeEmmetTab: false });
  await set(page, { text: '', name: 'a.html' });
  await page.locator('.cm-content').click();
  await page.keyboard.type('ul>li*2');
  await page.keyboard.press('Tab');
  expect((await text(page)).text).toMatch(/^\s+ul>li\*2$/);
  await page.evaluate(() => window.__ganymedeFile!.setEmmetTab(true));
  await page.keyboard.press('Tab');
  await expect.poll(async () => (await text(page)).text).toContain('<li></li>');
  await page.evaluate(() => void window.__ganymedeFile!.command('undo'));
  expect((await text(page)).text).toMatch(/^\s+ul>li\*2$/);
});

test('undo in the find field is the field’s, not the file’s', async ({ page }) => {
  await open(page);
  await set(page, { text: 'one\n', name: 'notes.txt' });
  await page.locator('.cm-content').click();
  await page.keyboard.type('mine');
  const before = (await text(page)).text;
  await page.evaluate(() => window.__ganymedeFile!.command('find'));
  const field = page.locator('.cm-search input[name=search]');
  await field.fill('');
  await field.pressSequentially('moons');
  await page.evaluate(() => window.__ganymedeFile!.command('undo'));
  await expect(field).not.toHaveValue('moons');
  expect((await text(page)).text).toBe(before);
  await page.evaluate(() => window.__ganymedeFile!.command('focus'));
  await page.evaluate(() => window.__ganymedeFile!.command('undo'));
  await expect.poll(async () => (await text(page)).text).toBe('one\n');
});

test('selecting all from a menu takes the whole of a long file', async ({ page }) => {
  await open(page);
  const long = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
  await set(page, { text: long, name: 'long.txt' });
  await page.locator('.cm-content').click();
  // What WebKit's Select All does: the DOM's, not a key the editor binds.
  await page.evaluate(() => document.execCommand('selectAll'));
  await page.keyboard.type('x');
  // All 5000 lines went, not the screenful that is in the DOM.
  await expect.poll(async () => (await text(page)).text.trim()).toBe('x');
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 700 } });

  test('text is 16px at least, and the cursor stays above a keyboard', async ({ page }) => {
    await open(page, { ganymedeCodeFont: { font: 'system', size: 12 } });
    const long = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
    await set(page, { text: long, name: 'long.txt' });
    await expect(page.locator('.cm-content')).toHaveCSS('font-size', '16px');
    await page
      .locator('.cm-line')
      .filter({ hasText: /^line 30$/ })
      .tap();
    // Chromium has no keyboard to show: a smaller viewport stands in for it.
    await page.setViewportSize({ width: 390, height: 300 });
    await expect
      .poll(() => page.evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect().bottom))
      .toBeLessThanOrEqual(300);
    // The key row takes the bottom 48px of what is left.
    await expect(page.locator('#file-root')).toHaveCSS('height', '252px');
  });

  test('has a row of keys over the keyboard, and keeps the last line above it', async ({
    page,
  }) => {
    await open(page);
    const long = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
    await set(page, { text: long, name: 'long.txt' });
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+End');
    const row = page.getByRole('toolbar', { name: 'Keys' });
    await expect(row).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 300 });
    await expect(row).toBeVisible();
    await expect(row.getByRole('button', { name: 'Run the cell' })).toHaveCount(0);
    await expect.poll(() => told(page)).toContainEqual({ type: 'typing', on: true });

    /** How far the last line ends above the row's top. */
    const clear = async () => {
      const line = await page.locator('.cm-line', { hasText: /line 79/ }).boundingBox();
      return (await row.boundingBox())!.y - (line!.y + line!.height);
    };
    await expect.poll(clear).toBeGreaterThanOrEqual(0);
    await row.getByRole('button', { name: 'Tab' }).tap();
    await row.getByRole('button', { name: '(' }).tap();
    await expect.poll(async () => (await text(page)).text).toMatch(/\n {4}line 79\(\)$/);
    await expect(page.locator('.cm-content')).toBeFocused();
    await expect.poll(clear).toBeGreaterThanOrEqual(0);

    // The iPhone app's word on the keyboard replaces the page's measure.
    await page.evaluate(() => window.__ganymedeFile!.keyboard(false));
    await expect(row).toHaveCount(0);
    await expect(page.locator('#file-root')).toHaveCSS('height', '300px');
    await page.evaluate(() => window.__ganymedeFile!.keyboard(true));
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: 'Hide keyboard' }).tap();
    await expect(row).toHaveCount(0);
    await expect(page.locator('.cm-content')).not.toBeFocused();
    await expect.poll(() => told(page)).toContainEqual({ type: 'typing', on: false });
    expect(await page.evaluate(() => (window as unknown as Told).violations)).toEqual([]);
  });
});

test('asks the app about language servers, and loads their client only for a file they have', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const scripts: string[] = [];
  page.on('request', r => scripts.push(r.url()));
  await page.addInitScript(() => {
    // The app and, behind it, a server that marks the first word and knows it.
    type Question = { ask: string; id: number; data: string; path?: string };
    type Request = { id?: number; method: string; params: { textDocument?: { uri: string } } };
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } };
    const asked: Question[] = [];
    const say = (id: number, message: object) =>
      window.__ganymedeFile!.socket({ id, type: 'message', data: JSON.stringify(message) });
    const answers: Record<string, unknown> = {
      initialize: {
        capabilities: {
          textDocumentSync: 1,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
        },
      },
      'textDocument/hover': {
        contents: { kind: 'markdown', value: '**Four** moons\n\n```python\nmoon: int\n```' },
      },
      'textDocument/definition': { uri: 'file:///root/lib/m.py', range },
      'textDocument/references': ['src/a.py', 'lib/m.py'].map(path => ({
        uri: `file:///root/${path}`,
        range,
      })),
    };
    const postMessage = (question: Question): Promise<unknown> => {
      asked.push(question);
      const { ask, id } = question;
      if (ask === 'status') {
        return Promise.resolve({
          rootUri: 'file:///root',
          workspaceFolders: true,
          specs: { py: { languages: ['python'], mime_types: [] } },
        });
      }
      if (ask === 'list') return Promise.resolve([{ name: 'pyproject.toml', type: 'file' }]);
      if (ask === 'read') return Promise.resolve('moon = 4  # full\n');
      if (ask === 'connect') {
        setTimeout(() => window.__ganymedeFile!.socket({ id, type: 'open' }));
      }
      if (ask === 'send') {
        const { id: request, method, params } = JSON.parse(question.data) as Request;
        if (request !== undefined && method in answers) {
          setTimeout(() => say(id, { jsonrpc: '2.0', id: request, result: answers[method] }));
        }
        if (method === 'textDocument/didOpen') {
          const diagnostics = [{ range, severity: 1, message: 'No such moon' }];
          const about = { uri: params.textDocument!.uri, diagnostics };
          const publish = { method: 'textDocument/publishDiagnostics', params: about };
          setTimeout(() => say(id, { jsonrpc: '2.0', ...publish }));
        }
      }
      return Promise.resolve(null);
    };
    const win = window as unknown as {
      webkit: { messageHandlers: object };
      asked: Question[];
    };
    win.asked = asked;
    // `open` sets the rest of `webkit` after this.
    let webkit = { messageHandlers: {} };
    Object.defineProperty(window, 'webkit', {
      get: () => webkit,
      set: (value: typeof webkit) => {
        webkit = { messageHandlers: { ...value.messageHandlers, ganymedeServer: { postMessage } } };
      },
    });
  });
  const asked = () =>
    page.evaluate(() =>
      (window as unknown as { asked: { ask: string; path?: string }[] }).asked.map(q =>
        q.path === undefined ? q.ask : `${q.ask} ${q.path}`,
      ),
    );
  await open(page);
  await set(page, { text: 'moon\n', name: 'a.txt', path: 'src/a.txt' });
  await expect.poll(asked).toEqual(['status']);
  await expect(page.locator('.cm-content')).toContainText('moon');
  const client = () => scripts.filter(url => /file-servers|hover-rendermime/.test(url)).length;
  expect(client()).toBe(0);

  await page.evaluate(() => window.__ganymedeFile!.setName('a.py', 'src/a.py'));
  await expect(page.locator('.cm-lintRange-error')).toHaveText('moon');
  expect(client()).toBeGreaterThan(0);
  expect(await asked()).toContain('list src');

  await page.locator('.cm-lintRange-error').hover();
  const hover = page.locator('.cm-hover-help');
  await expect(hover.locator('strong')).toHaveText('Four');
  await expect(hover.locator('code')).toContainText('moon: int');

  await page.locator('.cm-content').click();
  await page.keyboard.press('F12');
  await expect
    .poll(() => told(page))
    .toContainEqual({ type: 'open', path: 'lib/m.py', line: 0, character: 0 });

  // The list of references (#1573), under an editor that makes room for it.
  const list = () =>
    scripts.filter(url => /file-references|ReferencesPanel|jsx-runtime/.test(url)).length;
  expect(list()).toBe(0);
  const height = () => page.locator('#file-root').evaluate(e => e.clientHeight);
  const before = await height();
  await page.keyboard.press('Shift+F12');
  const panel = page.getByRole('region', { name: '2 references to moon in 2 files' });
  await expect(panel).toContainText('moon = 4 # full');
  expect(list()).toBeGreaterThan(0);
  expect(await height()).toBeLessThan(before);
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(panel.locator('button.reference').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(page.locator('.cm-content')).toBeFocused();
  expect(await height()).toBe(before);
  expect(await page.evaluate(() => (window as unknown as Told).violations)).toEqual([]);
  expect(errors).toEqual([]);
});
