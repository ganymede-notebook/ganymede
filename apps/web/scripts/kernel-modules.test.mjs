import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileName, kernelModules, PACKAGES, SOURCES } from './kernel-modules.ts';

// A bundle holds its package's dependencies too, so an update to one of them
// has to change the URL, or a web view may keep running its cached copy (#1240).
test('a bundle is renamed when only the lockfile changes', () => {
  const before = fileName('linkedom', '{"htmlparser2":"10.1.0"}');
  const after = fileName('linkedom', '{"htmlparser2":"12.0.0"}');
  expect(before).toMatch(/^linkedom-\d+\.\d+\.\d+-[0-9a-f]{8}\.js$/);
  expect(after).not.toBe(before);
  expect(fileName('linkedom', '{"htmlparser2":"10.1.0"}')).toBe(before);
});

test("a scoped package's name has no slash", () => {
  expect(fileName('@duckdb/duckdb-wasm', '')).toMatch(/^duckdb-duckdb-wasm-/);
});

test("the plugin names each bundle by package-lock.json's text", () => {
  const plugin = kernelModules();
  const source = plugin.load(plugin.resolveId('virtual:kernel-modules'));
  const map = JSON.parse(source.match(/^export default (.*);$/)[1]);
  const lockfile = readFileSync(join(process.cwd(), 'package-lock.json'), 'utf8');
  expect(PACKAGES['npm:linkedom@0.18']).toBe('linkedom');
  expect(map).toEqual(
    Object.fromEntries(
      Object.entries(PACKAGES).map(([specifier, name]) => [
        specifier,
        `/kernel-modules/${fileName(name, lockfile)}`,
      ]),
    ),
  );
});

// The probe package keeps its version and leaves the lockfile alone, so only
// its source says that it changed (#1240, #1329).
test("this repository's package is renamed when only its source changes", () => {
  const name = '@ganymede-notebook/probe';
  const before = fileName(name, '{}', 'export const a = 1;');
  expect(fileName(name, '{}', 'export const a = 2;')).not.toBe(before);
  const source = readFileSync(join(process.cwd(), SOURCES[name]), 'utf8');
  expect(fileName(name, '{}')).toBe(fileName(name, '{}', source));
});

test('both specifiers of the probe package map to one bundle', () => {
  const plugin = kernelModules();
  const source = plugin.load(plugin.resolveId('virtual:kernel-modules'));
  const map = JSON.parse(source.match(/^export default (.*);$/)[1]);
  expect(map['@ganymede-notebook/probe']).toMatch(
    /ganymede-notebook-probe-0\.0\.0-[0-9a-f]{8}\.js$/,
  );
  expect(map['npm:@ganymede-notebook/probe']).toBe(map['@ganymede-notebook/probe']);
});

test('the dev server watches the source, so the map is loaded again after an edit', () => {
  const watched = [];
  const plugin = kernelModules();
  plugin.load.call({ addWatchFile: path => watched.push(path) }, '\0virtual:kernel-modules');
  expect(watched).toEqual([join(process.cwd(), 'packages/probe/src/mod.ts')]);
});

test('the dev server serves the probe bundle, and nothing else there', async () => {
  const plugin = kernelModules();
  plugin.configResolved({ base: '/' });
  let handle;
  plugin.configureServer({ middlewares: { use: f => (handle = f) } });
  const source = plugin.load(plugin.resolveId('virtual:kernel-modules'));
  const map = JSON.parse(source.match(/^export default (.*);$/)[1]);
  const get = url =>
    new Promise((resolve, reject) => {
      const headers = {};
      const res = {
        setHeader: (name, value) => (headers[name] = value),
        end: text => resolve({ headers, text }),
      };
      handle({ url }, res, err => (err ? reject(err) : resolve(undefined)));
    });
  const served = await get(`${map['@ganymede-notebook/probe']}?v=1`);
  expect(served.headers).toEqual({ 'Content-Type': 'text/javascript' });
  expect(served.text).toContain('Jupyter.display');
  expect(await get('/kernel-modules/nothing.js')).toBeUndefined();
}, 60_000);
