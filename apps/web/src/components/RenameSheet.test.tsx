import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RenameSheet } from './RenameSheet';

afterEach(cleanup);

const FILES = [
  { path: 'pkg/moons.py', places: 2 },
  { path: 'pkg/plumes.py', places: 1 },
];

function open(writing?: string, own = true, files = FILES) {
  const onRename = vi.fn();
  const onCancel = vi.fn();
  const behind = vi.fn();
  window.addEventListener('keydown', behind);
  const view = render(
    <RenameSheet
      oldName="plume"
      newName="eruption"
      files={files}
      own={own}
      writing={writing}
      onRename={onRename}
      onCancel={onCancel}
    />,
  );
  return { onRename, onCancel, behind, view };
}
const button = (name: string) => screen.getByRole('button', { name });

describe('RenameSheet', () => {
  it('names the change, the files with their counts, and what is saved', () => {
    open();
    const dialog = screen.getByRole('dialog', { name: 'Rename plume to eruption in 2 files?' });
    expect(
      within(dialog)
        .getAllByRole('listitem')
        .map(li => li.textContent),
    ).toEqual(['pkg/moons.py2 changes', 'pkg/plumes.py1 change']);
    expect(dialog).toHaveTextContent('All are saved now');
    expect(dialog).toHaveTextContent('Undo covers only this file.');
  });

  it.each([
    [FILES, 'All are saved now.'],
    [FILES.slice(0, 1), 'It is saved now.'],
  ])('says nothing of this file when it has no change: %j', (files, said) => {
    open(undefined, false, files);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(said);
    expect(dialog).not.toHaveTextContent('Undo');
    expect(dialog).not.toHaveTextContent('unsaved');
  });

  it('renames on Enter, its default', async () => {
    const { onRename, onCancel } = open();
    expect(button('Rename')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('cancels with the button and with Escape, which nothing behind hears', async () => {
    const { onCancel, onRename, behind } = open();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(button('Cancel'));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onRename).not.toHaveBeenCalled();
    expect(behind).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }));
  });

  it('says what it is writing, and takes no answer then', async () => {
    const { onCancel } = open('pkg/plumes.py');
    expect(screen.getByRole('status')).toHaveTextContent('Saving pkg/plumes.py…');
    expect(button('Rename')).toBeDisabled();
    expect(button('Cancel')).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(onCancel).not.toHaveBeenCalled();
  });
});
