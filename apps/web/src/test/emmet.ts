/** Editors for the Emmet tests: a language, a text and a `|` for the cursor. */
import { EditorSelection, EditorState, type Extension } from '@codemirror/state';
import { indentUnit } from '@codemirror/language';
import { editorLanguages } from '../lib/editor-setup';

export async function support(name: string) {
  return (await editorLanguages.getLanguage(name))!.support!;
}

/** `|` is the cursor; two of them are a selection. */
export async function stateAt(language: string, marked: string, extra: Extension = []) {
  const anchor = marked.indexOf('|');
  const rest = marked.slice(0, anchor) + marked.slice(anchor + 1);
  const second = rest.indexOf('|');
  const doc = second < 0 ? rest : rest.slice(0, second) + rest.slice(second + 1);
  return EditorState.create({
    doc,
    selection: EditorSelection.single(anchor, second < 0 ? anchor : second),
    extensions: [await support(language), indentUnit.of('  '), extra],
  });
}

/** The state's text with `|` at the cursor. */
export function marked(state: EditorState): string {
  const { head } = state.selection.main;
  const doc = state.doc.toString();
  return `${doc.slice(0, head)}|${doc.slice(head)}`;
}
