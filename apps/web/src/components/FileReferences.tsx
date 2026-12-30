import { useState } from 'react';
import type { FoundReferences } from '../lib/lsp/file-load';
import type { Position } from '../lib/lsp/notebook-document';
import { ReferencesPanel, type ReadLines } from './ReferencesPanel';

export interface ReferencesHost {
  read(path: string): Promise<string>;
  choose(path: string, at: Position): void;
  /** The person closed the list. */
  close(): void;
}

/** The list of references under the Apple apps' text editor, with what it has read and gone to. */
export function FileReferences({ found, host }: { found: FoundReferences; host: ReferencesHost }) {
  const [lines, setLines] = useState<ReadLines>(new Map());
  const [chosen, setChosen] = useState<string>();
  // Once, for a list that is new.
  const [takeFocus] = useState(() => {
    let fresh = true;
    return () => fresh && !(fresh = false);
  });
  return (
    <ReferencesPanel
      read={path => host.read(path)}
      found={found}
      lines={lines}
      onRead={(path, read) => setLines(l => (l.has(path) ? l : new Map(l).set(path, read)))}
      chosen={chosen}
      takeFocus={takeFocus}
      onChoose={(path, at, key) => {
        setChosen(key);
        host.choose(path, at);
      }}
      onClose={() => host.close()}
    />
  );
}
