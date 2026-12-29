import { afterEach, describe, expect, it, vi } from 'vitest';
import { emmetTabEnabled, resetEmmetTabForTests, setEmmetTabEnabled } from './settings';

afterEach(() => {
  vi.unstubAllGlobals();
  resetEmmetTabForTests();
});

describe('the switch where nothing can be kept (#1526)', () => {
  it('holds for the page', () => {
    const refuse = () => {
      throw new Error('private');
    };
    vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse, removeItem: refuse });
    expect(emmetTabEnabled()).toBe(true);
    setEmmetTabEnabled(false);
    expect(emmetTabEnabled()).toBe(false);
    setEmmetTabEnabled(true);
    expect(emmetTabEnabled()).toBe(true);
  });
});
