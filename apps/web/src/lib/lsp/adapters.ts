/**
 * What a language needs before a server reads its cells, by the notebook's
 * language name in lower case. A language with no entry is sent as it is.
 */
import type { LanguageAdapter } from './notebook-document';
import { python } from './python';

export const ADAPTERS: ReadonlyMap<string, LanguageAdapter> = new Map([['python', python]]);
