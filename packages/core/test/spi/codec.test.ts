import { describe, expect, test } from 'vitest';
import { decodeDocument, encodeDocument } from '../../src/spi/codec.js';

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
});
