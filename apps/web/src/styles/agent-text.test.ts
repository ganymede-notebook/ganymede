import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** jsdom doesn't load the stylesheet, so its rules are read as text. */
describe("the agent panel's text size (#1445)", () => {
  const css = readFileSync(resolve(process.cwd(), 'src/styles/app.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({
    selector: m[1]!.trim(),
    body: m[2]!,
  }));
  const agent = rules.filter(r => /\.agent-/.test(r.selector));

  it('leaves no fixed pixel font size on the panel', () => {
    expect(agent.length).toBeGreaterThan(20);
    // What a `calc()` scales is taken out: any pixels left are fixed.
    const fixed = agent.filter(r =>
      r.body
        .replace(/calc\([\d.]+px \* var\(--agent-scale, 1\)\)/g, '')
        .split(';')
        .some(d => /^\s*font(-size)?\s*:.*\dpx/.test(d)),
    );
    expect(fixed.map(r => r.selector)).toEqual([]);
  });

  it('scales the list indent, and the task item that takes some of it back', () => {
    const body = (selector: string) => rules.find(r => r.selector === selector)?.body;
    expect(body('.agent-md-task-item')).toContain('calc(-14px * var(--agent-scale, 1))');
    expect(body('.agent-md ul,\n.agent-md ol')).toContain(
      'calc(28px * var(--agent-scale, 1) - 10px)',
    );
  });

  it('scales what the panel shares with the rest of the page', () => {
    for (const shared of ['.push-button', '.link-button', '.inspector-empty']) {
      const scope =
        shared === '.push-button'
          ? ':where(.agent-panel, .agent-disabled)'
          : ':where(.agent-panel)';
      const rule = rules.find(r => r.selector === `${scope} ${shared}`);
      expect(rule?.body, shared).toMatch(
        /font-size:\s*calc\([\d.]+px \* var\(--agent-scale, 1\)\)/,
      );
    }
  });
});
