import { Platform } from '@lumino/domutils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `shortcuts.ts` reads the platform when it loads, and sets Lumino's flag on a Mac.
const wasMac = Platform.IS_MAC;
async function load(platform: string) {
  vi.resetModules();
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
  const { editableSections, filterSections } = await import('./shortcut-sections');
  return (query: string) =>
    filterSections(editableSections([], false, false), query).flatMap(s =>
      s.rows.map(r => r.label),
    );
}

describe('searching the shortcuts by key (#1681)', () => {
  afterEach(() => {
    Reflect.set(Platform, 'IS_MAC', wasMac);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  describe('on a Mac, iPad or iPhone', () => {
    let search: (query: string) => string[];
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
  });

  it('finds a key as Windows and Linux write it', async () => {
    const search = await load('Linux x86_64');
    expect(search('ctrl+alt+/')).toEqual(['Keyboard Shortcuts']);
    expect(search('alt+ctrl+/')).toEqual(['Keyboard Shortcuts']);
    expect(search('ctrl+s')).toContain('Save');
  });
});
