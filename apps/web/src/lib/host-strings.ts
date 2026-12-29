/**
 * The string rules of the host languages that hold HTML, CSS or SQL: what
 * `embedded-languages.ts` leaves out of the text it parses, and what Emmet
 * (`emmet/`) reads and writes through (#1526).
 */

/** A JavaScript escape; one that stands for its second character has a group. */
export const JS_ESCAPES = /\\(?:([\\'"`$\r\n])|[^])/g;

/** A Python string's opening: its prefix and quote. */
export const PYTHON_OPENING = /^([a-z]*)("""|'''|"|')/i;

/**
 * The escapes and doubled braces of a Python string, a match with a group
 * standing for its second character; null when nothing is read differently.
 */
export function pythonEscapes(raw: boolean, format: boolean): RegExp | null {
  if (raw) return format ? /([{}])[{}]/g : null;
  return format ? /\\(?:([\\'"\r\n])|[^{}])|([{}])[{}]/g : /\\(?:([\\'"\r\n])|[^])/g;
}
