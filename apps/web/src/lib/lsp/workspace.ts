/**
 * The client's one open document: the notebook's cells joined, or a text
 * file's text (`notebook-document.ts`). The client holds no editor, so the workspace keeps its
 * text and versions, and nothing is sent until the connection says so.
 */
import { type LSPClient, Workspace, type WorkspaceFile } from '@codemirror/lsp-client';
import { ChangeSet, Text } from '@codemirror/state';

/** The URI of the virtual document for the notebook at `path`. */
export function documentUri(virtualDocumentsUri: string, path: string): string {
  const parts = path.split('/').filter(Boolean).map(encodeURIComponent);
  return [virtualDocumentsUri.replace(/\/+$/, ''), ...parts].join('/');
}

/**
 * Whether two URIs name one file: servers escape some characters their own
 * way, and write a Windows drive letter in either case.
 */
export function sameUri(a: string, b: string): boolean {
  return decodedUri(a) === decodedUri(b);
}

/** A URI as `sameUri` compares it. */
export function decodedUri(uri: string): string {
  let decoded = uri;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    // Not escaped as a URI is: compared as written.
  }
  return decoded.replace(/^file:\/\/\/[A-Za-z]:/, drive => drive.toLowerCase());
}

const highSurrogate = (text: string, at: number) => /[\uD800-\uDBFF]/.test(text.charAt(at));

/** The one change from `before` to `after`: what their common start and end don't cover. */
export function textChange(before: string, after: string): ChangeSet {
  const max = Math.min(before.length, after.length);
  let start = 0;
  while (start < max && before[start] === after[start]) start++;
  // Not between the two halves of a character.
  if (highSurrogate(before, start - 1)) start--;
  let end = 0;
  while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end]) {
    end++;
  }
  if (highSurrogate(before, before.length - end - 1)) end--;
  return ChangeSet.of(
    { from: start, to: before.length - end, insert: after.slice(start, after.length - end) },
    before.length,
  );
}

class NotebookFile implements WorkspaceFile {
  version = 0;
  doc: Text;
  constructor(
    readonly uri: string,
    readonly languageId: string,
    text: string,
  ) {
    this.doc = Text.of(text.split('\n'));
  }
  getView() {
    return null;
  }
}

export class NotebookWorkspace extends Workspace {
  files: NotebookFile[] = [];
  private pending: string | undefined;

  constructor(client: LSPClient) {
    super(client);
  }

  /** Forget the document: what to tell the server it was, when it was open. */
  drop(): string | undefined {
    const uri = this.files[0]?.uri;
    this.files = [];
    this.pending = undefined;
    return uri;
  }

  /** The version of the document the server was last sent. */
  get version(): number | undefined {
    return this.files[0]?.version;
  }

  /**
   * Have the server read `text` as `uri`: opened the first time, changed
   * after, and another URI (the notebook moved) closes the old one.
   */
  show(uri: string, languageId: string, text: string): void {
    const file = this.files[0];
    if (file?.uri === uri) {
      this.pending = text;
      this.client.sync();
      return;
    }
    if (file) this.client.didClose(file.uri);
    const next = new NotebookFile(uri, languageId, text);
    this.files = [next];
    this.client.didOpen(next);
  }

  syncFiles() {
    const file = this.files[0];
    const text = this.pending;
    this.pending = undefined;
    if (!file || text === undefined) return [];
    const before = file.doc.toString();
    if (before === text) return [];
    const prevDoc = file.doc;
    const changes = textChange(before, text);
    file.doc = changes.apply(prevDoc);
    file.version++;
    return [{ file, prevDoc, changes }];
  }

  // Called for editors and on connecting: there are none, and the
  // connection opens the document once the server is ready.
  override connected(): void {}
  openFile(): void {}
  closeFile(): void {}
}
