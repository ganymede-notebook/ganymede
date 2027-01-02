import { Platform } from '@lumino/domutils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShortcutSection } from './shortcut-sections';

// `shortcuts.ts` reads the platform when it loads, and sets Lumino's flag on a Mac.
const wasMac = Platform.IS_MAC;
async function load(platform: string) {
  vi.resetModules();
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
  const { editableSections, filterSections } = await import('./shortcut-sections');
  return (query: string, sections = editableSections([], false, false)) =>
    filterSections(sections, query).flatMap(s => s.rows.map(r => r.label));
}

/** Rows of our own, each with one binding, for keys no default has. */
function made(rows: Record<string, string[]>): ShortcutSection[] {
  return [
    {
      title: 'Made up',
      rows: Object.entries(rows).map(([label, keys]) => ({ id: label, label, keys: [keys] })),
    },
  ];
}

describe('searching the shortcuts by key (#1681)', () => {
  afterEach(() => {
    Reflect.set(Platform, 'IS_MAC', wasMac);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  describe('on a Mac, iPad or iPhone', () => {
    let search: Awaited<ReturnType<typeof load>>;
    beforeEach(async () => {
      search = await load('MacIntel');
    });

    it.each(['⌘S', '⌘ S', 'cmd+s', 'Accel S'])('finds Save by %s', query => {
      expect(search(query)).toContain('Save');
    });

    it('matches the signs as one key, not each by itself', () => {
      expect(search('⌘S')).not.toContain('Select all cells');
    });

    it.each(['⌥⌘/', '⌘⌥/', 'option+cmd+/'])('finds Keyboard Shortcuts by %s', query => {
      expect(search(query)).toEqual(['Keyboard Shortcuts']);
    });

    it.each([
      ['cmd+shift+p', 'Command palette'],
      ['shift+command+p', 'Command palette'],
      ['⇧⌘P', 'Command palette'],
      ['cmd+option+/', 'Keyboard Shortcuts'],
      ['shift+enter', 'Run cell, select below'],
      ['cmd+enter', 'Run cell'],
      ['shift+up', 'Extend selection above'],
    ])('finds by %s the command %s', (query, label) => {
      expect(search(query)).toContain(label);
    });

    it('finds a key of two keystrokes', () => {
      expect(search('d d')).toContain('Delete cells');
    });

    it.each([
      ['option', 'Keyboard Shortcuts'],
      ['opt', 'Keyboard Shortcuts'],
      ['cmd+option', 'Keyboard Shortcuts'],
      ['option+cmd', 'Keyboard Shortcuts'],
      ['cmd+option+', 'Keyboard Shortcuts'],
      ['opt+cmd+/', 'Keyboard Shortcuts'],
      ['cmd+shift', 'Command palette'],
      ['shift+command', 'Command palette'],
      ['control+option', 'Toggle Sidebar'],
      ['control+shift', 'Move cells up'],
      ['control+m', 'Leave the cell (command mode)'],
    ])('finds by the modifiers of %s the command %s (#1687)', (query, label) => {
      expect(search(query)).toContain(label);
    });

    it('lists by modifiers only the keys that have them', () => {
      expect(search('option')).not.toContain('Save');
      expect(search('cmd+option')).not.toContain('Save');
    });

    it('finds "command" in a label and as the ⌘ key', () => {
      const rows = made({ 'Run a command': ['A'], Other: ['Cmd B'], Neither: ['C'] });
      expect(search('command', rows)).toEqual(['Run a command', 'Other']);
    });

    it.each(['cmd+option', 'cmd+option+', 'alt+option'])('finds ⌥⇧⌘K by %s', query => {
      expect(search(query, made({ Three: ['Alt Shift Cmd K'] }))).toEqual(['Three']);
    });

    it.each(['cmd+option+k', 'k+option'])('reads %s as one key, not as modifiers', query => {
      expect(search(query, made({ Three: ['Alt Shift Cmd K'] }))).toEqual([]);
    });

    it('does not take modifiers from two keystrokes', () => {
      expect(search('cmd+option', made({ Two: ['Alt A', 'Cmd B'] }))).toEqual([]);
    });
  });

  it('finds a key as Windows and Linux write it', async () => {
    const search = await load('Linux x86_64');
    expect(search('ctrl+alt+/')).toEqual(['Keyboard Shortcuts']);
    expect(search('alt+ctrl+/')).toEqual(['Keyboard Shortcuts']);
    expect(search('ctrl+s')).toContain('Save');
  });

  it.each(['control', 'option', 'control+alt'])(
    'finds a Ctrl+Alt key on Linux by %s (#1687)',
    async query => {
      const search = await load('Linux x86_64');
      expect(search(query)).toContain('Toggle Sidebar');
    },
  );
});
