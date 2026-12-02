import { describe, expect, test } from 'vitest';
import { decodeDocument, documentProblem, encodeDocument } from './codec.js';

describe('document codec', () => {
  test('round-trips JSON values and Dates', () => {
    const doc = {
      id: 't1',
      at: new Date('2026-12-01T09:00:00.123Z'),
      list: [1, 'two', null, true, { nested: new Date(0) }],
      data: { since: '2026-12-01T09:00:00.000Z' },
      skipped: undefined,
    };
    const back = decodeDocument<typeof doc>(encodeDocument(doc));
    expect(back.at).toBeInstanceOf(Date);
    expect(back.at.toISOString()).toBe('2026-12-01T09:00:00.123Z');
    expect((back.list[4] as { nested: Date }).nested).toEqual(new Date(0));
    // A string that looks like a date stays a string.
    expect(back.data.since).toBe('2026-12-01T09:00:00.000Z');
    expect('skipped' in back).toBe(false);
  });

  test.each([
    ['a Map', { m: new Map() }, '$.m is a Map, not a plain object'],
    ['a function', { f: () => 1 }, '$.f is a function, which is not JSON'],
    ['a bigint', { n: 1n }, '$.n is a bigint, which is not JSON'],
    ['NaN', { n: Number.NaN }, '$.n is not a finite number'],
    ['an invalid Date', { d: new Date('nope') }, '$.d is an invalid Date'],
    ['undefined in an array', { a: [1, undefined] }, '$.a[1] is undefined'],
    ['the reserved key', { x: { $date: 'x' } }, "$.x uses the reserved key '$date'"],
  ])('refuses %s', (_name, value, problem) => {
    expect(documentProblem(value)).toBe(problem);
    expect(() => encodeDocument(value)).toThrow(problem);
  });

  test('objects without a prototype are plain', () => {
    const o = Object.assign(Object.create(null), { a: 1 });
    expect(documentProblem(o)).toBeUndefined();
  });
});
