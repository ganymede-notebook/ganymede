// What the pull request checks (check-pr-*.mjs) read from a description.

// A fenced code block or an HTML comment, each to the end when left open.
// Whichever starts first hides the other: a fence can hold `<!--`, as in
// release.sh's list of "Unreleased" lines.
const HIDDEN = /^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*\r?$|(?![\s\S]))|<!--[\s\S]*?(?:-->|(?![\s\S]))/gm

// The reason on the description's `<label>: <reason>` line, outside HTML
// comments and code blocks, or '' without one.
export function reason(body, label) {
  const visible = body.replace(HIDDEN, '')
  return new RegExp(`^[ \\t]*${label}:(.*)$`, 'm').exec(visible)?.[1].trim() ?? ''
}

export const MIN_REASON = 10
