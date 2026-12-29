import type { IEditorLanguage } from '@jupyterlab/codemirror';

// Kept apart from embedded-languages.ts and sql-highlight.ts so lang-sql stays
// out of the main chunk: they are imported when a language loads, as
// JupyterLab loads lang-sql.

/** The default languages that hold other languages, and the rule of each. */
const HOSTS = new Map([
  ['Javascript', 'javascriptRule'],
  ['TypeScript', 'javascriptRule'],
  ['JSX', 'javascriptRule'],
  ['TSX', 'javascriptRule'],
  ['Python', 'pythonRule'],
  ['ipython', 'pythonRule'],
] as const);

/**
 * JupyterLab's default languages, with embedded SQL, HTML and CSS highlighted
 * in JavaScript, TypeScript and Python (#708, #1517), and a "DuckDB SQL"
 * language.
 */
export function withEmbeddedLanguages(defaults: readonly IEditorLanguage[]): IEditorLanguage[] {
  const out = defaults.map(spec => {
    const rule = HOSTS.get(spec.name as Parameters<typeof HOSTS.get>[0]);
    if (!rule || !spec.load) return spec;
    const load = spec.load.bind(spec);
    return {
      ...spec,
      async load() {
        const [support, embedded] = await Promise.all([
          load(),
          // Without the chunk (an old page after a deploy), the language
          // still loads, with its strings plain.
          import('./embedded-languages').catch(() => undefined),
        ]);
        return embedded ? embedded.withEmbedded(support, embedded[rule]) : support;
      },
    };
  });
  out.push({
    name: 'DuckDB SQL',
    displayName: 'DuckDB SQL',
    alias: ['duckdb'],
    mime: 'text/x-duckdb',
    extensions: [],
    async load() {
      return (await import('./sql-highlight')).duckdbSql();
    },
  });
  return out;
}
