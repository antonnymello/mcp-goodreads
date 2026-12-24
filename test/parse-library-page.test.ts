import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseLibraryPage } from '../src/goodreads/parse-library-page.js';

const fixture = readFileSync(new URL('./fixtures/library-page.html', import.meta.url), 'utf8');
const { books, shelves, totalBooks } = parseLibraryPage(fixture);

const bookWithReviewId = (expectedReviewId: string) =>
  books.find(({ reviewId }) => reviewId === expectedReviewId);

describe('parseLibraryPage', () => {
  it('reads every row and the total number of books from the page title', () => {
    expect(books.map(({ reviewId }) => reviewId)).toEqual(['101', '102', '103']);
    expect(totalBooks).toBe(76);
  });

  it('reads shelf names and counts, ignoring the multiple selection links', () => {
    expect(shelves).toEqual([
      { name: 'read', bookCount: 18 },
      { name: 'to-read', bookCount: 55 },
      { name: 'currently-reading', bookCount: 3 },
      { name: 'imaginary-maps', bookCount: 1002 },
    ]);
  });

  it('reads every field of a complete row', () => {
    expect(bookWithReviewId('101')).toEqual({
      reviewId: '101',
      bookId: '456',
      title: 'The Paper Lighthouse (Invented Tides, #1)',
      author: 'Quill, Ada',
      isbn13: '9780000000001',
      pages: 320,
      publishedYear: 2011,
      averageRating: 4.29,
      myRating: 5,
      shelves: ['read', 'imaginary-maps'],
      review: 'A lantern of a book.\n\nThe second half glows.\nWould sail again.',
      privateNotes: 'Borrowed from the imaginary shelf.',
      readCount: 2,
      startedDates: ['2024-01-05', '2026-11'],
      readDates: ['2024-02-01', '2026-12-22'],
      addedDate: '2026-12-22',
    });
  });

  it('reports absent values as null or empty', () => {
    expect(bookWithReviewId('102')).toMatchObject({
      isbn13: null,
      pages: null,
      publishedYear: null,
      myRating: null,
      review: null,
      privateNotes: null,
      startedDates: [],
      readDates: [],
      addedDate: '2026-12',
    });
  });

  it('reads a short review, a page count with thousands and year-only dates', () => {
    expect(bookWithReviewId('103')).toMatchObject({
      review: 'Short and ticking.',
      pages: 1024,
      publishedYear: 1987,
      startedDates: ['2026'],
      addedDate: '2026',
    });
  });

  it('returns nothing and an unknown total for an unrelated page', () => {
    expect(parseLibraryPage('<title>Something else</title>')).toEqual({
      books: [],
      shelves: [],
      totalBooks: null,
    });
  });
});
