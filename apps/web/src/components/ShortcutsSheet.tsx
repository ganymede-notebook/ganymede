import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CommandRegistry } from '@lumino/commands';
import { canRunAppCommands, nativeChrome } from '../lib/native';
import { editableSections, filterSections } from '../lib/shortcut-sections';
import type { ShortcutRow } from '../lib/shortcut-sections';
import {
  appShortcuts,
  customizations,
  formatKeys,
  isCustomized,
  isMenuKey,
  keysFor,
  problemWith,
  resetKeys,
  setKeys,
  subscribe,
} from '../lib/shortcuts';

type Props = {
  onClose(): void;
  /**
   * Drawn as a whole page, with no title or Done: the Apple apps show it
   * in their Settings' Shortcuts tab (#332).
   */
  embedded?: boolean;
};

/**
 * Every keyboard shortcut, grouped by where it applies. Each can be
 * rebound: + records a keystroke to add, × removes a binding, Reset puts
 * the defaults back. The field above the list filters it (#1681).
 */
export function ShortcutsSheet({ onClose, embedded = false }: Props) {
  const filter = useRef<HTMLInputElement>(null);
  const overrides = useSyncExternalStore(subscribe, customizations);
  const appRows = useSyncExternalStore(subscribe, appShortcuts);
  const [recording, setRecording] = useState<string>();
  const [problem, setProblem] = useState<{ id: string; text: string }>();

  const [query, setQuery] = useState('');
  // Rows touched since the query changed: they stay listed, or removing the
  // key a search was for would take the row away before it gets a new one.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const sections = useMemo(
    () => editableSections(appRows, nativeChrome(), canRunAppCommands()),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `overrides` is the keys' version: `keysFor` reads it
    [appRows, overrides],
  );
  const filtering = query.trim() !== '';
  const shown = filterSections(sections, query, touched);

  useEffect(() => {
    // Not in the apps' Settings: on an iPhone it would bring up the keyboard.
    if (!embedded) filter.current?.focus();
  }, [embedded]);

  const search = (text: string) => {
    setQuery(text);
    setTouched(new Set());
    setRecording(undefined);
    setProblem(undefined);
  };
  const touch = (id: string) => setTouched(ids => new Set(ids).add(id));

  useEffect(() => {
    // Capture phase, ahead of the notebook's bindings and the app's ⌘S.
    const onKey = (e: KeyboardEvent) => {
      if (!recording) {
        // An input method's own Esc puts its candidates away.
        if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
        if (!embedded) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (query) {
          // Settings has nothing to close: Esc clears the search.
          e.preventDefault();
          search('');
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecording(undefined);
        return;
      }
      if (CommandRegistry.isModifierKeyPressed(e)) return;
      const keystroke = CommandRegistry.keystrokeForKeydownEvent(e);
      // A key the keyboard layout doesn't know: keep listening.
      if (!keystroke) return;
      setRecording(undefined);
      const text = problemWith(recording, [keystroke]);
      if (text) {
        setProblem({ id: recording, text });
        return;
      }
      setProblem(undefined);
      const current = keysFor(recording);
      const known = current.some(
        k => k.length === 1 && CommandRegistry.normalizeKeystroke(k[0]!) === keystroke,
      );
      // The app's menu takes one key: its row has none when it records (#1169).
      if (!known) setKeys(recording, [...current, [keystroke]]);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording, onClose, embedded, query]);

  const record = (id: string) => {
    setProblem(undefined);
    touch(id);
    setRecording(id);
  };

  const row = (s: ShortcutRow) => {
    const { keys } = s;
    // A menu item has one key (#1169): remove it to choose another.
    const full = isMenuKey(s.id) && keys.length > 0;
    return (
      <div className="shortcut-row" key={s.id}>
        <div className="shortcut-main">
          <dt>{s.label}</dt>
          <dd>
            {keys.length === 0 && recording !== s.id && <span className="key-none">None</span>}
            {keys.map(k => (
              <span className="key-cap" key={k.join(',')}>
                <kbd>{formatKeys(k)}</kbd>
                <button
                  type="button"
                  className="key-remove"
                  aria-label={`Remove ${formatKeys(k)} from ${s.label}`}
                  onClick={() => {
                    touch(s.id);
                    setKeys(
                      s.id,
                      keys.filter(other => other !== k),
                    );
                  }}
                >
                  ×
                </button>
              </span>
            ))}
            {recording === s.id ? (
              <kbd className="key-recording">Type a shortcut…</kbd>
            ) : (
              !full && (
                <button
                  type="button"
                  className="key-add"
                  aria-label={`Add a shortcut to ${s.label}`}
                  onClick={() => record(s.id)}
                >
                  +
                </button>
              )
            )}
            {isCustomized(s.id) && (
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  touch(s.id);
                  resetKeys(s.id);
                }}
              >
                Reset
              </button>
            )}
          </dd>
        </div>
        {problem?.id === s.id && (
          <p className="shortcut-problem" role="alert">
            {problem.text}
          </p>
        )}
      </div>
    );
  };

  const list = (
    <>
      <input
        ref={filter}
        type="search"
        className="palette-field"
        aria-label="Search shortcuts"
        placeholder="Search by command or key"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={query}
        // A click, not focus: the field can keep the focus while a row records
        // (iOS doesn't move it to a tapped button). It is left there, since an
        // iPad sends the page hardware keys only while a text field has it.
        onClick={() => setRecording(undefined)}
        onChange={e => search(e.target.value)}
      />
      <div className="shortcuts-list">
        {shown.map(section => (
          <section key={section.title}>
            <h3>{section.title}</h3>
            {section.note && !filtering && <p className="shortcut-group-note">{section.note}</p>}
            <dl>{section.rows.map(row)}</dl>
          </section>
        ))}
        {!shown.length && (
          <p className="shortcut-group-note" role="status">
            No matching shortcuts
          </p>
        )}
      </div>
    </>
  );
  // Not while a search hides rows: it resets those too.
  const resetAll = !filtering && Object.keys(overrides).length > 0 && (
    <button type="button" className="push-button reset-all" onClick={() => resetKeys()}>
      Reset All
    </button>
  );

  if (embedded) {
    return (
      <div className="shortcuts-page" aria-label="Keyboard Shortcuts">
        {list}
        {resetAll && <div className="sheet-buttons">{resetAll}</div>}
      </div>
    );
  }

  return (
    <div className="sheet-backdrop" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="sheet shortcuts-sheet" role="dialog" aria-labelledby="shortcuts-title">
        <h2 id="shortcuts-title">Keyboard Shortcuts</h2>
        {list}
        <div className="sheet-buttons">
          {resetAll}
          <button type="button" className="push-button primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
