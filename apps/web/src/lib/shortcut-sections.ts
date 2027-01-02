import { CommandRegistry } from '@lumino/commands';
import { PALETTE_GROUPS } from './palette-commands';
import {
  GROUPS,
  GROUP_NOTES,
  IS_MAC,
  PALETTE_SHORTCUTS,
  SHORTCUTS,
  formatKeys,
  keysFor,
} from './shortcuts';
import type { AppShortcut, Keys } from './shortcuts';

/** One row of a shortcuts list: the read-only overlay (#1170) or the editing view (#1681). */
export type ShortcutRow = {
  id: string;
  label: string;
  /** The person's current bindings, as the Lumino keystrokes `keysFor` gives. */
  keys: Keys;
};

export type ShortcutSection = {
  /** The heading: the data's own group, with the app's `Window` named for what it holds. */
  title: string;
  note?: string | undefined;
  rows: ShortcutRow[];
};

/** The app's group names that read better as a heading. */
const TITLES: Readonly<Record<string, string>> = { Window: 'Window and tabs' };

/**
 * The system's own menu keys (Quit, Hide, the Edit menu): they are fixed
 * rows the app sends only so the conflict check knows them, and every Mac
 * app has them, so the overlay leaves them out.
 */
const SYSTEM_KEYS = new Set([
  'key:quit',
  'key:hide',
  'key:hide-others',
  'key:minimize',
  'key:enter-full-screen',
  'key:copy',
  'key:paste',
  'key:cut',
  'key:undo',
  'key:redo',
  'key:select-all',
]);

const APP_PREFIX = 'app:';

/** What the editing view says above the palette's commands. */
const PALETTE_NOTE = `Any command in the command palette can take a key. It runs wherever the key is pressed, so it needs ${IS_MAC ? '⌘, ⌃ or ⌥' : 'Ctrl or Alt'} (or a key like F5).`;

/** The modifiers as Lumino names and orders them, with the sign and the other names people type. */
const MODIFIERS = [
  { name: 'ctrl', sign: '⌃', also: ['control'] },
  { name: 'alt', sign: '⌥', also: ['option', 'opt'] },
  { name: 'shift', sign: '⇧', also: [] },
  { name: 'cmd', sign: '⌘', also: ['command'] },
] as const;
const NAMES = MODIFIERS.flatMap(m => [m.name, ...m.also]).join('|');
const NAMED_MODIFIERS = new RegExp(`^(?:(?:${NAMES})\\+)+`);
/** A word of modifiers' names and nothing else, the last "+" typed or not yet. */
const ONLY_MODIFIERS = new RegExp(`^(?:${NAMES})(?:\\+(?:${NAMES}))*\\+?$`);

/** The modifiers `typed` names, once each, as Lumino names and orders them. */
function canonical(typed: string[]): string[] {
  return MODIFIERS.filter(m => [m.name, ...m.also].some(n => typed.includes(n))).map(m => m.name);
}

/**
 * The key's searchable text: as shown ("⌘ S", "Ctrl+S"), as Lumino names it
 * ("Accel S"), with Apple's signs as they are typed ("⌘S"), and by name
 * ("Cmd+S", "Shift+Up"), so any of them matches.
 */
export function keyText(keys: Keys): string {
  return keys
    .map(k => {
      const signs = k.map(stroke => formatKeys([stroke]).replaceAll(' ', ''));
      const names = k.map(stroke =>
        CommandRegistry.normalizeKeystroke(stroke).replace('Arrow', '').split(' ').join('+'),
      );
      return [formatKeys(k), ...k, ...signs, ...names].join(' ');
    })
    .join(' ');
}

/**
 * A lowercase query word with its modifiers in Lumino's order and by its
 * names: "⌥⌘/" and "⌘⌥/" are one key, as "cmd+shift+p" and "shift+cmd+p" are.
 */
function inKeyOrder(word: string): string {
  return word
    .replace(/[⌃⌥⇧⌘]{2,}/, signs =>
      MODIFIERS.map(m => m.sign)
        .filter(sign => signs.includes(sign))
        .join(''),
    )
    .replace(NAMED_MODIFIERS, typed =>
      canonical(typed.split('+'))
        .map(name => `${name}+`)
        .join(''),
    );
}

/**
 * Whether a row's text has the query word. Modifiers' names alone also find
 * a key that holds them all, with others between: "cmd+option" finds ⌥⇧⌘K,
 * and the list stays as it is when the next "+" is typed. The word as typed
 * still counts, for a label that says "command".
 */
