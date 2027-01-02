/**
 * The example notebooks' text by file name (#414), and the data files beside
 * them, in one chunk that `examples.ts` loads on first use.
 */
const FILES = import.meta.glob<string>('/examples/*.ipynb', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const NOTEBOOKS: Record<string, string> = Object.fromEntries(
  Object.entries(FILES).map(([path, text]) => [path.split('/').pop()!, text]),
);

/** The data files the notebooks read, by file name. */
const DATA = import.meta.glob<string>('/examples/*.csv', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const DATA_FILES: Record<string, string> = Object.fromEntries(
  Object.entries(DATA).map(([path, text]) => [path.split('/').pop()!, text]),
);
