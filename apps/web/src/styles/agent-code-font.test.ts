import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** jsdom doesn't load the stylesheet, so its rules are read as text. */
describe('code in the agent panel takes the code font (#1450)', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/styles/app.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({
    selector: m[1]!.trim(),
    declarations: m[2]!.split(';').map(d => d.trim()),
  }));
  const agent = rules.filter(r => /\.agent-/.test(r.selector));
  /** The agent rules that set a monospace face. */
  const mono = agent.filter(r =>
    r.declarations.some(d => /^font(-family)?:.*var\(--font-mono\)/.test(d)),
  );

  it('names it ahead of the system monospace in every such rule', () => {
    expect(mono.map(r => r.selector).sort()).toEqual([
      '.agent-code-block',
      '.agent-md code',
      '.agent-md-code-lang',
      '.agent-md-pre',
    ]);
    for (const rule of mono) {
      const face = rule.declarations.find(d => d.includes('var(--font-mono)'));
      expect(face, rule.selector).toContain('var(--code-font, var(--font-mono))');
    }
  });

  it('turns on its features after the `font` shorthand, which resets them', () => {
    for (const rule of mono) {
      const features = rule.declarations.indexOf(
        'font-feature-settings: var(--code-font-features, normal)',
      );
      const shorthand = rule.declarations.findIndex(d => d.startsWith('font:'));
      expect(features, rule.selector).toBeGreaterThan(shorthand);
    }
  });
});
