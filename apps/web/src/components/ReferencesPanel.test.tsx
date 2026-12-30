// The list of where a name is used (#1541): its lines, read a few files at a
// time, and its keys.
import type { ServiceManager } from '@jupyterlab/services';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState, type ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readTextFile } from '../lib/text-document';
import type { FoundReferences } from '../lib/lsp/file-load';
import { fakeBackend } from '../test/fakes';
import { textFiles } from '../test/text-files';
import { MAX_FILES_READ, READS_AT_ONCE, ReferencesPanel, type ReadLines } from './ReferencesPanel';

afterEach(cleanup);

/** The panel with what it reads kept beside it, as the page keeps it. */
function Kept(props: Omit<ComponentProps<typeof ReferencesPanel>, 'lines' | 'onRead'>) {
  const [lines, setLines] = useState<ReadLines>(new Map());
  return (
    <ReferencesPanel
      {...props}
      lines={lines}
      onRead={(path, read) => setLines(l => new Map(l).set(path, read))}
    />
  );
}

const place = (line: number, character: number, length = 5) => ({
  line,
  character,
  end: { line, character: character + length },
});

const FOUND: FoundReferences = {
  name: 'plume',
  path: 'a.py',
  source: 'def plume():\n    plume()\n',
  files: [
    { path: 'a.py', places: [place(0, 4), place(1, 4)] },
    { path: 'b.py', places: [place(1, 0)] },
  ],
  elsewhere: 0,
};

function show(
  found = FOUND,
  {
    disk = textFiles({ 'b.py': '\uFEFF#\r\nplume() <b>&\r\n' }),
    chosen,
    focus = false,
  }: { disk?: ReturnType<typeof textFiles>; chosen?: string; focus?: boolean } = {},
) {
  const backend = fakeBackend({ contents: disk.contents } as unknown as ServiceManager.IManager);
  const onChoose = vi.fn();
  const onClose = vi.fn();
  const takeFocus = vi.fn(() => focus);
  takeFocus.mockReturnValueOnce(focus).mockReturnValue(false);
  const view = render(
    <StrictMode>
      <Kept
        read={path => readTextFile(backend, path).then(f => f.text)}
        found={found}
        chosen={chosen}
        takeFocus={takeFocus}
        onChoose={onChoose}
        onClose={onClose}
      />
    </StrictMode>,
  );
  return { view, disk, onChoose, onClose };
}

const places = () => screen.getAllByRole('button').filter(b => b.classList.contains('reference'));
const texts = () => places().map(b => b.textContent);

