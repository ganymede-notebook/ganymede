/**
 * Renders a hover's Markdown on a page with no notebook (ganymede#1570): the
 * renderer and highlighting cells use, without their outputs, math or images.
 */
import { createMarkdownParser } from '@jupyterlab/markedparser-extension';
import {
  RenderMimeRegistry,
  markdownRendererFactory,
  type IRenderMimeRegistry,
} from '@jupyterlab/rendermime';
import { editorLanguages } from '../editor-setup';

export const createHoverRendermime = (): IRenderMimeRegistry =>
  new RenderMimeRegistry({
    initialFactories: [markdownRendererFactory],
    markdownParser: createMarkdownParser(editorLanguages),
  });
