/**
 * file.html: the Apple apps' editor for a text file (ganymede#1502). The apps
 * load it from their own bundle, so it has no server and needs none. See
 * `lib/file-page.ts` for what it and the app say to each other. The theme and
 * code font arrive as they do for the app's notebook page and reference
 * (`window.ganymedeTheme`, `window.ganymedeCodeFont`); `window.ganymedeWrapCode`
 * is the Wrap Code switch and `window.ganymedeEmmetTab` Emmet's Tab.
 */
// The code font's size and family for `.cm-editor`, as notebook cells get them.
import '@jupyterlab/codemirror/style/base.css';
import light from '@jupyterlab/theme-light-extension/style/variables.css?inline';
import dark from '@jupyterlab/theme-dark-extension/style/variables.css?inline';
import { onThemeChange, startTheme } from './lib/app-theme';
import { startCodeFont } from './lib/code-font';
import { createFilePage, type FileBridge, type FileMessage } from './lib/file-page';
import { setEmmetTabEnabled } from './lib/emmet/settings';
import { setWrapCodeEnabled } from './lib/wrap-code';

import './styles/app.css';
import './styles/file.css';

declare global {
  interface Window {
    /** Set by the Apple apps before the page loads. */
    ganymedeWrapCode?: unknown;
    ganymedeEmmetTab?: unknown;
    __ganymedeFile?: FileBridge & {
      setWrap(on: boolean): void;
      setEmmetTab(on: boolean): void;
    };
  }
}

type Handler = { postMessage(message: FileMessage): void };

const handler = (window as { webkit?: { messageHandlers?: { ganymedeFile?: Handler } } }).webkit
  ?.messageHandlers?.ganymedeFile;
const post = (message: FileMessage) => handler?.postMessage(message);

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

const root = document.getElementById('file-root')!;
const page = createFilePage(root, post);

const setCodeFont = window.ganymedeSetCodeFont;
window.ganymedeSetCodeFont = value => {
  setCodeFont?.(value);
  page.editor()?.measure();
};

window.__ganymedeFile = {
  set: page.set,
  setName: page.setName,
  setReadOnly: page.setReadOnly,
  text: page.text,
  command: page.command,
  setWrap: setWrapCodeEnabled,
  setEmmetTab: setEmmetTabEnabled,
};

// The on-screen keyboard of an iPad or iPhone covers the page rather than
// resizing it: fit what is left, and keep the cursor in it.
const viewport = window.visualViewport;
if (viewport) {
  let height = viewport.height;
  const fit = () => {
    root.style.height = `${viewport.height}px`;
    root.style.transform = viewport.offsetTop ? `translateY(${viewport.offsetTop}px)` : '';
    if (viewport.height < height) page.editor()?.revealCursor();
    height = viewport.height;
  };
  viewport.addEventListener('resize', fit);
  viewport.addEventListener('scroll', fit);
}

post({ type: 'ready' });
