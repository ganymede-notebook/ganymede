/**
 * The bar of keys above the on-screen keyboard while a cell (#209) or a text
 * file (ganymede#1624) is edited. The keys, what they do and what they type
 * in are in `lib/keyboard-bar.ts`. `KeyRow` is the bar over any of those;
 * `KeyboardBar` is a notebook's.
 *
 * The modifiers (#1378) are latched here: a tap toggles one, and the next
 * key, from the bar or the on-screen keyboard, goes with them and releases
 * them. They also release when the bar hides, and for a notebook when the
 * active cell changes or it leaves edit mode, so a ⌘ tapped and forgotten
 * doesn't turn the next key, in another cell or session, into a chord. A key
 * typed that the bar can't send (text the keyboard composes) types and
 * releases too.
 *
 * The last key, pinned past the scrolling ones, puts the keyboard away. In
 * the iPhone app it is the way back to the app's bars, which hide while a
 * cell is edited with the keyboard; the app is told when something is edited
 * (`onEditingChange`), and says whether the keyboard is up
 * (`lib/on-screen-keyboard.ts`).
 *
 * In a notebook the row keeps the caret above itself: as it moves, when the
 * visible area changes, and when the notebook's scroller is resized, which
 * can come after. A file's host makes room instead (`onTop`).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CommandRegistry } from '@lumino/commands';
import type { Notebook } from '@jupyterlab/notebook';
import {
  BAR_HEIGHT,
  type BarEditor,
  type Mod,
  interceptTyped,
  heightWithoutKeyboard,
  keepCaretAbove,
  keyboardUp,
  notebookEditor,
  pressBarKey,
  sendChord,
  takesText,
  zoomed,
} from '../lib/keyboard-bar';
import { appKeyboardUp, subscribeAppKeyboard } from '../lib/on-screen-keyboard';
import { KeyboardHideIcon } from './Icons';
import { TOUCH_QUERY } from '../lib/useNarrow';

/** About three lines of code, left below the caret when the room changes. */
const REVEAL_MARGIN = 72;

/** Where the visible area ends, when the bar shows. */
function barBottom(editor: BarEditor): number | undefined {
  const viewport = window.visualViewport;
  if (!viewport || !window.matchMedia?.(TOUCH_QUERY).matches) return undefined;
  const typing = takesText(document.activeElement);
  const full = heightWithoutKeyboard(window.innerWidth, window.innerHeight, typing);
  // The app's word replaces the height test, which its hidden bars would
  // upset. A pinch zoom hides the row either way.
  const told = appKeyboardUp();
  const up = told === undefined ? keyboardUp(viewport, full) : told && !zoomed(viewport);
  if (!up || !editor.target()) return undefined;
  return viewport.offsetTop + viewport.height;
}

export function KeyboardBar({
  notebook,
  commands,
  onEditingChange,
}: {
  notebook: Notebook;
  commands: CommandRegistry;
  onEditingChange?: (editing: boolean) => void;
}) {
  const editor = useMemo(() => notebookEditor(notebook, commands), [notebook, commands]);
  return <KeyRow editor={editor} onEditingChange={onEditingChange} />;
}

