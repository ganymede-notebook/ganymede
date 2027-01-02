import '../test/notebook-env';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { duckdbDialect } from './sql-highlight';

// The apps color SQL inside code in the agent's replies with their own
// tokenizer (#1536), which repeats the dialect's words.
const swift = readFileSync(
  resolve(__dirname, '../../../apple/Sources/Ganymede/AgentSQLHighlight.swift'),
  'utf8',
);

const words = (text: string) => [...new Set(text.split(/\s+/).filter(Boolean))].sort();
const list = (name: string) => words(new RegExp(`${name} = """([^]*?)"""`).exec(swift)![1]!);

describe('the Swift SQL words', () => {
  it('are duckdbDialect’s keywords', () => {
    expect(list('keywordList')).toEqual(words(duckdbDialect.spec.keywords!));
  });

  it('are duckdbDialect’s types', () => {
    expect(list('typeList')).toEqual(words(duckdbDialect.spec.types!));
  });
});