function matcher(word: string): (text: string) => boolean {
  if (!ONLY_MODIFIERS.test(word)) {
    const ordered = inKeyOrder(word);
    return text => text.includes(ordered);
  }
  // Only "name+" parts may sit between, so two keystrokes are never joined.
  const held = new RegExp(
    canonical(word.split('+'))
      .map(name => `${name}\\+`)
      .join('(?:[a-z]+\\+)*'),
  );
  return text => text.includes(word) || held.test(text);
}

/**
 * Every shortcut that has a key now, grouped, for the overlay: the
 * notebook's own (all of them, with "None" for one whose key was removed),
 * then the palette's commands and the app's menu commands that have a key,
 * merged into a section by group name. The browser-only rows go when the
 * app draws the chrome (`native`), as in Settings. Built from the same
 * tables as the editing sheet, so there is one list of what exists.
 */
export function overlaySections(
  appRows: readonly AppShortcut[],
  native: boolean,
  appCommands: boolean,
): ShortcutSection[] {
  const sections = new Map<string, ShortcutSection>();
  const section = (group: string): ShortcutSection => {
    const title = TITLES[group] ?? group;
    let s = sections.get(title);
    if (!s) {
      s = { title, rows: [] };
      sections.set(title, s);
    }
    return s;
  };

  for (const group of GROUPS) {
    const s = section(group);
    const note = GROUP_NOTES[group];
    if (note) s.note = note;
    for (const row of SHORTCUTS) {
      if (row.group !== group || (row.browserOnly && native) || (row.appOwned && appCommands))
        continue;
      s.rows.push({ id: row.id, label: row.label, keys: keysFor(row.id) });
    }
  }
  for (const row of PALETTE_SHORTCUTS) {
    if (row.browserOnly && native) continue;
    const keys = keysFor(row.id);
    if (keys.length) section(row.group).rows.push({ id: row.id, label: row.label, keys });
  }
  // Keys the page already lists (Save, Command Palette…) aren't named twice.
  const listed = new Set(
    [...sections.values()].flatMap(s => s.rows.flatMap(r => r.keys.map(k => formatKeys(k)))),
  );
  for (const row of appRows) {
    const keys = keysFor(row.id);
    if (!keys.length || SYSTEM_KEYS.has(row.id.slice(APP_PREFIX.length))) continue;
    if (!row.rebindable && keys.every(k => listed.has(formatKeys(k)))) continue;
    section(row.group).rows.push({ id: row.id, label: row.label, keys });
  }
  return [...sections.values()].filter(s => s.rows.length > 0);
}

/**
 * Every shortcut that can be rebound, grouped, for the editing view: the
 * notebook's own, the palette's commands (#1169), then the app's menu
 * commands, each with or without a key. The apps draw their own sidebar
 * (#1166), and the Mac and iPad apps their own inspector, so the page's rows
 * for them go there: they would name keys that do something else. The iPhone
 * keeps the page's inspector (#1183).
 */
export function editableSections(
  appRows: readonly AppShortcut[],
  native: boolean,
  appCommands: boolean,
): ShortcutSection[] {
  const row = (s: { id: string; label: string }): ShortcutRow => ({
    id: s.id,
    label: s.label,
    keys: keysFor(s.id),
  });
  const app = appRows.filter(a => a.rebindable);
  return [
    ...GROUPS.map(group => ({
      title: group,
      note: GROUP_NOTES[group],
      rows: SHORTCUTS.filter(
        s => s.group === group && !(s.browserOnly && native) && !(s.appOwned && appCommands),
      ).map(row),
    })),
    ...PALETTE_GROUPS.map((group, i) => ({
      title: `${group} commands`,
      note: i === 0 ? PALETTE_NOTE : undefined,
      // The apps list their own Settings… and Find tab (#1169).
      rows: PALETTE_SHORTCUTS.filter(s => s.group === group && !(s.browserOnly && native)).map(row),
    })),
    // The app's menus take these keys (#1169).
    ...[...new Set(app.map(a => a.group))].map(group => ({
      title: `${group} commands (app)`,
      rows: app.filter(a => a.group === group).map(row),
    })),
  ];
}

/**
 * The rows of `sections` that match `query`: every word is in the label,
 * group or keys. A row in `keep` stays whether or not it matches.
 */
export function filterSections(
  sections: ShortcutSection[],
  query: string,
  keep?: ReadonlySet<string>,
): ShortcutSection[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).map(matcher);
  if (!words.length) return sections;
  return sections
    .map(s => ({
      ...s,
      rows: s.rows.filter(r => {
        if (keep?.has(r.id)) return true;
        const text = `${r.label} ${s.title} ${keyText(r.keys)}`.toLowerCase();
        return words.every(matches => matches(text));
      }),
    }))
    .filter(s => s.rows.length > 0);
}
