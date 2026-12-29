/**
 * A notebook's code cells as the one text a language server reads: the
 * cells' sources in order, a blank line between them, so a name defined in
 * one is known in the next. It keeps where each cell is in that text, to
 * send the server's positions back to their cells.
 *
 * A text file open in the editor (`file-servers.ts`, #1513) is the same
 * thing with one cell, sent as it is.
 *
 * Offsets are UTF-16 units, as CodeMirror and the protocol count them, and
 * line breaks are `\n`, as a cell's editor has them.
 */

/** A language's own handling of a cell (`adapters.ts`). */
export interface LanguageAdapter {
  mask(source: string): MaskedCell;
}

export interface MaskedCell {
  /** What the server reads: as long as the source, with the same line breaks. */
  text: string;
  /** Whether a diagnostic on `from`..`to` of the cell is no mistake in a notebook. */
  ignores(diagnostic: DiagnosticFacts, from: number, to: number): boolean;
  /**
   * Whether `from`..`to` of the cell touches text written over for the
   * server; an empty range, whether the character at it is.
   */
  masks(from: number, to: number): boolean;
  /**
   * Where text the server doesn't read as it is names `name` (a rename
   * would leave that use behind): the offset of the first use, or
   * undefined when there is none.
   */
  uses(name: string): number | undefined;
}

export interface DiagnosticFacts {
  code?: string | number;
  source?: string;
  message: string;
}

export interface DocumentCell {
  id: string;
  /** As its editor has it. */
  source: string;
  /** Where it starts in the document's text. */
  from: number;
  masked?: MaskedCell;
}

/** A position in the protocol's terms. */
export interface Position {
  line: number;
  character: number;
}

export class NotebookDocument {
  readonly text: string;
  readonly cells: readonly DocumentCell[];
  private readonly lines: number[] = [0];

  constructor(
    cells: Iterable<{ id: string; source: string }>,
    adapter: LanguageAdapter | undefined,
    /** A file: its one text is sent as it is, with nothing added or rewritten. */
    { file = false } = {},
  ) {
    const out: DocumentCell[] = [];
    let text = '';
    for (const cell of cells) {
      const source = file ? cell.source : cell.source.replace(/\r\n?/g, '\n');
      const masked = adapter?.mask(source);
      if (out.length) text += '\n\n';
      out.push({ id: cell.id, source, from: text.length, masked });
      text += masked?.text ?? source;
    }
    // A file ends in a newline: servers report one that doesn't.
    if (!file && text && !text.endsWith('\n')) text += '\n';
    this.text = text;
    this.cells = out;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) this.lines.push(i + 1);
  }

  /** The offset of a server's position, kept inside the text and its line. */
  offsetAt({ line, character }: Position): number {
    if (line < 0) return 0;
    const start = this.lines[line];
    if (start === undefined) return this.text.length;
    const next = this.lines[line + 1];
    const end = next === undefined ? this.text.length : next - 1;
    return Math.min(end, start + Math.max(0, character));
  }

  /** The position of `offset`, kept inside the text. */
  positionAt(offset: number): Position {
    const at = Math.min(this.text.length, Math.max(0, offset));
    let low = 0;
    let high = this.lines.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.lines[mid]! <= at) low = mid;
      else high = mid - 1;
    }
    return { line: low, character: at - this.lines[low]! };
  }

  /**
   * The cell `offset` is in, and the offset within it. Between two cells
   * is the end of the first.
   */
  locate(offset: number): { cell: DocumentCell; offset: number } | undefined {
    let low = 0;
    let high = this.cells.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.cells[mid]!.from <= offset) low = mid;
      else high = mid - 1;
    }
    const cell = this.cells[low];
    if (!cell) return undefined;
    return { cell, offset: Math.min(cell.source.length, Math.max(0, offset - cell.from)) };
  }

  /** The offset in the document of `offset` in the cell `id`. */
  offsetOf(id: string, offset: number): number | undefined {
    const cell = this.cells.find(c => c.id === id);
    return cell && cell.from + Math.min(cell.source.length, Math.max(0, offset));
  }
}
