// What the pull request checks (check-pr-*.mjs) read from a description.

// The reason on the description's `<label>: <reason>` line, outside HTML
// comments, or '' without one.
export function reason(body, label) {
  const visible = body.replace(/<!--[\s\S]*?(-->|$)/g, '')
  return new RegExp(`^[ \\t]*${label}:(.*)$`, 'm').exec(visible)?.[1].trim() ?? ''
}

export const MIN_REASON = 10
