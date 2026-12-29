// The app's own lint rules (eslint.config.js), tested in eslint-rules.test.mjs.

/**
 * A rejection handler that does nothing: `.catch(() => {})`, `.catch(() => undefined)`
 * or the same as `.then`'s second argument, with no comment saying why.
 */
const noSilentCatch = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      silent:
        'Report the failure, or say in a comment inside the handler why it is safe to drop: a failed action must not go unsaid (ganymede-ui#461).',
    },
  },
  create(context) {
    const doesNothing = body =>
      body.type === 'BlockStatement'
        ? body.body.length === 0
        : body.type === 'Identifier' && body.name === 'undefined';
    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== 'MemberExpression') return;
        const { name } = callee.property;
        if (name !== 'catch' && name !== 'then') return;
        const handler = node.arguments[name === 'catch' ? 0 : 1];
        if (handler?.type !== 'ArrowFunctionExpression' && handler?.type !== 'FunctionExpression')
          return;
        if (!doesNothing(handler.body)) return;
        if (context.sourceCode.getCommentsInside(handler).length > 0) return;
        context.report({ node: handler, messageId: 'silent' });
      },
    };
  },
};

// The directives ESLint obeys (a `//` comment can't open a disabled block).
// `eslint-disable`, or `/* eslint <rule>: off */`, which does the same.
const DIRECTIVE = /^\s*eslint(?:-disable(-next-line|-line)?)?(?=\s|$)/;

// A suppression nobody explained passes a new rule without a word (#1378).
// check-disable-reasons.mjs runs this with inline config off, so no comment
// can silence it.
const disableReason = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      bare: 'Say why after ` -- ` in this comment: a bare eslint directive passes new rules unnoticed (#1378).',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = DIRECTIVE.exec(comment.value);
          if (!directive || (comment.type === 'Line' && !directive[1])) continue;
          // ESLint's own separator: what follows it is the description.
          const reason = comment.value
            .split(/\s-{2,}\s/)
            .slice(1)
            .join(' ');
          if (!/\p{L}{3}/u.test(reason)) context.report({ loc: comment.loc, messageId: 'bare' });
        }
      },
    };
  },
};

export default { rules: { 'no-silent-catch': noSilentCatch, 'disable-reason': disableReason } };

// The modules that wrap a stored value, each catching a blocked store; only
// they touch browser storage. A new one goes here; one that no longer does
// comes out (eslint-rules.test.mjs checks).
export const STORAGE_MODULES = [
  'packages/agent/src/settings.ts',
  ...[
    'agent-workspace',
    'app-theme',
    'applied-moves',
    'backends',
    'code-font',
    'console-recents',
    'crash-reports',
    'emmet/settings',
    'journal',
    'journal-notify-settings',
    'markdown-preview',
    'onboarding',
    'pyodide-settings',
    'recents',
    'reference',
    'shortcuts',
    'storage-notice',
    'type-errors',
    'update-notice',
    'variables',
    'wrap-code',
  ].map(name => `src/lib/${name}.ts`),
];
