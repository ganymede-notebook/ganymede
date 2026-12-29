import { describe, expect, it } from 'vitest';
import { NotebookDocument } from './notebook-document';
import { python } from './python';

const cells = (...sources: string[]) => sources.map((source, i) => ({ id: `c${i}`, source }));

describe('NotebookDocument', () => {
  it('joins the cells with a blank line and ends the text with a newline', () => {
    const doc = new NotebookDocument(cells('a = 1', '', 'b = a'), undefined);
    expect(doc.text).toBe('a = 1\n\n\n\nb = a\n');
    expect(doc.cells.map(c => c.from)).toEqual([0, 7, 9]);
    expect(new NotebookDocument([], undefined).text).toBe('');
  });

  it('maps positions to cells and back', () => {
    const doc = new NotebookDocument(cells('x = 1\ny = 2', 'z'), undefined);
    const at = (line: number, character: number) => {
      const found = doc.locate(doc.offsetAt({ line, character }))!;
      return [found.cell.id, found.offset];
    };
    expect(at(0, 0)).toEqual(['c0', 0]);
    expect(at(1, 4)).toEqual(['c0', 10]);
    // The line between two cells is the end of the first.
    expect(at(2, 0)).toEqual(['c0', 11]);
    expect(at(3, 0)).toEqual(['c1', 0]);
    // Past a line, the text or before it: kept inside.
    expect(at(0, 99)).toEqual(['c0', 5]);
    expect(at(99, 0)).toEqual(['c1', 1]);
    expect(at(-1, 3)).toEqual(['c0', 0]);
    expect(doc.offsetOf('c1', 1)).toBe(doc.text.indexOf('z') + 1);
    expect(doc.offsetOf('gone', 0)).toBeUndefined();
  });

  it('counts UTF-16 units, as the protocol does', () => {
    const doc = new NotebookDocument(cells('s = "🪐é"', 'x = "🪐" + y'), undefined);
    const found = doc.locate(doc.offsetAt({ line: 2, character: 11 }))!;
    expect(found.cell.source.slice(found.offset)).toBe('y');
  });

  it('gives CRLF and CR cells the line breaks their editor has', () => {
    const doc = new NotebookDocument(cells('a = 1\r\nb = 2\rc = 3', '%ls\r\nd'), python);
    expect(doc.cells[0]!.source).toBe('a = 1\nb = 2\nc = 3');
    expect(doc.text).toBe('a = 1\nb = 2\nc = 3\n\n...\nd\n');
  });
});
