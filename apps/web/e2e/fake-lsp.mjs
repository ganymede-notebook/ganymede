// A language server for the e2e run (language-servers.spec.ts): JSON-RPC on
// stdin and stdout, one error on every `lspbad` in an open document.
import { Buffer } from 'node:buffer';
import process from 'node:process';

let buffer = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function check({ uri, version }, text) {
  const diagnostics = text.split('\n').flatMap((line, i) =>
    [...line.matchAll(/lspbad/g)].map(match => ({
      range: {
        start: { line: i, character: match.index },
        end: { line: i, character: match.index + match[0].length },
      },
      severity: 1,
      source: 'fake',
      message: 'lspbad is not allowed here',
    })),
  );
  send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } });
}

function receive({ id, method, params }) {
  if (method === 'initialize') {
    send({ id, result: { capabilities: { textDocumentSync: 1 } } });
  } else if (method === 'textDocument/didOpen') {
    check(params.textDocument, params.textDocument.text);
  } else if (method === 'textDocument/didChange') {
    check(params.textDocument, params.contentChanges.at(-1).text);
  } else if (id !== undefined && method) {
    send({ id, result: null });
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
