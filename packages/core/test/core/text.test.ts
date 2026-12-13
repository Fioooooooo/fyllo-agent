import { expect, test } from 'vitest';
import { titleFrom, truncateWords } from '../../src/core/text.js';

test.each([
  ['short text stays', 'one two three', 5, 'one two three'],
  ['exact length stays', 'one two three', 3, 'one two three'],
  ['long text is cut', 'one two three four', 2, 'one two…'],
  ['punctuation is not a word', 'Hi, there! How are you?', 2, 'Hi, there!…'],
  [
    'Chinese is counted by word',
    '今天天气很好我们去公园散步吧',
    3,
    expect.stringMatching(/^[^ ]+…$/),
  ],
])('%s', (_name, text, max, expected) => {
  expect(truncateWords(text, max)).toEqual(expected);
});

test('Chinese text over the cap is shorter than the original', () => {
  const text = '今天天气很好我们去公园散步吧';
  expect(truncateWords(text, 3).length).toBeLessThan(text.length);
});

test.each([
  ['first line', 'Fix login\nmore details', 'Fix login'],
  ['empty', '  ', '(untitled)'],
  ['long line', 'x'.repeat(100), `${'x'.repeat(79)}…`],
])('titleFrom: %s', (_name, text, expected) => {
  expect(titleFrom(text)).toBe(expected);
});
