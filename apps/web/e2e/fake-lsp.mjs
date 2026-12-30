// A language server for the e2e run (language-servers.spec.ts): JSON-RPC on
// stdin and stdout, one error on every `lspbad` in an open document, and
// hover, signature help, definition and rename by looking the name up in the
// text (#1476), and completion of two names of its own (#1486). For text
// files (#1513) it formats by trimming line ends, sends `lspother` and
// `lspfar` to lsp-other.tsx, renames `lspshared` there as well (in that
// file as it last read it), and finds references in the document and in that file beside it (#1541). Run with `second`, it
// only marks `lspbad` and completes `lspsecond`. The first also takes
// workspace folders (#1538): a folder whose pyproject.toml says
// `forbid = "<word>"` makes that word an error in the files under it. A
// module named `lspmod_…` is looked for beside the document that imports it
// (#1552): an error when it isn't there, where its names are defined. Given a
// file, it appends what it is told about documents to it, a line of JSON each.
import { Buffer } from 'node:buffer';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const [, , role = 'first', log] = process.argv;
const second = role === 'second';
let buffer = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

/** The word each workspace folder's settings forbid, by the folder's URI. */
const forbidden = new Map();

function folders({ added, removed }) {
  for (const { uri } of removed) forbidden.delete(uri);
  for (const { uri } of added) {
    let settings = '';
    try {
      settings = readFileSync(new URL(`${uri.replace(/\/$/, '')}/pyproject.toml`), 'utf8');
    } catch {
      // A folder with no such file has no settings.
    }
    const word = /^forbid = "(\w+)"$/m.exec(settings)?.[1];
    if (word) forbidden.set(uri, word);
  }
}

function check({ uri, version }, text) {
  const words = ['lspbad'];
  for (const [folder, word] of forbidden) {
    if (uri.startsWith(`${folder.replace(/\/$/, '')}/`)) words.push(word);
  }
  const diagnostics = text.split('\n').flatMap((line, i) =>
    [...line.matchAll(new RegExp(words.join('|'), 'g'))].map(match => ({
      range: {
        start: { line: i, character: match.index },
        end: { line: i, character: match.index + match[0].length },
      },
      severity: 1,
      source: second ? 'second' : 'fake',
      message: second ? 'the second server objects too' : `${match[0]} is not allowed here`,
    })),
  );
  for (const { line, column, module, file } of modules(uri, text)) {
    if (existsSync(new URL(file))) continue;
    diagnostics.push({
      range: range(line, column, module.length),
      severity: 1,
      source: 'fake',
      message: `${module} could not be resolved`,
    });
  }
  send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } });
}

const documents = new Map();

/** Each `from lspmod_… import …` line of `text`, and the file it names. */
const modules = (uri, text) =>
  text.split('\n').flatMap((content, line) => {
    const found = /^from (lspmod_\w+) import (.+)$/.exec(content);
    if (!found) return [];
    const [, module, names] = found;
    const file = sibling(uri, `${module}.py`);
    return [{ line, column: 5, module, file, names: names.split(/,\s*/) }];
  });

/** The word at `position` of `text`, and where it starts. */
function wordAt(text, { line, character }) {
  for (const match of (text.split('\n')[line] ?? '').matchAll(/\w+/g)) {
    if (character >= match.index && character <= match.index + match[0].length) {
      return { word: match[0], start: match.index, line };
    }
  }
}

const range = (line, from, length) => ({
  start: { line, character: from },
  end: { line, character: from + length },
});

/** Each place `word` is in `text`. */
const places = (text, word) =>
  text
    .split('\n')
    .flatMap((line, i) =>
      [...line.matchAll(new RegExp(`\\b${word}\\b`, 'g'))].map(m => range(i, m.index, word.length)),
    );

/** The `def` of `word`: its line, the name's column and its parameters. */
function declaration(text, word) {
  for (const [line, content] of text.split('\n').entries()) {
    const found = new RegExp(`^def (${word})\\((.*)\\):`).exec(content);
    if (found) return { line, parameters: found[2].split(',').map(p => p.trim()) };
  }
}

/** `lspmax` needs an import at the top, as an automatic one does. */
function completions({ line, character }, text) {
  const typed = /\w*$/.exec((text.split('\n')[line] ?? '').slice(0, character))[0];
  const top = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  if (second) {
    return [{ label: 'lspsecond', kind: 3 }].filter(i => typed && i.label.startsWith(typed));
  }
  return [
    {
      label: 'lspmax',
      kind: 3,
      additionalTextEdits: [{ range: top, newText: 'from lsplib import lspmax\n' }],
    },
    { label: 'lspsum', kind: 3 },
    // Its import comes only on resolve, and below the cursor, where it
    // can't be made.
    { label: 'lsqlate', kind: 3 },
  ].filter(item => typed && item.label.startsWith(typed));
}

/** An edit for each line with space at its end, within `range` if one is given. */
function trimmed(text, range) {
  return text.split('\n').flatMap((line, i) => {
    const start = line.trimEnd().length;
    if (start === line.length || (range && (i < range.start.line || i > range.end.line))) return [];
    const at = { start: { line: i, character: start }, end: { line: i, character: line.length } };
    return [{ range: at, newText: '' }];
  });
}

/**
 * The files a rename has read from disk, as it found them until told they
 * changed, as pyright keeps them. An open document is read as it is.
 */
const seen = new Map();

function firstRead(uri) {
  if (!seen.has(uri)) seen.set(uri, readFileSync(new URL(uri), 'utf8').replace(/^\uFEFF/, ''));
  return seen.get(uri);
}

const sibling = (uri, name) => uri.slice(0, uri.lastIndexOf('/') + 1) + name;

