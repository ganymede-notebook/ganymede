import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** jsdom doesn't load the stylesheet, so its rules are read as text. */
describe("rendered Markdown's text size (#1449)", () => {
  const rules = ['jupyter.css', 'app.css'].flatMap(file => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles', file), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({
      selector: m[1]!.trim(),
      body: m[2]!,
    }));
  });
  const markdown = rules.filter(r => /\.jp-(MarkdownOutput|RenderedMarkdown)/.test(r.selector));

  it('leaves no fixed pixel font size on rendered Markdown', () => {
    expect(markdown.filter(r => /font-size/.test(r.body)).length).toBeGreaterThan(8);
    // What a `calc()` scales is taken out: any pixels left are fixed.
    const fixed = markdown.filter(r =>
      r.body
        .replace(/calc\([\d.]+px \* var\(--markdown-scale, 1\)\)/g, '')
        .split(';')
        .some(d => /^\s*font(-size)?\s*:.*\dpx/.test(d)),
    );
    expect(fixed.map(r => r.selector)).toEqual([]);
  });

  it("scales what JupyterLab fixes with a variable, and the text's measure", () => {
    // Every body a selector has: a heading's colour is a rule of its own.
    const rule = (selector: string) =>
      rules
        .filter(r => r.selector.split(/,\s*/).includes(selector))
        .map(r => r.body)
        .join('');
    for (const selector of [
      '.notebook-page .jp-OutputArea-output.jp-RenderedMarkdown',
      '.notebook-page .jp-OutputArea-output.jp-RenderedMarkdown pre',
      '.notebook-page .jp-RenderedMarkdown h5',
      '.notebook-page .jp-RenderedMarkdown table',
      '.journal-rendered .jp-RenderedMarkdown',
      '.journal-rendered .jp-RenderedMarkdown h5',
      '.journal-rendered .jp-RenderedMarkdown table',
    ]) {
      expect(rule(selector), selector).toMatch(
        /font-size:\s*calc\(var\(--jp-[a-z0-9-]+\) \* var\(--markdown-scale, 1\)\)/,
      );
    }
    expect(rule('.notebook-page .jp-MarkdownOutput')).toContain(
      'max-width: calc(700px * var(--markdown-scale, 1))',
    );
  });
});
