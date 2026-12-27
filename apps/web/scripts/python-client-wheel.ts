// The wheel of the Python client (clients/python) that the apps bundle with
// Pyodide (#1096). The web build has no Python, so this writes the wheel
// itself: a zip of `src/ganymede` and its dist-info, with stored entries,
// fixed timestamps and sorted names, so the same sources give the same bytes.
// A release attaches the hatchling-built wheel too (release.yml);
// clients/python/tests/test_wheel.py compares the two.
//
// `node scripts/python-client-wheel.ts <dir>` writes the wheel to <dir>.

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';

// Not `new URL(..., import.meta.url)`: the tests' DOM has its own `URL`.
export const CLIENT_DIR = resolve(fileURLToPath(import.meta.url), '../../../../clients/python');

export interface PythonProject {
  name: string;
  version: string;
  license: string;
  requiresPython: string;
  dependencies: string[];
}

export interface PythonClientWheel {
  project: PythonProject;
  /** The version as a wheel writes it (PEP 440). */
  version: string;
  fileName: string;
  data: Buffer;
  sha256: string;
}

/**
 * The few `[project]` fields the wheel needs from `pyproject.toml`: strings
 * and one array of strings. Not a TOML parser; anything else fails.
 */
export function readPyproject(source: string): PythonProject {
  // A checkout with CRLF endings, from before .gitattributes pinned LF.
  const text = source.replace(/\r\n/g, '\n');
  const table = /^\[project\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1];
  if (table === undefined) throw new Error('pyproject.toml has no [project] table');
  const string = (key: string): string => {
    const value = new RegExp(`^${key} = "([^"\\\\\n]*)"$`, 'm').exec(table)?.[1];
    if (value === undefined) throw new Error(`pyproject.toml: no string "${key}" in [project]`);
    return value;
  };
  const list = /^dependencies = \[([^\]]*)\]$/m.exec(table)?.[1];
  if (list === undefined) throw new Error('pyproject.toml: no "dependencies" list in [project]');
  const dependencies = [...list.matchAll(/"([^"]*)"/g)].map(m => m[1]!);
  if (list.replace(/"[^"]*"/g, '').replace(/[\s,]/g, '') !== '') {
    throw new Error('pyproject.toml: "dependencies" must hold only plain strings');
  }
  return {
    name: string('name'),
    version: string('version'),
    license: string('license'),
    requiresPython: string('requires-python'),
    dependencies,
  };
}

/** A release or prerelease version as PEP 440 writes it (`1.0.0-rc.1` is `1.0.0rc1`). */
export function pep440(version: string): string {
  const match = /^(\d+\.\d+\.\d+)(?:-(alpha|beta|rc)\.?(\d+))?$/.exec(version);
  if (!match) throw new Error(`Can't write "${version}" as a wheel version`);
  const [, release, pre, number] = match;
  const short = { alpha: 'a', beta: 'b', rc: 'rc' }[pre as 'alpha' | 'beta' | 'rc'];
  return pre ? `${release}${short}${number}` : release!;
}

/** A zip with stored entries, in the order given, all dated 1980-01-01. */
export function storedZip(files: ReadonlyArray<readonly [string, Uint8Array]>): Buffer {
  const DATE = 0x21; // 1980-01-01, the first date a zip can hold.
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const path = Buffer.from(name, 'utf8');
    // Version needed to extract (2.0), flags (UTF-8 names), method (stored),
    // time, date, CRC-32, both sizes, name length, extra length.
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x800, 2);
    fields.writeUInt16LE(DATE, 8);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(data.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(path.length, 22);
    const head = Buffer.alloc(4);
    head.writeUInt32LE(0x04034b50, 0);
    local.push(head, fields, path, Buffer.from(data));

    const entry = Buffer.alloc(6);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(0x0314, 4); // Made on Unix, so the mode below counts.
    // Comment length, disk, internal and external attributes, header offset.
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    rest.writeUInt32LE(offset, 10);
    central.push(entry, fields, rest, path);
    offset += 30 + path.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

/** The package's files under `dir`, without caches and hidden files. */
function packageFiles(dir: string, prefix: string): Array<[string, Buffer]> {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name.endsWith('.pyc')) {
      return [];
    }
    const path = join(dir, entry.name);
    const name = `${prefix}/${entry.name}`;
    return entry.isDirectory()
      ? packageFiles(path, name)
      : [[name, readFileSync(path)] as [string, Buffer]];
  });
}

export function buildPythonClientWheel(clientDir: string = CLIENT_DIR): PythonClientWheel {
  const project = readPyproject(readFileSync(join(clientDir, 'pyproject.toml'), 'utf8'));
  const version = pep440(project.version);
  const distribution = project.name.replace(/[-_.]+/g, '_');
  const info = `${distribution}-${version}.dist-info`;
  const metadata = [
    'Metadata-Version: 2.4',
    `Name: ${project.name}`,
    `Version: ${version}`,
    `License-Expression: ${project.license}`,
    'License-File: LICENSE',
    `Requires-Python: ${project.requiresPython}`,
    ...project.dependencies.map(dependency => `Requires-Dist: ${dependency}`),
    '',
  ].join('\n');
  const wheel = [
    'Wheel-Version: 1.0',
    'Generator: ganymede-web',
    'Root-Is-Purelib: true',
    'Tag: py3-none-any',
    '',
  ].join('\n');

  const files: Array<[string, Buffer]> = [
    ...packageFiles(join(clientDir, 'src', 'ganymede'), 'ganymede'),
    [`${info}/METADATA`, Buffer.from(metadata)],
    [`${info}/WHEEL`, Buffer.from(wheel)],
    [`${info}/licenses/LICENSE`, readFileSync(join(clientDir, 'LICENSE'))],
  ];
  const record = files.map(([name, data]) => {
    const digest = createHash('sha256').update(data).digest('base64url');
    return `${name},sha256=${digest},${data.length}`;
  });
  record.push(`${info}/RECORD,,`);
  files.push([`${info}/RECORD`, Buffer.from(`${record.sort().join('\n')}\n`)]);
  files.sort(([a], [b]) => (a < b ? -1 : 1));

  const data = storedZip(files);
  const sha256 = createHash('sha256').update(data).digest('hex');
  // The hash is the wheel's build tag: the service worker caches Pyodide's
  // files by URL, and a main build changes the client without changing its
  // version, so the old file would fail the new lockfile's check.
  const fileName = `${distribution}-${version}-0${sha256.slice(0, 8)}-py3-none-any.whl`;
  return { project, version, fileName, data, sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const out = process.argv[2];
  if (!out) throw new Error('usage: node scripts/python-client-wheel.ts <dir>');
  const built = buildPythonClientWheel();
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, built.fileName), built.data);
  console.log(join(out, built.fileName));
}
