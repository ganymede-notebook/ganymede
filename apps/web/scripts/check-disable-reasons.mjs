// Fails on an eslint-disable comment with no ` -- reason` in any file `eslint .`
// lints. A run of its own, with inline config off: in the main run a bare
// `/* eslint-disable */` would hide the report about itself.
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import local from './eslint-rules.mjs';

const RULE = 'reasons/disable-reason';

export function reasonLinter() {
  return new ESLint({
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    allowInlineConfig: false,
    ruleFilter: ({ ruleId }) => ruleId === RULE,
    overrideConfig: {
      plugins: { reasons: local },
      // The rule reads comments only: no need to build the TypeScript programs.
      languageOptions: { parserOptions: { projectService: false } },
      rules: { [RULE]: 'error' },
    },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const eslint = reasonLinter();
  const results = await eslint.lintFiles(['.']);
  const failed = results.filter(result => result.errorCount > 0);
  if (failed.length > 0) {
    const formatter = await eslint.loadFormatter('stylish');
    console.error(await formatter.format(failed));
    process.exit(1);
  }
}