describe('ReferencesPanel', () => {
  it.each([
    [1, 1, 'plume', '1 reference to plume in 1 file'],
    [4, 3, 'plume', '12 references to plume in 3 files'],
    [1, 2, '', '2 references in 2 files'],
  ])('heads %i places in each of %i files', (each, files, name, wanted) => {
    const all = Array.from({ length: files }, (_, i) => ({
      path: `${i}`,
      places: Array.from({ length: each }, (_, line) => place(line, 0)),
    }));
    show({ ...FOUND, name, files: all });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(wanted);
  });

  it('is a region with the places by file, their lines as text, the name marked', async () => {
    const { view } = show();
    expect(
      screen.getByRole('region', { name: '3 references to plume in 2 files' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(texts()).toEqual(['Line 1 def plume():', 'Line 2 plume()', 'Line 2 plume() <b>&']),
    );
    expect(screen.getByRole('list', { name: 'b.py' })).toBeInTheDocument();
    expect([...view.container.querySelectorAll('mark')].map(m => m.textContent)).toEqual([
      'plume',
      'plume',
      'plume',
    ]);
    expect(view.container.querySelector('b')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('3 references to plume in 2 files');
  });

  it('counts the places that aren’t opened from here', () => {
    show({ ...FOUND, elsewhere: 2 });
    expect(screen.getByRole('status')).toHaveTextContent(
      '3 references to plume in 2 files, and 2 more in files that aren’t opened from here',
    );
  });

  it('cuts a long line around the name', () => {
    const source = `  ${'a'.repeat(300)}plume${'b'.repeat(300)}`;
    const found = { ...FOUND, source, files: [{ path: 'a.py', places: [place(0, 302)] }] };
    const { view } = show(found);
    const code = view.container.querySelector('code')!.textContent!;
    expect(code).toBe(`…${'a'.repeat(20)}plume${'b'.repeat(135)}…`);
  });

  it('shows line numbers alone for a file that can’t be read', async () => {
    const disk = textFiles();
    show(FOUND, { disk });
    await waitFor(() => expect(disk.contents.get).toHaveBeenCalled());
    expect(texts()[2]).toBe('Line 2 ');
  });

  it('doesn’t take the line’s text from before a byte order mark', async () => {
    const found = { ...FOUND, files: [{ path: 'b.py', places: [place(0, 0)] }] };
    const { view } = show(found, { disk: textFiles({ 'b.py': '\uFEFFplume()\n' }) });
    await waitFor(() => expect(view.container.querySelector('mark')).toHaveTextContent('plume'));
    expect(view.container.querySelector('code')!.textContent).toBe('plume()');
  });

  it('marks to the end of the line a name that ends on a later one', () => {
    const places = [{ line: 0, character: 4, end: { line: 1, character: 1 } }];
    const { view } = show({ ...FOUND, files: [{ path: 'a.py', places }] });
    expect(view.container.querySelector('mark')!.textContent).toBe('plume():');
  });

  it.each(['input', 'textarea', 'button'])('leaves the focus in a %s gone to meanwhile', tag => {
    const field = document.body.appendChild(document.createElement(tag));
    field.focus();
    show(FOUND, { focus: true });
    expect(field).toHaveFocus();
    field.remove();
  });

  it('takes it from the editor, but not from the editor’s find field', () => {
    const editor = document.body.appendChild(document.createElement('div'));
    editor.className = 'file-editor';
    editor.innerHTML = '<input><div class="cm-content" tabindex="0"></div>';
    const [field, content] = [...editor.children] as HTMLElement[];
    field!.focus();
    show(FOUND, { focus: true });
    expect(field).toHaveFocus();
    cleanup();
    content!.focus();
    show(FOUND, { focus: true });
    expect(places()[0]).toHaveFocus();
    editor.remove();
  });

  it.each(['dialog', 'alertdialog'])('takes no focus while a %s is open', role => {
    const sheet = document.body.appendChild(document.createElement('div'));
    sheet.setAttribute('role', role);
    show(FOUND, { focus: true });
    expect(document.body).toHaveFocus();
    sheet.remove();
  });

  it('leaves a key with a modifier to the page', async () => {
    const { onClose } = show(FOUND, { focus: true });
    for (const key of ['Shift', 'Control', 'Alt', 'Meta']) {
      await userEvent.keyboard(`{${key}>}{ArrowDown}{Escape}{/${key}}`);
    }
    expect(places()[0]).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  const many = (count: number): FoundReferences => ({
    ...FOUND,
    files: Array.from({ length: count }, (_, i) => ({ path: `${i}.py`, places: [place(0, 0)] })),
  });

  /** A disk whose reads wait to be let go. */
  function slow() {
    const disk = textFiles();
    const waiting: (() => void)[] = [];
    const asked = new Set<string>();
    disk.contents.get = vi.fn((path: string) => {
      asked.add(path);
      return new Promise<never>((_, reject) => waiting.push(() => reject(new Error('gone'))));
    }) as never;
    const release = async () => {
      for (const go of waiting.splice(0)) go();
      await new Promise(r => setTimeout(r));
    };
    return { disk, asked, waiting, release };
  }

  it('reads a few files at a time, and no more than so many', async () => {
    const { disk, asked, waiting, release } = slow();
    const backend = fakeBackend({ contents: disk.contents } as unknown as ServiceManager.IManager);
    render(
      <Kept
        read={path => readTextFile(backend, path).then(f => f.text)}
        found={many(MAX_FILES_READ + 10)}
        takeFocus={() => false}
        onChoose={() => {}}
        onClose={() => {}}
      />,
    );
    expect(waiting).toHaveLength(READS_AT_ONCE);
    while (waiting.length) await release();
    expect(asked.size).toBe(MAX_FILES_READ);
  });

  it('stops reading once it is gone', async () => {
    const { disk, asked, release } = slow();
    const backend = fakeBackend({ contents: disk.contents } as unknown as ServiceManager.IManager);
    const view = render(
      <Kept
        read={path => readTextFile(backend, path).then(f => f.text)}
        found={many(20)}
        takeFocus={() => false}
        onChoose={() => {}}
        onClose={() => {}}
      />,
    );
    view.unmount();
    await release();
    await release();
    expect(asked.size).toBe(READS_AT_ONCE);
  });

  it('moves with the arrows, Home and End, with one place in the Tab order', async () => {
    const { onChoose } = show(FOUND, { focus: true });
    const stops = () => places().map(b => b.tabIndex);
    expect(places()[0]).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(places()[2]).toHaveFocus();
    expect(stops()).toEqual([-1, -1, 0]);
    await userEvent.keyboard('{Home}');
    expect(places()[0]).toHaveFocus();
    await userEvent.keyboard('{End}{ArrowUp}');
    expect(places()[1]).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onChoose).toHaveBeenCalledWith('a.py', { line: 1, character: 4 }, 'a.py:1:4');
  });

  it('marks the place chosen, which Tab then reaches', () => {
    show(FOUND, { chosen: 'b.py:1:0' });
    expect(places().map(b => b.getAttribute('aria-current'))).toEqual([null, null, 'true']);
    expect(places().map(b => b.tabIndex)).toEqual([-1, -1, 0]);
    expect(document.body).toHaveFocus();
  });

  it('closes by its button and by Escape', async () => {
    const { onClose } = show(FOUND, { focus: true });
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Close references' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
