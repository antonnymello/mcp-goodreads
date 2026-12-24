import { describe, expect, it } from 'vitest';
import { latestDate } from '../src/domain/book.js';
import { type BookFilters, filterBooks, type SortField, sortBooks } from '../src/domain/search.js';
import { buildBook } from './support/book.js';

const lighthouse = buildBook({
  reviewId: '1',
  title: 'The Paper Lighthouse',
  author: 'Quíll, Ada',
  isbn13: '9780000000001',
  myRating: 5,
  averageRating: 3.5,
  pages: 300,
  review: 'Glows.',
  readDates: ['2024-02-01', '2026-12-22'],
  addedDate: '2024-01-01',
});
const rivers = buildBook({
  reviewId: '2',
  title: 'Árvores e Rios',
  author: 'Marsh, Bruno',
  shelves: ['to-read'],
  averageRating: null,
  pages: null,
  addedDate: null,
});
const orchard = buildBook({
  reviewId: '3',
  title: 'Clockwork Orchard',
  author: 'Vale, Cora',
  myRating: 3,
  averageRating: 4.5,
  pages: 100,
  readDates: ['2025-05'],
  addedDate: '2025',
});
const books = [lighthouse, rivers, orchard];

const reviewIds = (matches: typeof books) => matches.map(({ reviewId }) => reviewId);

describe('filterBooks', () => {
  it.each<[string, BookFilters, string[]]>([
    ['no filter', {}, ['1', '2', '3']],
    ['shelf', { shelf: 'to-read' }, ['2']],
    ['title words in any order', { text: 'lighthouse paper' }, ['1']],
    ['author without accents', { text: 'QUILL' }, ['1']],
    ['title with accents', { text: 'arvores' }, ['2']],
    ['ISBN', { text: '9780000000001' }, ['1']],
    ['minimum rating, excluding unrated', { minimumRating: 3 }, ['1', '3']],
    ['any reading year', { yearRead: 2024 }, ['1']],
    ['with review', { hasReview: true }, ['1']],
    ['without review', { hasReview: false }, ['2', '3']],
    ['combined filters', { shelf: 'read', minimumRating: 4 }, ['1']],
    ['no match', { text: 'paper orchard' }, []],
  ])('filters by %s', (_description, filters, expected) => {
    expect(reviewIds(filterBooks(books, filters))).toEqual(expected);
  });
});

describe('sortBooks', () => {
  it.each<[SortField, string[], string[]]>([
    ['date_added', ['1', '3', '2'], ['3', '1', '2']],
    ['date_read', ['3', '1', '2'], ['1', '3', '2']],
    ['my_rating', ['3', '1', '2'], ['1', '3', '2']],
    ['average_rating', ['1', '3', '2'], ['3', '1', '2']],
    ['pages', ['3', '1', '2'], ['1', '3', '2']],
    ['title', ['2', '3', '1'], ['1', '3', '2']],
    ['author', ['2', '1', '3'], ['3', '1', '2']],
  ])('sorts by %s with missing values last', (field, ascending, descending) => {
    expect(reviewIds(sortBooks(books, field, 'ascending'))).toEqual(ascending);
    expect(reviewIds(sortBooks(books, field, 'descending'))).toEqual(descending);
  });

  it('does not change the given list', () => {
    sortBooks(books, 'title', 'ascending');

    expect(reviewIds(books)).toEqual(['1', '2', '3']);
  });
});

describe('latestDate', () => {
  it('picks the most recent date, or null when there is none', () => {
    expect(latestDate(['2026-12-22', '2024'])).toBe('2026-12-22');
    expect(latestDate([])).toBeNull();
  });
});
