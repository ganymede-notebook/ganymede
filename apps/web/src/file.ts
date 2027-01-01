/**
 * file.html: the Apple apps' editor for a text file (ganymede#1502). The apps
 * load it from their own bundle, so it has no server; the app asks one for it
 * about language servers only (`lib/lsp/app-servers.ts`). See
 * `lib/file-page.ts` for what it and the app say to each other. The theme and
 * code font arrive as they do for the app's notebook page and reference
 * (`window.ganymedeTheme`, `window.ganymedeCodeFont`); `window.ganymedeWrapCode`
 * is the Wrap Code switch, `window.ganymedeEmmetTab` Emmet's Tab and
 * `window.ganymedeTypeErrors` the marks for problems.
 */
// The code font's size and family for `.cm-editor`, as notebook cells get them.
import '@jupyterlab/codemirror/style/base.css';
import light from '@jupyterlab/theme-light-extension/style/variables.css?inline';
import dark from '@jupyterlab/theme-dark-extension/style/variables.css?inline';
import { onThemeChange, startTheme } from './lib/app-theme';
import { startCodeFont } from './lib/code-font';
import { createFilePage, type FileBridge, type FileMessage } from './lib/file-page';
import { setAppKeyboardUp } from './lib/on-screen-keyboard';
import { TOUCH_QUERY } from './lib/touch-query';
import { setEmmetTabEnabled } from './lib/emmet/settings';
import { createAppServers, type AppQuestion, type SocketEvent } from './lib/lsp/app-servers';
import { setTypeErrorsEnabled } from './lib/type-errors';
import { setWrapCodeEnabled } from './lib/wrap-code';

import './styles/app.css';
import './styles/file.css';

declare global {
  interface Window {
    /** Set by the Apple apps before the page loads. */
    ganymedeWrapCode?: unknown;
    ganymedeEmmetTab?: unknown;
    ganymedeTypeErrors?: unknown;
    __ganymedeFile?: FileBridge & {
      setWrap(on: boolean): void;
      setEmmetTab(on: boolean): void;
      setTypeErrors(on: boolean): void;
      /** What happened to a language server's socket. */
      socket(event: SocketEvent): void;
      /** Whether the on-screen keyboard is up, which the iPhone app says. */
      keyboard(on: boolean): void;
    };
  }
}

type Handler = { postMessage(message: FileMessage): void };

/** Answers with a promise, which the app settles. */
type ServerHandler = { postMessage(question: AppQuestion): Promise<unknown> };

const handlers = (
  window as {
    webkit?: { messageHandlers?: { ganymedeFile?: Handler; ganymedeServer?: ServerHandler } };
  }
).webkit?.messageHandlers;
const post = (message: FileMessage) => handlers?.ganymedeFile?.postMessage(message);
const servers = createAppServers(
  question =>
    handlers?.ganymedeServer?.postMessage(question) ?? Promise.reject(new Error('No server')),
);

// JupyterLab's `--jp-*` variables, which the editor's colors come from.
const variables = document.createElement('style');
document.head.prepend(variables);
onThemeChange(({ scheme }) => {
  variables.textContent = scheme === 'dark' ? dark : light;
  document.body.dataset.jpThemeLight = String(scheme === 'light');
});
startTheme();
startCodeFont();
setWrapCodeEnabled(window.ganymedeWrapCode === true);
setEmmetTabEnabled(window.ganymedeEmmetTab !== false);
setTypeErrorsEnabled(window.ganymedeTypeErrors !== false);

/** The editor, and the list of references under it. */
const whole = document.getElementById('file-page')!;
const page = createFilePage(document.getElementById('file-root')!, post, servers);

const setCodeFont = window.ganymedeSetCodeFont;
window.ganymedeSetCodeFont = value => {
  setCodeFont?.(value);
  page.editor()?.measure();
};

window.__ganymedeFile = {
  set: page.set,
  setName: page.setName,
  saved: page.saved,
  reveal: page.reveal,
  setReadOnly: page.setReadOnly,
  text: page.text,
  command: page.command,
  setWrap: setWrapCodeEnabled,
  setEmmetTab: setEmmetTabEnabled,
  setTypeErrors: setTypeErrorsEnabled,
  socket: servers.event,
  keyboard: setAppKeyboardUp,
};

// The on-screen keyboard of an iPad or iPhone covers the page rather than
// resizing it: fit what is left, and keep the cursor in it.
const viewport = window.visualViewport;
if (viewport) {
  let height = viewport.height;
  const fit = () => {
    whole.style.height = `${viewport.height}px`;
    whole.style.transform = viewport.offsetTop ? `translateY(${viewport.offsetTop}px)` : '';
    if (viewport.height < height) page.editor()?.revealCursor();
    height = viewport.height;
  };
  viewport.addEventListener('resize', fit);
  viewport.addEventListener('scroll', fit);
}

// The keys over the on-screen keyboard (ganymede#1624), never on a Mac. Loaded
// now, not at the first focus: the row takes the window's height without the
// keyboard while nothing is typed in.
if (window.matchMedia(TOUCH_QUERY).matches) {
  import('./lib/file-keys').then(
    ({ showKeys }) =>
      showKeys({
        editor: page.editor,
        host: document.getElementById('file-root')!,
        onEditingChange: on => post({ type: 'typing', on }),
        onTop: top => {
          const shows = top !== undefined;
          if (shows === whole.classList.contains('keys')) return;
          // The editor gets shorter by the row, and keeps the cursor in it.
          whole.classList.toggle('keys', shows);
          if (shows) page.editor()?.revealCursor();
        },
      }),
    (e: unknown) => console.error(e),
  );
}

post({ type: 'ready' });
