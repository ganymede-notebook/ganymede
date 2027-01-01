// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MAX_LENGTH,
  appChanges,
  appPaths,
  builtFrom,
  changedFiles,
  changesSince,
  client,
  formatNotes,
  parseLog,
  lastTag,
  main,
  previousPoint,
  shipsInApp,
  token,
  writtenNotes,
} from './testflight-notes.mjs';

const head = 'c486bf8a1d067b157477e08d57e5d93dcee0806b';

describe('formatNotes', () => {
  it('lists the subjects and ends with the commit', () => {
    const notes = formatNotes({
      since: 'build 17 (a1d067b)',
      subjects: [
        'iPhone/iPad: show the example notebooks (#464)',
        'Wait for a kernel start (#462)',
      ],
      head,
    });
    expect(notes).toBe(
      [
        'Changes since build 17 (a1d067b):',
        '- iPhone/iPad: show the example notebooks (#464)',
        '- Wait for a kernel start (#462)',
        '',
        'Built from c486bf8a1d06.',
      ].join('\n'),
    );
    expect(builtFrom(notes)).toBe('c486bf8a1d06');
  });

  it('says so when nothing changed', () => {
    expect(formatNotes({ since: 'v0.6.0', subjects: [], head })).toContain(
      '- No changes to the app.',
    );
  });

  it('cuts a long list to the limit and keeps the marker', () => {
    const subjects = Array.from(
      { length: 200 },
      (_, i) => `A change with a fairly long subject line number ${i} (#${i})`,
    );
    const notes = formatNotes({ since: null, subjects, head });
    expect(notes.length).toBeLessThanOrEqual(MAX_LENGTH);
    expect(notes).toMatch(/^- and \d+ more$/m);
    expect(builtFrom(notes)).toBe(head.slice(0, 12));
  });
});

describe('shipsInApp', () => {
  it('counts app sources, assets, examples, dependencies and the Swift app', () => {
    for (const f of [
      'src/kernel-host.ts',
      'src/components/Toolbar.tsx',
      'public/icons/run.svg',
      'examples/src/01 Start Here.md',
      'packages/agent/src/index.ts',
      'packages/device/src/device.ts',
      'packages/device/swift/Sources/DeviceBridge/Secrets.swift',
      'packages/device/Package.swift',
      'index.html',
      'vite.config.ts',
      'package.json',
      'package-lock.json',
      'apple/Sources/Ganymede/AppKernels.swift',
      'apple/Resources/Info.plist',
      'apple/project.yml',
      'apple/Package.resolved',
    ]) {
      expect(shipsInApp([f]), f).toBe(true);
    }
  });

  it('leaves out tests, CI, scripts and docs', () => {
    for (const f of [
      'src/kernel-host.test.ts',
      'src/test/setup.ts',
      'apple/Tests/GanymedeTests/KernelHostTests.swift',
      'apple/scripts/release-ios.sh',
      'apple/Resources/macOS/AppIcon.icns',
      'apple/Sources/QuickLook/Preview/PreviewViewController.swift',
      'apple/README.md',
      '.github/workflows/ci.yml',
      'scripts/testflight-notes.mjs',
      'docs/apps.md',
      'packages/device/docs/protocol.md',
      'packages/device/README.md',
      'packages/device/scripts/reference.ts',
      'packages/device/test/device.test.ts',
      'packages/device/swift/Tests/DeviceBridgeTests/SecretsTests.swift',
      'docs/notes/2026-11-11-ffi-cache.md',
      'e2e/app.spec.ts',
      'CHANGELOG.md',
    ]) {
      expect(shipsInApp([f]), f).toBe(false);
    }
  });
});

