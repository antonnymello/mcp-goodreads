import type { Book, Library } from '../../src/domain/book.js';

export const buildBook = (overrides: Partial<Book> = {}): Book => ({
  reviewId: '1',
  bookId: '10',
  title: 'Untitled Invention',
  author: 'Nobody, Nia',
  isbn13: null,
  pages: 100,
  publishedYear: 2000,
  averageRating: 4,
  myRating: null,
  shelves: ['read'],
  review: null,
  privateNotes: null,
  readCount: 1,
  startedDates: [],
  readDates: [],
  addedDate: '2026-01-01',
  ...overrides,
});

export const buildLibrary = (overrides: Partial<Library> = {}): Library => ({
  books: [],
  shelves: [],
  isComplete: true,
  fetchedAt: '2026-12-23T00:00:00.000Z',
  ...overrides,
});
