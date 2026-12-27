import { describe, expect, it } from 'vitest';
import { parseJson } from './parse-json';

describe('parseJson', () => {
  it('gives the value, or undefined for missing or bad text', () => {
    expect(parseJson('{"a":[1]}')).toEqual({ a: [1] });
    expect(parseJson('null')).toBeNull();
    for (const bad of ['', '{', null, undefined]) expect(parseJson(bad)).toBeUndefined();
  });
});