describe('appPaths', () => {
  it('reads the apps in this repository as shipsInApp expects them (#1191)', () => {
    expect(
      appPaths([
        'apps/web/src/a.ts',
        'apps/apple/Sources/Ganymede/A.swift',
        'crates/ganymede-core/src/lib.rs',
        'docs/guide.md',
        'apps/other/x.kt',
      ]),
    ).toEqual(['src/a.ts', 'apple/Sources/Ganymede/A.swift']);
    // A server-only change has no app files, so it is not an app change.
    expect(shipsInApp(appPaths(['crates/ganymede-core/src/lib.rs']))).toBe(false);
    expect(shipsInApp(appPaths(['apps/web/src/a.ts']))).toBe(true);
    expect(shipsInApp(appPaths(['apps/apple/Sources/Ganymede/A.swift']))).toBe(true);
    expect(shipsInApp(appPaths(['apps/apple/Tests/GanymedeTests/A.swift']))).toBe(false);
  });
});

describe('changedFiles', () => {
  it('reads a commit through appPaths: server-only changes have no app files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'testflight-files-'));
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
    try {
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'root');
      mkdirSync(join(dir, 'apps/web/src'), { recursive: true });
      mkdirSync(join(dir, 'crates'), { recursive: true });
      writeFileSync(join(dir, 'apps/web/src/a.ts'), 'a');
      writeFileSync(join(dir, 'crates/lib.rs'), 'a');
      git('add', '.');
      git('commit', '-q', '-m', 'both');
      expect(changedFiles(git('rev-parse', 'HEAD'), dir)).toEqual(['src/a.ts']);
      writeFileSync(join(dir, 'crates/lib.rs'), 'b');
      git('commit', '-q', '-am', 'server only');
      expect(changedFiles(git('rev-parse', 'HEAD'), dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('changesSince', () => {
  /** A scratch repository on `main` with one commit, tagged `base`. */
  function repo(run) {
    const dir = mkdtempSync(join(tmpdir(), 'testflight-changes-'));
    let clock = 0;
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        // A second apart, so git's date order is the commit order.
        env: { ...process.env, GIT_COMMITTER_DATE: `${1_700_000_000 + clock++} +0000` },
      }).trim();
    const commit = subject => git('commit', '-q', '--allow-empty', '-m', subject);
    const merge = (branch, ...message) =>
      git('merge', '-q', '--no-ff', branch, ...message.flatMap(m => ['-m', m]));
    const subjects = base => changesSince(base, dir).map(c => c.subject);
    try {
      git('init', '-q');
      git('symbolic-ref', 'HEAD', 'refs/heads/main');
      commit('root');
      git('tag', 'base');
      run({ git, commit, merge, subjects });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("lists main's changes in place of a merge of main into a branch", () => {
    repo(({ git, commit, merge, subjects }) => {
      git('checkout', '-q', '-b', 'x');
      commit('branch one');
      git('checkout', '-q', 'main');
      commit('main one');
      commit('main two');
      git('checkout', '-q', 'x');
      merge('main', "Merge branch 'main' into x");
      commit('branch two');
      expect(subjects('base')).toEqual(['branch two', 'main two', 'main one', 'branch one']);
      expect(subjects(null)).toEqual(['branch two', 'main two', 'main one', 'branch one', 'root']);
    });
  });

  it('lists each commit once when main was merged twice, however git worded it', () => {
    repo(({ git, commit, merge, subjects }) => {
      git('checkout', '-q', '-b', 'x');
      commit('branch one');
      git('checkout', '-q', 'main');
      commit('main one');
      git('checkout', '-q', 'x');
      merge('main', "Merge remote-tracking branch 'origin/main' into x");
      commit('branch two');
      git('checkout', '-q', 'main');
      commit('main two');
      git('checkout', '-q', 'x');
      merge('main', "Merge branch 'main' of github.com:o/r into x");
      expect(subjects('base')).toEqual(['main two', 'main one', 'branch two', 'branch one']);
    });
  });

  it('lists a commit with one parent as it is, though titled as a merge of main', () => {
    repo(({ git, commit, subjects }) => {
      git('checkout', '-q', '-b', 'x');
      commit('branch one');
      commit("Merge branch 'main' into x");
      commit('branch two');
      const listed = ['branch two', "Merge branch 'main' into x", 'branch one'];
      expect(subjects('base')).toEqual(listed);
      expect(subjects(null)).toEqual([...listed, 'root']);
    });
  });

  it('keeps a branch without merges as it is', () => {
    repo(({ git, commit, subjects }) => {
      git('checkout', '-q', '-b', 'x');
      commit('branch one');
      commit('branch two');
      expect(subjects('base')).toEqual(['branch two', 'branch one']);
    });
  });

  it("keeps main's history, with a pull request merge as one entry", () => {
    repo(({ git, commit, merge, subjects }) => {
      commit('Squashed (#1)');
      git('checkout', '-q', '-b', 'x');
      commit('inside the pull request');
      git('checkout', '-q', 'main');
      merge('x', 'Merge pull request #2 from o/x', 'A merged change');
      expect(subjects('base')).toEqual(['A merged change (#2)', 'Squashed (#1)']);
    });
  });

  it('stops at 30 without a base, merged changes included', () => {
    repo(({ git, commit, merge, subjects }) => {
      git('checkout', '-q', '-b', 'x');
      commit('branch one');
      git('checkout', '-q', 'main');
      for (let i = 1; i <= 31; i++) commit(`main ${i}`);
      git('checkout', '-q', 'x');
      merge('main', "Merge branch 'main' into x");
      const listed = subjects(null);
      expect(listed).toHaveLength(30);
      expect(listed[0]).toBe('main 31');
      expect(listed[29]).toBe('main 2');
    });
    // Over 60 git processes.
  }, 30_000);
});

describe('appChanges', () => {
  it('keeps changes to the app and drops CI, tooling, bumps, releases and Mac-only changes', () => {
    // The v0.7.0..v0.8.0 notes, with the files each change touched.
    const changes = [
      {
        subject: "Pass a run's parameters to the in-app TypeScript kernel (#503)",
        files: ['apple/Sources/Ganymede/AppKernels.swift', 'src/kernel-host.ts', 'docs/apps.md'],
      },
      {
        subject: "CI: install Playwright's system libraries best effort (#500)",
        files: ['.github/workflows/ci.yml', 'docs/notes/2026-11-11-playwright-apt-outage.md'],
      },
      {
        subject: 'Release: pick up the latest cdp-kernel and Ganymede releases (#490)',
        files: ['scripts/release.sh', 'scripts/release-pins.sh', 'docs/releasing.md'],
      },
      {
        subject: 'Pin ganymede v0.8.0 (#497)',
        files: ['.github/workflows/ci.yml', 'apple/README.md'],
      },
      {
        subject: 'Send TestFlight notes as whatsNew (#501)',
        files: ['scripts/testflight-notes.mjs', 'scripts/testflight-notes.test.mjs'],
      },
      { subject: 'Bump the vite group with 2 updates (#405)', files: ['package.json'] },
      { subject: 'Release 0.8.0 (#507)', files: ['package.json', 'CHANGELOG.md'] },
      {
        subject: 'Mac: choose where kernels run from the window (#475)',
        files: ['apple/Sources/Ganymede/MacWindow.swift'],
      },
      {
        subject: 'Mac right inspector with Outline and Variables (#311)',
        files: ['apple/Sources/Ganymede/Inspector.swift'],
      },
      {
        subject: 'Mac and iPad: a shared change (#2)',
        files: ['apple/Sources/Ganymede/Shared.swift'],
      },
      { subject: 'Unknown files are kept (#1)', files: null },
    ];
    expect(appChanges(changes)).toEqual([
      "Pass a run's parameters to the in-app TypeScript kernel (#503)",
      'Mac and iPad: a shared change (#2)',
      'Unknown files are kept (#1)',
    ]);
  });
});

describe('formatNotes cut', () => {
  it('adds "and N more" even when it means dropping another line', () => {
    // Without the short line the list fits, but not with "and 1 more" too.
    const long = 'x'.repeat(MAX_LENGTH - 55);
    const notes = formatNotes({ since: 'v0.6.0', subjects: [long, 'Short change (#1)'], head });
    expect(notes.length).toBeLessThanOrEqual(MAX_LENGTH);
    expect(notes).not.toContain('Short change');
    expect(notes).toContain('- and 2 more');
  });
});

describe('writtenNotes', () => {
  const change = (number, files, title = 'A change') => ({
    subject: `${title} (#${number})`,
    files,
  });
  const changes = [
    change(1, ['src/lib/editor.ts']),
    change(2, []),
    change(3, ['apple/Sources/App/Menu.swift'], 'Mac: a menu'),
  ];
  const written = (notes, more = {}) =>
    writtenNotes({ tag: 'v1.2.0', notes, changes, head, ...more });
  const end =
    '\n\nAll changes: https://github.com/ganymede-notebook/ganymede/releases/tag/v1.2.0\n\nBuilt from c486bf8a1d06.';

  it('keeps what ships in the iPad and iPhone app, as plain text', () => {
    const notes = written(
      [
        'This release is mostly about the server.',
        '',
        '## Mac, iPad and iPhone',
        '- **Find** opens with `a**b**`. (#1, #2)',
        '  It takes \\*.',
        '- The Mac sidebar is larger. (#1)',
        '- A menu. (#3)',
        '',
        '## Mac',
        '- Settings lists servers. (#1)',
        '',
        '## Server',
        '- A new endpoint. (#2)',
        '',
        '## Kernel',
        '* SQL cells. (cdp-kernel)',
        '- Not in the list. (#99)',
        '',
        'A paragraph. (#1)',
      ].join('\n'),
    );
    expect(notes).toBe(
      [
        'Mac, iPad and iPhone:',
        '- Find opens with a**b**.',
        '  It takes *.',
        '',
        'Kernel:',
        '- SQL cells.',
        '- Not in the list.',
        'A paragraph.',
      ].join('\n') + end,
    );
    expect(builtFrom(notes)).toBe(head.slice(0, 12));
  });

  it('keeps a code block whole, without its fences', () => {
    expect(written('## Apps\n\nRun: (#1)\n```ts\n## not a heading\n\n- x\n```')).toBe(
      `Apps:\nRun:\n## not a heading\n\n- x${end}`,
    );
  });

  it('is null when nothing is left', () => {
    expect(written('Hello.\n\n## Server\n- An endpoint. (#2)')).toBeNull();
    expect(written('Hello.')).toBeNull();
  });

  it('drops whole items at the limit, and keeps the link and the marker', () => {
    const item = i => `- Item ${i} ${'x'.repeat(190)}. (#1)`;
    const told = [];
    const notes = written(`## Apps\n${Array.from({ length: 30 }, (_, i) => item(i)).join('\n')}`, {
      log: line => told.push(line),
    });
    expect(notes.length).toBeLessThanOrEqual(MAX_LENGTH);
    expect(notes.endsWith(end)).toBe(true);
    const shown = notes.match(/^- Item/gm).length;
    expect(notes).toContain(`\n- and ${30 - shown} more\n`);
    expect(shown).toBeGreaterThan(15);
    expect(told).toHaveLength(30 - shown);
    expect(told[0]).toMatch(`Over ${MAX_LENGTH} characters: - Item ${shown} `);
  });

  it('takes an item as only about the Mac from its first sentence', () => {
    const kept = [
      '- Text files open in the editor. On the Mac, a tab follows a rename. (#1)',
      '- Interrupting a cell keeps its handlers. A Mac battery change is heard. (#1)',
      '- Works on your Mac and on iPads. (#1)',
      '- On Mac, iPhones and iPads, tabs reopen. (#1)',
      '- Works on your Mac and on iPhones. (#1)',
      '- The same on macOS and iOS. (#1)',
      '- The same on macOS and iPadOS. (#1)',
    ];
    const dropped = [
      '- On the Mac, a menu. (#1)',
      '- Settings › Kernels on the Mac lists servers. It can add one. (#1)',
      '- Macs only: a menu. (#1)',
    ];
    const told = [];
    const notes = written(`## Apps\n${[...kept, ...dropped].join('\n')}`, {
      log: line => told.push(line),
    });
    expect(notes).toBe(`Apps:\n${kept.join('\n').replaceAll(' (#1)', '')}${end}`);
    expect(told).toEqual(dropped.map(item => `Not for iPad and iPhone: ${item}`));
  });

  it.each([
    ['**bold `code` bold**', 'bold code bold'],
    ['*Find* and _this_, ***both***', 'Find and this, both'],
    [
      'A `long code\n  span`, **two\n  lines**, *and\n  more*, _one\n  more_',
      'A long code\n  span, two\n  lines, and\n  more, one\n  more',
    ],
    ['`*a*` and `` `b` ``', '*a* and `b`'],
    ['snake_case_name, 2 * 3 * 4, \\*not\\*', 'snake_case_name, 2 * 3 * 4, *not*'],
  ])('gives %s as plain text', (markdown, text) => {
    expect(written(`## Apps\n- ${markdown}`)).toBe(`Apps:\n- ${text}${end}`);
  });

  it('is asked for by release.yml alone: other builds have the last version too', () => {
    const workflow = name =>
      readFileSync(join(import.meta.dirname, '../../../.github/workflows', name), 'utf8');
    expect(workflow('release.yml')).toContain('RELEASE_TAG: v${{ needs.version.outputs.version }}');
    expect(workflow('apple-testflight.yml')).not.toContain('RELEASE_TAG');
  });
});

describe('main', () => {
  let root;
  let sha;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (file, text, message) => {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', message);
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'testflight-main-'));
    git('init', '-q');
    commit('a', 'a', 'Release 1.1.0 (#4)');
    git('tag', 'v1.1.0');
    commit('crates/x.rs', 'x', 'A server change (#5)');
    commit('apps/web/src/x.ts', 'x', 'An app change (#6)');
    commit('release-notes/v1.2.0.md', '## All\n- Server. (#5)\n- App. (#6)\n', 'Notes (#7)');
    sha = git('rev-parse', 'HEAD').slice(0, 12);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const written = () =>
    `All:\n- App.\n\nAll changes: https://github.com/ganymede-notebook/ganymede/releases/tag/v1.2.0\n\nBuilt from ${sha}.`;
  const list = () => `Changes since v1.1.0:\n- An app change (#6)\n\nBuilt from ${sha}.`;
  // The notes that a run with these variables sets on the build.
  const set = async (env, warn = () => {}) => {
    const sent = [];
    await main({
      args: [],
      env: {
        VERSION: '1.2.0',
        APPSTORE_API_KEY_P8: 'k',
        APPSTORE_API_KEY_ID: 'i',
        APPSTORE_API_ISSUER_ID: 's',
        ...env,
      },
      root,
      connect: () => ({
        appId: async () => 'app',
        build: async () => ({ id: 'b', attributes: { processingState: 'VALID' } }),
        recentBuilds: async () => [],
        setWhatToTest: async (id, notes) => sent.push([id, notes]),
      }),
      log: () => {},
      warn,
    });
    return sent;
  };

  it("sets a release's written notes, and logs what it left out", async () => {
    const told = [];
    expect(await set({ RELEASE_TAG: 'v1.2.0' }, line => told.push(line))).toEqual([
      ['b', written()],
    ]);
    expect(told).toEqual(['Not for iPad and iPhone: - Server. (#5)']);
  });

  it('sets the list of changes without a saved file or a release', async () => {
    expect(await set({ RELEASE_TAG: 'v1.3.0' })).toEqual([['b', list()]]);
    expect(await set({})).toEqual([['b', list()]]);
  });

  it('prints the written notes with --release, and says what it left out', async () => {
    const out = [];
    const err = [];
    const run = tag =>
      main({
        args: ['--release', tag],
        env: {},
        root,
        log: l => out.push(l),
        warn: l => err.push(l),
      });
    await run('v1.2.0');
    expect(out).toEqual([written()]);
    expect(err).toEqual(['Not for iPad and iPhone: - Server. (#5)']);
    await expect(run('v1.3.0')).rejects.toThrow('release-notes/v1.3.0.md is missing');
  });
});

describe('lastTag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'testflight-notes-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      stdio: 'ignore',
    });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'one');
  git('tag', 'v0.1.0');
  git('commit', '-q', '--allow-empty', '-m', 'two');
  git('tag', 'v0.2.0');

  it('skips the tag on HEAD itself (a release tag run)', () => {
    expect(lastTag(dir)).toBe('v0.1.0');
  });

  it('finds the newest tag behind an untagged HEAD', () => {
    git('commit', '-q', '--allow-empty', '-m', 'three');
    expect(lastTag(dir)).toBe('v0.2.0');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('parseLog', () => {
  it('gives a squash commit its subject and a merge commit its PR title', () => {
    const out = [
      'aaa\x1fWait for a kernel start (#462)\x1f\x1e',
      'bbb\x1fMerge pull request #413 from tlockney/release/v0.6.0\x1f\nRelease 0.6.0\n\nMore text\n\x1e',
      'ccc\x1fMerge branch main\x1f\x1e',
    ].join('\n');
    expect(parseLog(out)).toEqual([
      { sha: 'aaa', subject: 'Wait for a kernel start (#462)' },
      { sha: 'bbb', subject: 'Release 0.6.0 (#413)' },
      { sha: 'ccc', subject: 'Merge branch main' },
    ]);
  });
});

describe('builtFrom', () => {
  it('finds no commit in notes without the marker', () => {
    expect(builtFrom('Try the new menu.')).toBeNull();
    expect(builtFrom(undefined)).toBeNull();
  });
});

describe('previousPoint', () => {
  const current = { id: 'b3', attributes: { uploadedDate: '2026-11-10T00:00:00Z' } };
  const builds = [
    { id: 'b4', number: '20', uploaded: '2026-11-11T00:00:00Z', notes: 'Built from 1111111.' },
    { id: 'b3', number: '19', uploaded: '2026-11-10T00:00:00Z', notes: '' },
    { id: 'b2', number: '18', uploaded: '2026-11-09T00:00:00Z', notes: 'Built from 2222222.' },
    { id: 'b1', number: '17', uploaded: '2026-11-08T00:00:00Z', notes: 'Built from 3333333.' },
  ];

  it('starts at the newest earlier build whose commit is an ancestor', () => {
    const point = previousPoint(builds, current, {
      isAncestor: sha => sha === '3333333',
      tag: () => 'v0.6.0',
    });
    expect(point).toEqual({ base: '3333333', since: 'build 17 (3333333)' });
  });

  it('compares upload dates as times, not strings', () => {
    // 01:00-08:00 is 09:00Z, after the current build's 08:30Z, though it sorts first as a string.
    const later = [
      {
        id: 'b9',
        number: '30',
        uploaded: '2026-11-10T01:00:00-08:00',
        notes: 'Built from 4444444.',
      },
    ];
    const point = previousPoint(
      later,
      { id: 'b3', attributes: { uploadedDate: '2026-11-10T08:30:00Z' } },
      {
        isAncestor: () => true,
        tag: () => 'v0.6.0',
      },
    );
    expect(point.base).toBe('v0.6.0');
  });

  it('falls back to the last tag, then to nothing', () => {
    const none = { isAncestor: () => false };
    expect(previousPoint(builds, current, { ...none, tag: () => 'v0.6.0' })).toEqual({
      base: 'v0.6.0',
      since: 'v0.6.0',
    });
    expect(previousPoint([], current, { ...none, tag: () => null })).toEqual({
      base: null,
      since: null,
    });
  });
});

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyP8 = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');

describe('token', () => {
  it('is an ES256 JWT for App Store Connect that the public key verifies', () => {
    const jwt = token({ keyP8, keyId: 'KEY', issuerId: 'ISS', now: 1_000_000 });
    const [h, p, s] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: 'KEY',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({
      iss: 'ISS',
      iat: 1000,
      exp: 1600,
      aud: 'appstoreconnect-v1',
    });
    const ok = verify(
      'sha256',
      Buffer.from(`${h}.${p}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(s, 'base64url'),
    );
    expect(ok).toBe(true);
  });
});

/** A betaBuildLocalizations resource, as App Store Connect answers one. */
function localization(id, whatsNew, locale = 'en-US') {
  return {
    type: 'betaBuildLocalizations',
    id,
    attributes: { whatsNew, locale },
    relationships: {
      build: {
        links: {
          self: `https://api.appstoreconnect.apple.com/v1/betaBuildLocalizations/${id}/relationships/build`,
          related: `https://api.appstoreconnect.apple.com/v1/betaBuildLocalizations/${id}/build`,
        },
      },
    },
    links: { self: `https://api.appstoreconnect.apple.com/v1/betaBuildLocalizations/${id}` },
  };
}

/**
 * Just the betaBuildLocalizations calls of App Store Connect, for build
 * b1: an attribute the resource lacks gets the 409 the v0.7.0 release
 * got (#498), and what is written is what `include` reads back.
 */
function appStoreConnect() {
  const ATTRIBUTES = ['locale', 'whatsNew'];
  const stored = new Map();
  const answer = (status, body) => ({
    ok: status < 300,
    status,
    text: async () => JSON.stringify(body),
  });
  const fetch = async (url, init) => {
    const path = url.replace('https://api.appstoreconnect.apple.com/v1', '').split('?')[0];
    const body = init.body ? JSON.parse(init.body) : undefined;
    const unknown = Object.keys(body?.data?.attributes ?? {}).find(a => !ATTRIBUTES.includes(a));
    if (unknown) {
      return answer(409, {
        errors: [
          {
            status: '409',
            code: 'ENTITY_ERROR.ATTRIBUTE.UNKNOWN',
            title: 'The provided entity includes an unknown attribute',
            detail: `'${unknown}' is not an attribute on the resource 'betaBuildLocalizations'`,
            source: { pointer: `/data/attributes/${unknown}` },
          },
        ],
      });
    }
    if (init.method === 'GET' && path === '/builds/b1/betaBuildLocalizations') {
      return answer(200, { data: [...stored.values()] });
    }
    if (init.method === 'POST' && path === '/betaBuildLocalizations') {
      const { locale, whatsNew } = body.data.attributes;
      stored.set('l1', localization('l1', whatsNew, locale));
      return answer(201, { data: stored.get('l1') });
    }
    if (init.method === 'GET' && path === '/builds') {
      return answer(200, {
        data: [
          {
            type: 'builds',
            id: 'b1',
            attributes: { version: '17', uploadedDate: '2026-11-11T13:40:00-08:00' },
            relationships: {
              betaBuildLocalizations: {
                data: [...stored.keys()].map(id => ({ type: 'betaBuildLocalizations', id })),
              },
            },
          },
        ],
        included: [...stored.values()],
      });
    }
    return answer(404, { errors: [{ status: '404' }] });
  };
  return { fetch };
}

function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const path = url.replace('https://api.appstoreconnect.apple.com/v1', '');
    calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined });
    const body = routes[`${init.method} ${path.split('?')[0]}`] ?? {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

describe('client', () => {
  const opts = { keyP8, keyId: 'KEY', issuerId: 'ISS' };

  const saved = notes => ({ data: localization('l1', notes) });

  it('patches an existing en-US localization', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /builds/b1/betaBuildLocalizations': {
        data: [{ id: 'l1', attributes: { locale: 'en-US' } }],
      },
      'PATCH /betaBuildLocalizations/l1': saved('notes'),
    });
    await client({ ...opts, fetch }).setWhatToTest('b1', 'notes');
    expect(calls[1]).toEqual({
      method: 'PATCH',
      path: '/betaBuildLocalizations/l1',
      body: {
        data: { type: 'betaBuildLocalizations', id: 'l1', attributes: { whatsNew: 'notes' } },
      },
    });
  });

  it('creates the localization when the build has none', async () => {
    const { fetch, calls } = fakeFetch({
      'GET /builds/b1/betaBuildLocalizations': { data: [] },
      'POST /betaBuildLocalizations': saved('notes'),
    });
    await client({ ...opts, fetch }).setWhatToTest('b1', 'notes');
    expect(calls[1]).toEqual({
      method: 'POST',
      path: '/betaBuildLocalizations',
      body: {
        data: {
          type: 'betaBuildLocalizations',
          attributes: { locale: 'en-US', whatsNew: 'notes' },
          relationships: { build: { data: { type: 'builds', id: 'b1' } } },
        },
      },
    });
  });

  it('fails when the answer carries no notes', async () => {
    const { fetch } = fakeFetch({
      'GET /builds/b1/betaBuildLocalizations': { data: [] },
      'POST /betaBuildLocalizations': saved(null),
    });
    await expect(client({ ...opts, fetch }).setWhatToTest('b1', 'notes')).rejects.toThrow(
      /kept no notes/,
    );
  });

  it('writes and reads the notes under the names App Store Connect uses (#498)', async () => {
    const { fetch } = appStoreConnect();
    const asc = client({ ...opts, fetch, retries: [] });
    await asc.setWhatToTest('b1', 'Built from abcdef0.');
    expect(await asc.recentBuilds('app')).toEqual([
      {
        id: 'b1',
        number: '17',
        uploaded: '2026-11-11T13:40:00-08:00',
        notes: 'Built from abcdef0.',
      },
    ]);
  });

  it('reads recent builds with their notes', async () => {
    const { fetch } = fakeFetch({
      'GET /builds': {
        data: [
          {
            id: 'b1',
            attributes: { version: '17', uploadedDate: '2026-11-08T00:00:00Z' },
            relationships: { betaBuildLocalizations: { data: [{ id: 'l1' }] } },
          },
        ],
        included: [
          {
            type: 'betaBuildLocalizations',
            id: 'l1',
            attributes: { whatsNew: 'Built from abcdef0.' },
          },
        ],
      },
    });
    expect(await client({ ...opts, fetch }).recentBuilds('app')).toEqual([
      { id: 'b1', number: '17', uploaded: '2026-11-08T00:00:00Z', notes: 'Built from abcdef0.' },
    ]);
  });

  it('takes the app whose bundle ID matches exactly', async () => {
    const { fetch } = fakeFetch({
      'GET /apps': {
        data: [
          { id: 'a1', attributes: { bundleId: 'com.ganymede-server.Ganymede.Share' } },
          { id: 'a2', attributes: { bundleId: 'com.ganymede-server.Ganymede' } },
        ],
      },
    });
    expect(await client({ ...opts, fetch }).appId()).toBe('a2');
  });

  it('retries a 5xx and a network error, then succeeds', async () => {
    const waits = [];
    let n = 0;
    const fetch = async () => {
      n++;
      if (n === 1) throw new Error('socket hang up');
      if (n === 2) return { ok: false, status: 503, text: async () => '' };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: [{ id: 'a', attributes: { bundleId: 'com.ganymede-server.Ganymede' } }],
          }),
      };
    };
    const asc = client({ ...opts, fetch, wait: async ms => waits.push(ms) });
    expect(await asc.appId()).toBe('a');
    expect(waits).toEqual([5_000, 10_000]);
  });

  it('gives up after the retries, and never retries a 4xx', async () => {
    let n = 0;
    const fetch = async () => (n++, { ok: false, status: 502, text: async () => 'bad gateway' });
    await expect(client({ ...opts, fetch, wait: async () => {} }).appId()).rejects.toThrow(
      /502 bad gateway/,
    );
    expect(n).toBe(4);
    n = 0;
    const forbidden = async () => (n++, { ok: false, status: 403, text: async () => '' });
    await expect(
      client({ ...opts, fetch: forbidden, wait: async () => {} }).appId(),
    ).rejects.toThrow(/403/);
    expect(n).toBe(1);
  });

  it('reports a failed call with its status and body', async () => {
    const fetch = async () => ({ ok: false, status: 403, text: async () => '{"errors":[]}' });
    await expect(client({ ...opts, fetch }).appId()).rejects.toThrow(/GET \/apps\?.*: 403/);
  });
});
