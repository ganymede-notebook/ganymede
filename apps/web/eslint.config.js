import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import local, { STORAGE_MODULES } from './scripts/eslint-rules.mjs';

// packages/device keeps its own style (#560): only the bug-class rules below
// apply to its src.
const device = ['packages/device/**'];
const notDevice = config => ({ ...config, ignores: [...(config.ignores ?? []), ...device] });

// Bugs a type checker sees and nobody else does (#1378): a failed action
// nobody was told about (ganymede-ui#58, #194, #461, #555).
const typedRules = {
  '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
  '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
  '@typescript-eslint/await-thenable': 'error',
  '@typescript-eslint/only-throw-error': 'error',
  '@typescript-eslint/prefer-promise-reject-errors': 'error',
  '@typescript-eslint/switch-exhaustiveness-check': [
    'error',
    { considerDefaultExhaustiveForUnions: true },
  ],
  '@typescript-eslint/require-array-sort-compare': 'error',
};

const noJsonParse = {
  object: 'JSON',
  property: 'parse',
  message:
    'Use parseJson (src/lib/parse-json.ts), which returns undefined for bad text: what comes from storage, a server or a file may not be JSON.',
};

// Browser storage throws where it is blocked (ganymede-ui#848, #861), and a
// secret kept there outlives its use (ganymede-ui#55).
const storageMessage =
  'Go through the module that wraps this key (backends.ts for the server and its token, packages/agent/src/settings.ts for the agent, or the one in STORAGE_MODULES): storage may be blocked (ganymede-ui#848) and must not hold tokens (ganymede-ui#55).';
const noStorage = ['localStorage', 'sessionStorage'];
const noStorageProperties = noStorage.map(property => ({ property, message: storageMessage }));
const noStorageGlobals = noStorage.map(name => ({ name, message: storageMessage }));

const testFiles = ['**/*.test.{ts,tsx}', 'src/test/**'];

export default tseslint.config(
  {
    ignores: [
      '.claude',
      'dist',
      'dist-quicklook',
      'dist-runner',
      'packages/*/dist',
      'coverage',
      'playwright-report',
      'test-results',
      'dev-dist',
      '.ganymede',
      // Imported from tlockney/ganymede-device in its own style (#560);
      // checked by its own tsc and tests until it moves to this config.
      // Its src gets the bug-class rules only.
      'packages/device/{test,scripts,swift,docs}/**',
      'packages/device/*.{js,mjs,ts}',
      // The JupyterLab extension's build output (#1221).
      'packages/jupyterlab-device/lib',
      'packages/jupyterlab-device/labextension',
      'packages/jupyterlab-device/test-results',
      'packages/jupyterlab-device/playwright-report',
    ],
  },
  notDevice(js.configs.recommended),
  ...tseslint.configs.recommended.map(notDevice),
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    rules: {
      // The classic hook rules. The React Compiler rules in the plugin's
      // recommended set flag the imperative Lumino code this app is built
      // on, and the app doesn't use the compiler.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
  {
    files: [
      'e2e/**/*.ts',
      'scripts/**/*.{js,mjs}',
      '*.config.{js,ts}',
      'packages/*/*.config.ts',
      'packages/*/src/**/*.{ts,tsx}',
    ],
    ignores: device,
    languageOptions: { globals: globals.node },
  },
  {
    files: ['public/**/*.js'],
    languageOptions: { globals: globals.serviceworker },
  },
  notDevice({
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  }),
  {
    // packages/device/src has no other rules, so its disable comments are not judged.
    files: ['packages/device/src/**/*.ts'],
    languageOptions: { parser: tseslint.parser },
    plugins: { '@typescript-eslint': tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
  {
    // Globs, so a new package is covered without being listed; exceptions are named.
    files: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: typedRules,
  },
  {
    // A missing await on an expect() or a click passes without checking anything.
    files: ['e2e/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises':
        typedRules['@typescript-eslint/no-floating-promises'],
      'no-restricted-properties': [
        'error',
        {
          property: 'waitForTimeout',
          message:
            'Poll for the condition (expect.poll, toBeVisible): a fixed sleep flakes or waits for nothing.',
        },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    ignores: testFiles,
    plugins: { local },
    rules: { 'no-empty': 'error', 'local/no-silent-catch': 'error' },
  },
  {
    files: ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'],
    ignores: [...testFiles, ...device],
    rules: {
      'no-restricted-properties': ['error', noJsonParse, ...noStorageProperties],
      'no-restricted-globals': ['error', ...noStorageGlobals],
    },
  },
  {
    // Notebooks import probe (#1329) on its own, so it can't use the app's parse helper.
    files: ['packages/probe/src/**/*.ts'],
    ignores: testFiles,
    rules: { 'no-restricted-properties': ['error', ...noStorageProperties] },
  },
  {
    files: STORAGE_MODULES,
    rules: {
      'no-restricted-properties': ['error', noJsonParse],
      'no-restricted-globals': 'off',
    },
  },
  {
    files: ['src/lib/parse-json.ts'],
    rules: { 'no-restricted-properties': ['error', ...noStorageProperties] },
  },
  prettier,
);
