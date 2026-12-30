/**
 * A rename that reaches other files, asked for in the Apple apps' text editor
 * (ganymede#1575). `project-rename.ts` does it as in the browser app, through
 * what the app answers: the app asks the person, and writes only the files
 * they agreed to. Loaded for the first such rename.
 */
import type { Contents } from '@jupyterlab/services';
import { messageOf } from '../problems';
import { Timeout, type FileBackend } from '../text-document';
import type { AskApp } from './app-servers';
import type { ProjectRename } from './file-load';
import { renameAcross, type RenameHost } from './project-rename';

/** What the server answered the app; status 0 when nothing did. */
type Answer = { status: number; body?: Contents.IModel; message?: string };
/** What came of saving the page's own file. */
type Saved = {
  saved: boolean;
  /** The server didn't say whether it wrote the file. */
  unsure?: boolean;
  conflict?: 'changed' | 'deleted';
  problem?: string;
};

export type AppRenameHost = Pick<
  RenameHost,
  'gone' | 'writing' | 'close' | 'notify' | 'written'
> & {
  ask: AskApp;
  path(): string;
  readOnly(): boolean;
};

async function model(answer: Promise<unknown>): Promise<Contents.IModel> {
  const { status, body, message = `The server answered ${status}.` } = (await answer) as Answer;
  // Nothing says whether a save that was sent got there.
  if (status === 0) throw new Timeout(message);
  if (!body) throw Object.assign(new Error(message), { response: { status } });
  return body;
}

/** The app's way to the files, as the contents API gives them. */
const filesOf = (ask: AskApp): FileBackend => ({
  config: { kind: 'ganymede' },
  services: {
    contents: {
      get: (path, options) => model(ask({ ask: 'model', path, content: !!options?.content })),
      save: (path, body) =>
        model(
          ask({
            ask: 'write',
            path,
            text: body!.content as string,
            lastModified: body!.last_modified!,
          }),
        ),
    },
  },
});

export async function renameInApp(host: AppRenameHost, rename: ProjectRename): Promise<boolean> {
  const { ask } = host;
  let last: Saved = { saved: true };
  const document: RenameHost['document'] = {
    get path() {
      return host.path();
    },
    lastSave: 'nothing',
    snapshot: () => ({
      readOnly: host.readOnly(),
      conflict: last.conflict,
      problem: last.problem,
    }),
    async save() {
      try {
        last = (await ask({ ask: 'save' })) as Saved;
      } catch (e) {
        last = { saved: false, problem: messageOf(e) };
      }
      document.lastSave = last.saved ? 'written' : last.unsure ? 'unsure' : 'nothing';
      return last.saved;
    },
  };
  try {
    return await renameAcross(
      {
        ...host,
        backend: filesOf(ask),
        document,
        ask: async files =>
          (await ask({
            ask: 'rename',
            from: rename.oldName,
            to: rename.newName,
            files: files.map(({ path, places }) => ({ path, places })),
          }).catch(() => false)) === true,
      },
      rename,
    );
  } finally {
    ask({ ask: 'renamed' }).catch(() => {
      // Gone, and what it let be written with it.
    });
  }
}
