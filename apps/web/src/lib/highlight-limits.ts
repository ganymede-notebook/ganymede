/**
 * Longer fences and values stay plain text, like long streaming replies (#1139). Lives apart
 * from `code-highlight.ts` so a component can check the limit without loading CodeMirror.
 */
export const MAX_HIGHLIGHTED_CODE_LENGTH = 20_000;

/**
 * The longest text file (`file-editor.ts`) that is highlighted, in UTF-16 code units. The
 * editor parses only what it shows, so this is far above the limit for static code blocks
 * above, which would leave an ordinary source file plain.
 */
export const MAX_HIGHLIGHTED_FILE_LENGTH = 1_000_000;
