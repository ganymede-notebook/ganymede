import type { LanguageSupport } from '@codemirror/language';
import { PostgreSQL, SQLDialect, sql } from '@codemirror/lang-sql';
import { highlightCode } from '@lezer/highlight';
import { jupyterHighlightStyle } from '@jupyterlab/codemirror';

// SQL highlighting for DuckDB (#708): a DuckDB dialect, and a static
// highlighter for the DuckDB console's scrollback. SQL inside templates is
// embedded-languages.ts. Loaded on demand, as JupyterLab itself loads lang-sql.

/** Words DuckDB has that PostgreSQL's list lacks. */
const DUCKDB_KEYWORDS =
  'qualify pivot unpivot pivot_wider pivot_longer summarize describe pragma install load ' +
  'attach detach macro exclude replace columns asof positional anti semi lambda ' +
  'tablesample reservoir bernoulli system ' +
  'force checkpoint vacuum export import database show ' +
  'returning virtual generated always ignore respect nulls';

const DUCKDB_TYPES =
  'hugeint uhugeint ubigint uinteger usmallint utinyint tinyint int1 int2 int4 int8 ' +
  'float4 float8 struct union varint bignum bit bitstring blob bytea uuid json ' +
  'interval timestamptz timestamp_s timestamp_ms timestamp_ns datetime enum ' +
  'varchar decimal';

/** PostgreSQL plus what DuckDB adds. */
export const duckdbDialect = SQLDialect.define({
  ...PostgreSQL.spec,
  keywords: `${PostgreSQL.spec.keywords ?? ''} ${DUCKDB_KEYWORDS}`,
  types: `${PostgreSQL.spec.types ?? ''} ${DUCKDB_TYPES}`,
});

export function duckdbSql(): LanguageSupport {
  return sql({ dialect: duckdbDialect });
}

/** Fills `el` with `code`, highlighted as DuckDB SQL in the notebook's colors. */
export function highlightSqlInto(el: HTMLElement, code: string): void {
  el.textContent = '';
  const tree = duckdbDialect.language.parser.parse(code);
  highlightCode(
    code,
    tree,
    jupyterHighlightStyle,
    (token, classes) => {
      const span = document.createElement('span');
      span.className = classes;
      span.textContent = token;
      el.appendChild(span);
    },
    () => {
      el.appendChild(document.createTextNode('\n'));
    },
  );
}
