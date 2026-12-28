#!/usr/bin/env node
// Checks on the Swift sources that run without a Mac, for bugs this repo
// has had. Comments and strings are blanked before matching. Hits that were
// there first are counted per rule and file in check-sources-baseline.json,
// which only shrinks: more hits fail, and so do fewer.
//
// Usage: node apps/apple/scripts/check-sources.mjs [repository root]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIRS = ['apps/apple', 'apps/web/packages/device'];
const SKIP = new Set(['build', '.build', 'DerivedData', 'node_modules']);
const BASELINE = 'apps/apple/scripts/check-sources-baseline.json';

// The code of a Swift file: the same length and lines, with the contents of
// comments and string literals turned to spaces. The code inside a string's
// `\(…)` stays.
export function strip(source) {
  const out = source.split('');
  const blank = (from, to) => {
    for (let i = from; i < to && i < out.length; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  let i = 0;
  // A string literal from its opening `#`s and quotes; returns its end.
  const string = () => {
    const [, hashes, quotes] = /^(#*)("""|")/.exec(source.slice(i, i + 16));
    const close = quotes + hashes;
    const escape = '\\' + hashes;
    i += hashes.length + quotes.length;
    let from = i;
    while (i < source.length && !source.startsWith(close, i)) {
      if (source.startsWith(escape + '(', i)) {
        blank(from, i);
        i += escape.length + 1;
        code(true);
        from = i;
      } else if (source.startsWith(escape, i)) {
        i += escape.length + 1;
      } else if (quotes === '"' && source[i] === '\n') {
        break;
      } else {
        i++;
      }
    }
    blank(from, i);
    i += close.length;
  };
  // Code up to the end, or in an interpolation up to its closing `)`.
  const code = interpolation => {
    let depth = 0;
    while (i < source.length) {
      if (source.startsWith('//', i)) {
        const end = source.indexOf('\n', i);
        blank(i, end < 0 ? source.length : end);
        i = end < 0 ? source.length : end;
      } else if (source.startsWith('/*', i)) {
        // Swift's block comments nest.
        const from = i;
        let nested = 0;
        do {
          if (source.startsWith('/*', i)) (nested++, (i += 2));
          else if (source.startsWith('*/', i)) (nested--, (i += 2));
          else i++;
        } while (nested > 0 && i < source.length);
        blank(from, i);
      } else if (/^#*"/.test(source.slice(i, i + 16))) {
        string();
      } else {
        if (source[i] === '(') depth++;
        if (source[i] === ')') {
          if (depth === 0 && interpolation) return void i++;
          depth--;
        }
        i++;
      }
    }
  };
  code(false);
  return out.join('');
}

const matches = (code, pattern) => [...code.matchAll(pattern)].map(m => m.index);

// `try?` on a call that writes to or deletes from the Keychain or a secret or
// token store, named by its receiver or by the method (`setToken`). Comparing the result with nil reads it, so that passes.
function ignoredKeychain(code) {
  const verb = '(?:set|save|write|delete|remove|add|update|replace|store)';
  const calls = [
    `[\\w.?!]*?(?:keychain|secret|token)\\w*(?:\\(\\))?[?!]?\\.${verb}\\w*\\(`,
    `[\\w.?!]*?\\b${verb}\\w*(?:keychain|secret|token|password)\\w*\\(`,
    'SecItem(?:Add|Update|Delete)\\b',
  ];
  const call = new RegExp(`\\btry\\?\\s*(?:await\\s+)?(?:${calls.join('|')})`, 'gi');
  return matches(code, call).filter(at => !/^[^\n]*\)\s*[!=]=\s*nil/.test(code.slice(at)));
}

// A comment on the sleep's line that says why the wait is deliberate.
const ALLOW_SLEEP = /\/\/\s*allow-sleep:\s*\S.{8,}\S/;

// A sleep in a test, unless it paces a poll: inside a loop, or in a helper
// (not a `test…` function) named for waiting.
function fixedSleep(code, path, source) {
  if (!/(^|\/)Tests\//.test(path)) return [];
  const sleep =
    /\b(?:Thread\.sleep|usleep|Task\.sleep|ContinuousClock\(\)\.sleep)\b|(?<![\w.]|func )sleep\s*\(/g;
  const lines = source.split('\n');
  return matches(code, sleep).filter(at => {
    if (ALLOW_SLEEP.test(lines[code.slice(0, at).split('\n').length - 1])) return false;
    const open = [];
    let header = 0;
    let parens = 0;
    for (let i = 0; i < at; i++) {
      if (code[i] === '(') parens++;
      else if (code[i] === ')') parens--;
      else if (code[i] === '{') {
        open.push({ text: code.slice(header, i), header, parens });
        header = i + 1;
        parens = 0;
      } else if (code[i] === '}') {
        // A closure inside parentheses doesn't end the header around it.
        const block = open.pop();
        parens = block?.parens ?? 0;
        header = parens > 0 ? block.header : i + 1;
      }
    }
    return !open.some(
      ({ text }) =>
        /(^|\n)[ \t]*(\w+:\s*)?(while|for|repeat)\b/.test(text) ||
        /\bfunc\s+(?!test)\w*(wait|poll|eventually|until)/i.test(text),
    );
  });
}

// `await` among an XCTest assertion's arguments, which are autoclosures
// that can't suspend.
function awaitInAssert(code) {
  const assert =
    /\bXCTAssert(?:Equal|NotEqual|True|False|Nil|NotNil|GreaterThan|GreaterThanOrEqual|LessThan|LessThanOrEqual|Identical|NotIdentical|ThrowsError|NoThrow)?\s*\(/g;
  return [...code.matchAll(assert)]
    .filter(m => {
      let depth = 1;
      let i = m.index + m[0].length;
      const from = i;
      for (; i < code.length && depth > 0; i++)
        depth += code[i] === '(' ? 1 : code[i] === ')' ? -1 : 0;
      return /\bawait\b/.test(code.slice(from, i));
    })
    .map(m => m.index);
}

// An empty `catch {}` with no comment in it.
function emptyCatch(code, path, source) {
  return [...code.matchAll(/\bcatch\b[^{}\n]*\{\s*\}/g)]
    .filter(m =>
      /^\{\s*\}$/.test(source.slice(source.indexOf('{', m.index), m.index + m[0].length)),
    )
    .map(m => m.index);
}

export const RULES = {
  'keychain-try': {
    find: ignoredKeychain,
    message:
      'use do/catch and report it: `try?` drops a failed Keychain write or delete (ganymede-ui#65, ganymede-ui#535)',
  },
  'test-sleep': {
    find: fixedSleep,
    message:
      'poll for the condition in a loop with a deadline instead of sleeping (a fixed wait flakes on CI, #1204), or end the line with `// allow-sleep: <reason>`',
  },
  'assert-await': {
    find: awaitInAssert,
    message:
      '`await` into a `let` first: an XCTAssert argument cannot suspend, and only a Mac build says so',
  },
  'empty-catch': {
    find: emptyCatch,
    message:
      'handle the error, or say in a comment inside the braces why it can be dropped (ganymede-ui#65)',
  },
};

function swiftFiles(root, dir) {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : swiftFiles(root, path);
    return entry.name.endsWith('.swift') ? [path] : [];
  });
}

// Every hit, as { rule: { path: [line, …] } }.
export function scan(root) {
  const hits = Object.fromEntries(Object.keys(RULES).map(rule => [rule, {}]));
  for (const path of DIRS.flatMap(dir => swiftFiles(root, dir)).sort()) {
    const source = readFileSync(join(root, path), 'utf8');
    const code = strip(source);
    for (const [rule, { find }] of Object.entries(RULES)) {
      const lines = find(code, path, source).map(at => source.slice(0, at).split('\n').length);
      if (lines.length > 0) hits[rule][path] = lines;
    }
  }
  return hits;
}

export function check(root) {
  const file = join(root, BASELINE);
  const baseline = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const hits = scan(root);
  const errors = [];
  for (const rule of new Set([...Object.keys(RULES), ...Object.keys(baseline)])) {
    for (const path of new Set([
      ...Object.keys(hits[rule] ?? {}),
      ...Object.keys(baseline[rule] ?? {}),
    ])) {
      const lines = hits[rule]?.[path] ?? [];
      const allowed = baseline[rule]?.[path] ?? 0;
      if (lines.length > allowed) {
        const before = allowed > 0 ? ` (${lines.length} hits, the baseline allows ${allowed})` : '';
        errors.push(`${path}:${lines.join(',')}: ${rule}${before}: ${RULES[rule].message}`);
      } else if (lines.length < allowed) {
        errors.push(
          `${BASELINE}: ${rule} in ${path} is down to ${lines.length}; lower it from ${allowed} (delete a 0)`,
        );
      }
    }
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = check(process.argv[2] ?? join(import.meta.dirname, '../../..'));
  for (const error of errors) console.error(error);
  if (errors.length > 0) process.exit(1);
  console.log('Swift sources: ok');
}