function language(method, uri, params) {
  const text = documents.get(uri) ?? '';
  if (method === 'textDocument/completion') return completions(params.position, text);
  if (method === 'textDocument/formatting') return trimmed(text);
  if (method === 'textDocument/rangeFormatting') return trimmed(text, params.range);
  if (method === 'textDocument/signatureHelp') {
    const { line, character } = params.position;
    const before = (text.split('\n')[line] ?? '').slice(0, character);
    const call = /(\w+)\(([^()]*)$/.exec(before);
    const found = call && declaration(text, call[1]);
    if (!found) return null;
    const label = `${call[1]}(${found.parameters.join(', ')})`;
    return {
      signatures: [{ label, parameters: found.parameters.map(p => ({ label: p })) }],
      activeParameter: call[2].split(',').length - 1,
    };
  }
  const at = wordAt(text, params.position);
  if (!at) return null;
  // A hover far taller than its box, and a name declared in a library.
  if (method === 'textDocument/hover' && at.word === 'lsplong') {
    const value = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n');
    return { contents: { kind: 'markdown', value } };
  }
  if (method === 'textDocument/definition' && at.word === 'lsplib') {
    return { uri: 'file:///usr/lib/math/__init__.pyi', range: range(0, 0, 1) };
  }
  if (method === 'textDocument/definition' && at.word === 'lspother') {
    return { uri: sibling(uri, 'lsp-other.tsx'), range: range(1, 6, at.word.length) };
  }
  // Far down that file: the page has to scroll to it.
  if (method === 'textDocument/definition' && at.word === 'lspfar') {
    return { uri: sibling(uri, 'lsp-other.tsx'), range: range(499, 0, 3) };
  }
  if (method === 'textDocument/hover') {
    return {
      contents: { kind: 'markdown', value: `**${at.word}** from fake\n\n<img src=x onerror=a>` },
      range: range(at.line, at.start, at.word.length),
    };
  }
  if (method === 'textDocument/references') {
    const other = sibling(uri, 'lsp-other.tsx');
    let beside = '';
    try {
      if (other !== uri) beside = readFileSync(new URL(other), 'utf8');
    } catch {
      // No file beside it.
    }
    return [
      ...places(beside, at.word).map(r => ({ uri: other, range: r })),
      ...places(text, at.word).map(r => ({ uri, range: r })),
    ];
  }
  if (method === 'textDocument/definition') {
    const from = modules(uri, text).find(m => m.names.includes(at.word));
    if (from && existsSync(new URL(from.file))) {
      const there = declaration(readFileSync(new URL(from.file), 'utf8'), at.word);
      if (there) return { uri: from.file, range: range(there.line, 4, at.word.length) };
    }
    const found = declaration(text, at.word);
    return found ? { uri, range: range(found.line, 4, at.word.length) } : null;
  }
  if (method === 'textDocument/rename') {
    const edits = source =>
      places(source, at.word).map(r => ({ range: r, newText: params.newName }));
    const beside = sibling(uri, 'lsp-other.tsx');
    const other =
      at.word === 'lspshared'
        ? { [beside]: edits(documents.get(beside) ?? firstRead(beside)) }
        : {};
    return { changes: { [uri]: edits(text), ...other } };
  }
  return null;
}

function receive({ id, method, params }) {
  if (log && method?.startsWith('textDocument/did')) {
    const { uri } = params.textDocument;
    const text = params.textDocument.text ?? params.contentChanges?.at(-1).text;
    appendFileSync(log, `${JSON.stringify({ method: method.slice(13), uri, text })}\n`);
  }
  if (method === 'initialize' && second) {
    send({ id, result: { capabilities: { textDocumentSync: 1, completionProvider: {} } } });
  } else if (method === 'initialize') {
    const capabilities = {
      textDocumentSync: { openClose: true, change: 1, save: {} },
      documentFormattingProvider: true,
      documentRangeFormattingProvider: true,
      hoverProvider: true,
      signatureHelpProvider: { triggerCharacters: ['(', ','] },
      definitionProvider: true,
      referencesProvider: true,
      renameProvider: true,
      completionProvider: { resolveProvider: true },
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    };
    send({ id, result: { capabilities } });
  } else if (method === 'workspace/didChangeWorkspaceFolders') {
    folders(params.event);
  } else if (method === 'textDocument/didOpen') {
    documents.set(params.textDocument.uri, params.textDocument.text);
    check(params.textDocument, params.textDocument.text);
  } else if (method === 'textDocument/didClose') {
    documents.delete(params.textDocument.uri);
  } else if (method === 'workspace/didChangeWatchedFiles') {
    for (const { uri } of params.changes) seen.delete(uri);
  } else if (method === 'textDocument/didChange') {
    documents.set(params.textDocument.uri, params.contentChanges.at(-1).text);
    check(params.textDocument, params.contentChanges.at(-1).text);
  } else if (method === 'completionItem/resolve') {
    const end = { line: 999, character: 0 };
    const late = { range: { start: end, end }, newText: 'import late\n' };
    send({
      id,
      result: {
        ...params,
        documentation: `${params.label} of the fake server.`,
        ...(params.label === 'lsqlate' ? { additionalTextEdits: [late] } : {}),
      },
    });
  } else if (id !== undefined && method) {
    const uri = params?.textDocument?.uri;
    send({ id, result: uri ? language(method, uri, params) : null });
  }
}

process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headers = buffer.indexOf('\r\n\r\n');
    if (headers < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headers))[1]);
    const end = headers + 4 + length;
    if (buffer.length < end) return;
    receive(JSON.parse(buffer.subarray(headers + 4, end).toString()));
    buffer = buffer.subarray(end);
  }
});
