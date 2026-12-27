// The app's own lint rules (eslint.config.js), tested in eslint-rules.test.mjs.

/** `.catch(() => {})` with nothing in it, not even a comment saying why. */
const noSilentCatch = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      silent:
        'Report the failure, or say in a comment inside the braces why it is safe to drop: a failed action must not go unsaid (ganymede-ui#461).',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== 'MemberExpression' || callee.property.name !== 'catch') return;
        const handler = node.arguments[0];
        if (handler?.type !== 'ArrowFunctionExpression' && handler?.type !== 'FunctionExpression')
          return;
        const { body } = handler;
        if (body.type !== 'BlockStatement' || body.body.length > 0) return;
        if (context.sourceCode.getCommentsInside(body).length > 0) return;
        context.report({ node: handler, messageId: 'silent' });
      },
    };
  },
};

export default { rules: { 'no-silent-catch': noSilentCatch } };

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
