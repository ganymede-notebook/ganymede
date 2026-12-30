/**
 * The part of a text file's language server support (#1513) that loads with
 * the editor: ask the server what language servers it has, and only when one
 * is for this file load the client (`file-servers.ts`).
 */
import type { EditorView } from '@codemirror/view';
import type { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import type { FileEdit } from '../language-service';
import { languageForFile } from '../file-editor';
import type { Position } from './notebook-document';
import type { ListFolder } from './project';
import type { OpenSocket } from './socket';
import { serversFor, type LanguageServerStatus } from './status';

/** The protocol's language ids, by file extension. */
const IDS: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  pyi: 'python',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  json: 'json',
  geojson: 'json',
  jsonc: 'jsonc',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  rs: 'rust',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  md: 'markdown',
  markdown: 'markdown',
  cpp: 'cpp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  'h++': 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  cs: 'csharp',
  fs: 'fsharp',
  mm: 'objective-cpp',
};

/**
 * A file's name with its extension in lower case, and that extension: the
 * editor's registry knows `Dockerfile` and `CMakeLists.txt` by their case.
 */
function named(path: string): { name: string; extension: string } {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  const extension = dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
  return { name: dot < 0 ? base : base.slice(0, dot + 1) + extension, extension };
}

/** A file's language id: by its name, else the editor language's name; '' for neither. */
export function languageId(path: string): string {
  const { name, extension } = named(path);
  const known = IDS[extension];
  if (known) return known;
  const language = languageForFile(name)?.name.toLowerCase();
  return language === 'shell' ? 'shellscript' : (language ?? '');
}

/** The servers for the file at `path`, in name order, matched as a notebook's are. */
export function fileServers(status: LanguageServerStatus, path: string): string[] {
  const id = languageId(path);
  if (!id) return [];
  // The editor's language may go by several MIME types.
  const mimes = [languageForFile(named(path).name)?.mime ?? []].flat();
  const found = new Set(
    [undefined, ...mimes].flatMap(mime => serversFor(status, id, mime as string | undefined)),
  );
  return status.servers.map(s => s.name).filter(name => found.has(name));
}

/** A use of a name in a file, counted as a server does. */
export type ReferencePlace = Position & { end: Position };

/** Where a name is used (#1541), for the page to list. */
export type FoundReferences = {
  /** '' where the cursor was on no name. */
  name: string;
  /** The file asked about, and its text as the servers read it. */
  path: string;
  source: string;
  /** By contents path, the file asked about first. */
  files: { path: string; places: ReferencePlace[] }[];
  /** Places outside the server's folder or in files that aren't opened from here. */
  elsewhere: number;
};

/** A rename that reaches other files (#1542), for the page to make. */
export type ProjectRename = {
  oldName: string;
  newName: string;
  /** The file asked in, and how many places the rename changes in it. */
  path: string;
  here: number;
  /** The other files, by contents path. */
  files: { path: string; edits: FileEdit[] }[];
  /** Whether the file's path and text are still the ones asked about. */
  current(): boolean;
  /**
   * Changes this file, as one step of undo. What it gives takes that back,
   * and says whether it could.
   */
  apply(): () => boolean;
  /** Tell the servers these files, by contents path, changed on disk. */
  wrote(paths: string[]): void;
};

/** What the page does for the editor. */
export interface FileHost {
  /** A message for the person; with `info`, one that reports no failure. */
  notify(message: string, info?: boolean): void;
  /** Open the file at `path` under the server's root, and show the position. */
  open(path: string, position: { line: number; character: number }): void;
  /** List where a name is used; with nothing, take an earlier list away. */
  references(found: FoundReferences | undefined): void;
  /** Ask about a rename of several files and make it; false when nothing changed. */
  renameFiles(rename: ProjectRename): Promise<boolean>;
  /** What is in a folder where the file is, to find its project. */
  list: ListFolder;
  /**
   * Renders a hover's Markdown; without it there is no hover. A page that
   * loads it only for this gives a function, called when a server has the file.
   */
  rendermime?: IRenderMimeRegistry | (() => Promise<IRenderMimeRegistry>);
}

/**
 * Where the servers are: the page's own server's (`page-servers.ts`), or another
 * way to them, such as one the apps' editor page supplies.
 */
export interface ServerSource {
  status(): Promise<LanguageServerStatus | null>;
  open: OpenSocket;
}

export type FileFeature = 'definition' | 'references' | 'rename' | 'format';

/** A text file's language support, whether or not a server has turned up. */
export interface FileLanguage {
  /** The file was renamed or moved. */
  setPath(path: string): void;
  /** The file was saved. */
  saved(): void;
  can(feature: FileFeature): boolean;
  goToDefinition(): Promise<boolean>;
  /** Find where the name at the cursor is used; false when there is no list. */
  references(): Promise<boolean>;
  /** Asks for the new name unless it is given. */
  rename(newName?: string): Promise<boolean>;
  format(): Promise<boolean>;
  dispose(): void;
}

export function attachFileLanguage(
  view: EditorView,
  path: string,
  source: ServerSource,
  host: FileHost,
): FileLanguage {
  let at = path;
  let status: LanguageServerStatus | null = null;
  let attached: FileLanguage | undefined;
  let loading = false;
  let disposed = false;

  const update = async () => {
    if (disposed || !status) return;
    if (attached) return attached.setPath(at);
    if (loading || !fileServers(status, at).length) return;
    loading = true;
    try {
      const [{ attachFileServers }, rendermime] = await Promise.all([
        import('./file-servers'),
        typeof host.rendermime === 'function' ? host.rendermime() : host.rendermime,
      ]);
      // Disposed or renamed while the client loaded.
      if (!(disposed as boolean)) {
        attached = attachFileServers(view, at, status, source.open, host, rendermime);
      }
    } finally {
      loading = false;
    }
  };
  const failed = (e: unknown) => console.warn('Couldn’t start the language servers:', e);
  source
    .status()
    .then(found => {
      status = found;
      return update();
    })
    .catch(failed);

  return {
    setPath(next) {
      if (next === at) return;
      at = next;
      update().catch(failed);
    },
    saved: () => attached?.saved(),
    can: feature => !!attached?.can(feature),
    goToDefinition: async () => (await attached?.goToDefinition()) ?? false,
    references: async () => {
      if (attached) return attached.references();
      host.notify('No language server here can find references.');
      return false;
    },
    rename: async newName => (await attached?.rename(newName)) ?? false,
    format: async () => {
      if (attached) return attached.format();
      host.notify('No language server here can format this file.');
      return false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      attached?.dispose();
    },
  };
}
