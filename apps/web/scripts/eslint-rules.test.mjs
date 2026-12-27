// @vitest-environment node
import { readFileSync } from 'node:fs';
import { RuleTester } from 'eslint';
import { describe, expect, it } from 'vitest';
import rules, { STORAGE_MODULES } from './eslint-rules.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester().run('no-silent-catch', rules.rules['no-silent-catch'], {
  valid: [
    'p.catch(() => { /* Closed already. */ });',
    'p.catch(() => {\n  // Closed already.\n});',
    'p.catch(e => report(e));',
    'p.catch(() => { count++; });',
    'p.catch(() => null);',
    'p.catch(() => /* Gone already. */ undefined);',
    'p.then(() => {});',
    'p.then(f, e => report(e));',
    'p.then(f, () => { /* Closed already. */ });',
  ],
  invalid: [
    'p.catch(() => {});',
    'void p.catch(e => {});',
    'p.catch(function () {});',
    'p.catch(async () => {});',
    'p.catch(() => undefined);',
    'p.then(f, () => {});',
    'p.then(f, () => undefined);',
    '// A comment outside does not count.\np.catch(() => {});',
  ].map(code => ({ code, errors: [{ messageId: 'silent' }] })),
});

describe('STORAGE_MODULES', () => {
  it.each(STORAGE_MODULES)('%s still uses browser storage, or comes out of the list', file => {
    const code = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      .split('\n')
      .filter(line => !/^\s*(\/\/|\/?\*)/.test(line))
      .join('\n');
    expect(code).toMatch(/\b(localStorage|sessionStorage)\b/);
  });
});
