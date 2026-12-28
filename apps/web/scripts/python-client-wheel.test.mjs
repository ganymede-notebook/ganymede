// The Python client's wheel, as the apps bundle it (#1096).
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPythonClientWheel,
  CLIENT_DIR,
  pep440,
  readPyproject,
} from './python-client-wheel.ts';
import { sha256Hex } from './pyodide-assets.ts';

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

/** A copy of clients/python to change. */
function copyClient() {
  const dir = mkdtempSync(join(tmpdir(), 'python-client-wheel-'));
  tmpDirs.push(dir);
  for (const file of ['pyproject.toml', 'LICENSE', 'src']) {
    cpSync(join(CLIENT_DIR, file), join(dir, file), { recursive: true });
  }
  return dir;
}

/** The entries of a zip with stored entries, read from its central directory. */
function unzip(zip) {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const entries = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    expect(zip.readUInt16LE(at + 10)).toBe(0); // stored
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const header = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    expect(zip.readUInt32LE(header)).toBe(0x04034b50);
    const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
    const data = zip.subarray(start, start + size);
    expect(crc32(data)).toBe(zip.readUInt32LE(at + 16));
    expect(crc32(data)).toBe(zip.readUInt32LE(header + 14));
    entries.set(name, data);
    at += 46 + nameLength;
  }
  return entries;
}

describe('python-client-wheel', () => {
  it('holds the package and its dist-info, sorted, and nothing else', () => {
    const dir = copyClient();
    const source = join(dir, 'src', 'ganymede');
    // One may be there already, after a run from the sources.
    mkdirSync(join(source, '__pycache__'), { recursive: true });
    writeFileSync(join(source, '__pycache__', 'a.cpython-314.pyc'), 'x');
    writeFileSync(join(source, 'stray.pyc'), 'x');
    writeFileSync(join(source, '.DS_Store'), 'x');

    const wheel = buildPythonClientWheel(dir);
    const info = `ganymede_client-${wheel.version}.dist-info`;
    const names = [...unzip(wheel.data).keys()];
    expect(names).toEqual([...names].sort());
    expect(names).toEqual([
      'ganymede/__init__.py',
      'ganymede/_comm.py',
      'ganymede/_device.py',
      'ganymede/_host.py',
      'ganymede/_paging.py',
      'ganymede/_params.py',
      'ganymede/_results.py',
      'ganymede/_tables.py',
      'ganymede/py.typed',
      `${info}/METADATA`,
      `${info}/RECORD`,
      `${info}/WHEEL`,
      `${info}/licenses/LICENSE`,
    ]);
    expect(wheel.fileName).toBe(
      `ganymede_client-${wheel.version}-0${wheel.sha256.slice(0, 8)}-py3-none-any.whl`,
    );
    expect(sha256Hex(wheel.data)).toBe(wheel.sha256);
  });

  it('records every file with its SHA-256 and size', () => {
    const wheel = buildPythonClientWheel();
    const entries = unzip(wheel.data);
    const record = `ganymede_client-${wheel.version}.dist-info/RECORD`;
    const rows = entries.get(record).toString('utf8').trimEnd().split('\n');
    expect(rows.map(row => row.split(',')[0]).sort()).toEqual([...entries.keys()].sort());
    for (const row of rows) {
      const [name, digest, size] = row.split(',');
      if (name === record) {
        expect([digest, size]).toEqual(['', '']);
        continue;
      }
      const hex = Buffer.from(digest.replace(/^sha256=/, ''), 'base64url').toString('hex');
      expect(hex, name).toBe(sha256Hex(entries.get(name)));
      expect(digest, name).not.toContain('=='); // unpadded, as PEP 376 has it
      expect(Number(size), name).toBe(entries.get(name).length);
    }
  });

  it("has the app's version and pyproject.toml's requirements", () => {
    const wheel = buildPythonClientWheel();
    const app = JSON.parse(readFileSync('package.json', 'utf8')).version;
    expect(wheel.project.version).toBe(app);
    const metadata = unzip(wheel.data)
      .get(`ganymede_client-${wheel.version}.dist-info/METADATA`)
      .toString('utf8');
    expect(metadata).toContain('\nName: ganymede-client\n');
    expect(metadata).toContain(`\nVersion: ${pep440(app)}\n`);
    expect(metadata).toContain('\nRequires-Python: >=3.10\n');
    expect(metadata).toContain('\nRequires-Dist: comm\n');
  });

  it('gives the same bytes for the same sources, and a new file name for new ones', () => {
    const dir = copyClient();
    const first = buildPythonClientWheel(dir);
    expect(buildPythonClientWheel(dir).data.equals(first.data)).toBe(true);
    expect(buildPythonClientWheel().data.equals(first.data)).toBe(true);
    writeFileSync(join(dir, 'src', 'ganymede', '_params.py'), '# changed\n');
    const changed = buildPythonClientWheel(dir);
    expect(changed.version).toBe(first.version);
    expect(changed.fileName).not.toBe(first.fileName);
  });

  it('reads only what it knows from pyproject.toml', () => {
    const project = [
      '[build-system]',
      'requires = ["hatchling"]',
      '[project]',
      'name = "x"',
      'version = "1.2.3"',
      'license = "MIT"',
      'requires-python = ">=3.10"',
      'dependencies = [',
      '  "comm",',
      '  "other>=2",',
      ']',
      '[tool.x]',
      'name = "y"',
    ].join('\n');
    expect(readPyproject(project)).toEqual({
      name: 'x',
      version: '1.2.3',
      license: 'MIT',
      requiresPython: '>=3.10',
      dependencies: ['comm', 'other>=2'],
    });
    // A Windows checkout may have CRLF endings.
    expect(readPyproject(project.replaceAll('\n', '\r\n'))).toEqual(readPyproject(project));
    expect(() => readPyproject(project.replace('name = "x"\n', ''))).toThrow(/no string "name"/);
    expect(() => readPyproject(project.replace('"comm",', "'comm',"))).toThrow(/plain strings/);
    expect(pep440('1.2.3')).toBe('1.2.3');
    expect(pep440('1.2.3-rc.1')).toBe('1.2.3rc1');
    expect(pep440('1.2.3-alpha.2')).toBe('1.2.3a2');
    expect(() => pep440('1.2.3+build')).toThrow(/wheel version/);
  });
});
