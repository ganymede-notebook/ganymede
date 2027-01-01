/** The drive that holds notebooks and files in browser storage. */
import { PathExt } from '@jupyterlab/coreutils';
import type { Contents } from '@jupyterlab/services';
import { BrowserStorageDrive } from '@jupyterlite/services';

/**
 * JupyterLite's drive, whose new untitled items never replace one. Its own
 * `newUntitled` takes the name from a counter for each type and writes it
 * without looking, so this one first moves the counter past names that are
 * taken. Calls in one drive run one at a time; two browser tabs can still
 * race each other.
 */
export class BrowserDrive extends BrowserStorageDrive {
  /** Settles when the last `newUntitled` call has. */
  private _last: Promise<unknown> = Promise.resolve();

  override newUntitled(options?: Contents.ICreateOptions) {
    const made = this._last.then(async () => {
      await this._skipTaken(options);
      return super.newUntitled(options);
    });
    this._last = made.catch(() => {
      // Safe to drop: the caller gets the error from `made`.
    });
    return made;
  }

  /** Moves the type's counter until the next name it gives is free. */
  private async _skipTaken(options: Contents.ICreateOptions = {}): Promise<void> {
    const { path = '', type = 'notebook' } = options;
    // The counters and names `BrowserStorageDrive.newUntitled` uses.
    const kind = type === 'directory' || type === 'notebook' ? type : 'file';
    const ext = options.ext && !options.ext.startsWith('.') ? `.${options.ext}` : options.ext;
    const nameFor = (n: number) => {
      if (kind === 'directory') return `Untitled Folder${n || ''}`;
      if (kind === 'notebook') return `Untitled${n || ''}.ipynb`;
      return `untitled${n || ''}${ext ?? ''}`;
    };
    const counters = await this.counters;
    const storage = await this.storage;
    let next = ((await counters.getItem<number>(kind)) ?? -1) + 1;
    // Storage itself, not `get`, which decodes the path and may ask a server.
    while ((await storage.getItem(PathExt.join(path, nameFor(next)))) !== null) {
      await counters.setItem(kind, next);
      next += 1;
    }
  }
}