export function KeyRow({
  editor,
  onEditingChange,
  onTop,
}: {
  /** The same object for as long as it is the same editor. */
  editor: BarEditor;
  /**
   * Told when the row can show, or no longer: the editor has the focus, can
   * be typed in and the page isn't pinch zoomed.
   */
  onEditingChange?: (editing: boolean) => void;
  /** Told where the row's top is, in client coordinates; undefined when it goes. */
  onTop?: (top: number | undefined) => void;
}) {
  const [bottom, setBottom] = useState<number>();
  const [mods, setMods] = useState<ReadonlySet<Mod>>(new Set());
  const onEditing = useRef(onEditingChange);
  onEditing.current = onEditingChange;
  const top = useRef(onTop);
  top.current = onTop;

  useEffect(() => {
    top.current?.(bottom === undefined ? undefined : bottom - BAR_HEIGHT);
  }, [bottom]);
  useEffect(() => () => top.current?.(undefined), []);

  // The bar hides: nothing stays latched for the next time.
  useEffect(() => {
    if (bottom === undefined) setMods(latched => (latched.size ? new Set() : latched));
  }, [bottom]);

  // Another cell, or no longer editing: nothing stays latched for it.
  useEffect(
    () => editor.onRelease(() => setMods(latched => (latched.size ? new Set() : latched))),
    [editor],
  );

  // Characters typed on the on-screen keyboard go with the latched
  // modifiers. On the window in the capture phase, which runs before the
  // notebook's own capture listener on the document, so Lumino sees the
  // chord we send and not the bare character.
  useEffect(() => {
    if (mods.size === 0) return;
    const intercept = (event: Event) => {
      const found = interceptTyped(event as KeyboardEvent & InputEvent, mods);
      if (found.action === 'ignore') return;
      // Only a key that was sent replaces the original: otherwise it types.
      if (found.action === 'chord' && sendChord(editor, found.key, mods)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      setMods(new Set());
    };
    window.addEventListener('keydown', intercept, true);
    window.addEventListener('beforeinput', intercept, true);
    return () => {
      window.removeEventListener('keydown', intercept, true);
      window.removeEventListener('beforeinput', intercept, true);
    };
  }, [editor, mods]);

  useEffect(() => {
    // Focus moves before the keyboard comes up, and the keyboard goes
    // after: both ends wait a frame for the other.
    let frame = 0;
    let editing = false;
    const report = (next: boolean) => {
      if (next === editing) return;
      editing = next;
      onEditing.current?.(next);
    };
    const viewport = window.visualViewport;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // Not while zoomed: the app would hide its bars with no row to show.
        report(!!editor.target() && !(viewport && zoomed(viewport)));
        setBottom(barBottom(editor));
      });
    };
    const unsubscribe = subscribeAppKeyboard(update);
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', update);
    const stop = editor.onUpdate(update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', update);
      stop();
      unsubscribe();
      report(false);
    };
  }, [editor]);

  // The browser keeps the caret above the keyboard, where the bar is.
  useEffect(() => {
    if (bottom === undefined || !editor.scroller) return;
    const reveal = (options?: Parameters<typeof keepCaretAbove>[2]) => {
      const target = editor.target();
      if (target) keepCaretAbove(bottom - BAR_HEIGHT, target, options);
    };
    const onSelection = () => reveal();
    reveal({ margin: REVEAL_MARGIN });
    document.addEventListener('selectionchange', onSelection);
    // The notebook's scroller can get its new height after the visual
    // viewport has: until it has, it can't scroll far enough.
    const scroller = editor.scroller();
    let observer: ResizeObserver | undefined;
    if (scroller && typeof ResizeObserver !== 'undefined') {
      let { clientHeight } = scroller;
      observer = new ResizeObserver(() => {
        // Not the first call `observe` makes, with nothing resized.
        if (scroller.clientHeight === clientHeight) return;
        ({ clientHeight } = scroller);
        reveal({ margin: REVEAL_MARGIN, bringDown: true });
      });
      observer.observe(scroller);
    }
    return () => {
      document.removeEventListener('selectionchange', onSelection);
      observer?.disconnect();
    };
  }, [editor, bottom]);

  if (bottom === undefined) return null;
  return (
    <div className="keyboard-bar" role="toolbar" aria-label="Keys" style={{ top: bottom }}>
      <div className="keyboard-bar-keys">
        {editor.keys.map(key => (
          <button
            key={key.label}
            type="button"
            tabIndex={-1}
            className={`keyboard-bar-key ${key.kind}${'primary' in key ? ' primary' : ''}`}
            title={'title' in key ? key.title : undefined}
            aria-label={'title' in key ? key.title : key.text}
            aria-pressed={key.kind === 'modifier' ? mods.has(key.mod) : undefined}
            // Keep the focus, and with it the keyboard, in the editor.
            onPointerDown={e => e.preventDefault()}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              if (key.kind === 'modifier') {
                const next = new Set(mods);
                if (!next.delete(key.mod)) next.add(key.mod);
                setMods(next);
                return;
              }
              pressBarKey(editor, key, mods);
              if (mods.size) setMods(new Set());
            }}
          >
            {key.label}
          </button>
        ))}
      </div>
      <button
        type="button"
        tabIndex={-1}
        className="keyboard-bar-key keyboard-bar-hide"
        title="Hide keyboard"
        aria-label="Hide keyboard"
        onPointerDown={e => e.preventDefault()}
        onMouseDown={e => e.preventDefault()}
        onClick={() => {
          editor.hide();
          if (mods.size) setMods(new Set());
        }}
      >
        <KeyboardHideIcon />
      </button>
    </div>
  );
}
