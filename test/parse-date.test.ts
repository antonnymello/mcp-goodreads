import { describe, expect, it } from 'vitest';
import { parseGoodreadsDate } from '../src/goodreads/parse-date.js';

describe('parseGoodreadsDate', () => {
  it.each([
    ['Dec 22, 2026', '2026-12-22'],
    ['Mar 3, 2011', '2011-03-03'],
    ['Dec 2026', '2026-12'],
    ['2026', '2026'],
    ['  Jan 05, 2024  ', '2024-01-05'],
    ['850', '0850'],
  ])('keeps the precision of "%s"', (text, expected) => {
    expect(parseGoodreadsDate(text)).toBe(expected);
  });

  it.each(['unknown', 'not set', '', 'Xyz 2026', '[edit]'])('returns null for "%s"', (text) => {
    expect(parseGoodreadsDate(text)).toBeNull();
  });
});
