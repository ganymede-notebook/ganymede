// @vitest-environment node
import { readFileSync } from 'node:fs';
import { RuleTester } from 'eslint';
import { describe, expect, it } from 'vitest';
import { reasonLinter } from './check-disable-reasons.mjs';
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

describe('check-disable-reasons', () => {
  const eslint = reasonLinter();
  const rulesFor = async (code, filePath = 'src/example.ts') => {
    const [result] = await eslint.lintText(code, { filePath });
    return result.messages.map(message => message.ruleId);
  };

  it.each([
    '// eslint-disable-next-line no-var\nvar a;',
    'var a; // eslint-disable-line no-var',
    '/* eslint-disable-next-line no-var */\nvar a;',
    'var a; /* eslint-disable-line */',
    '/* eslint-disable */\nvar a;',
    '/* eslint-disable no-var */\nvar a;',
    '/* eslint no-var: off */\nvar a;',
    '/* eslint reasons/disable-reason: off */\nvar a;',
    '// eslint-disable-next-line no-var --\nvar a;',
    '// eslint-disable-next-line no-var -- !!\nvar a;',
    '// eslint-disable-next-line no-var --why\nvar a;',
  ])('refuses %j', async code => {
    expect(await rulesFor(code)).toEqual(['reasons/disable-reason']);
  });

  it.each([
    '// eslint-disable-next-line no-var -- the old global needs it\nvar a;',
    '/* eslint-disable no-var -- the old global needs it */\nvar a;',
    '/* eslint-disable-next-line no-var --\n   the old global needs it */\nvar a;',
    '/* eslint-disable -- generated file */\nvar a;',
    '/* eslint no-var: off -- generated file */\nvar a;',
    '// eslint is not a directive in a line comment\nvar a;',
    '// eslint-disable is not a directive in a line comment\nvar a;',
    '/* eslint-enable */',
  ])('accepts %j', async code => {
    expect(await rulesFor(code)).toEqual([]);
  });

  it.each(['scripts/example.mjs', 'e2e/example.ts', 'packages/device/src/example.ts'])(
    'covers %s',
    async filePath => {
      expect(await rulesFor('/* eslint-disable */', filePath)).toEqual(['reasons/disable-reason']);
    },
  );

  it('runs in `npm run lint`', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
    expect(scripts.lint).toContain('node scripts/check-disable-reasons.mjs');
  });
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
