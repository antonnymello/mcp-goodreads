import { describe, expect, it } from 'vitest';
import { calculateStatistics } from '../src/domain/statistics.js';
import { buildBook } from './support/book.js';

const books = [
  buildBook({ author: 'Quill, Ada', myRating: 5, pages: 300, readDates: ['2024-02', '2026-12'] }),
  buildBook({ author: 'Quill, Ada', myRating: 4, pages: null, readDates: ['2026-01', '2026-06'] }),
  buildBook({ author: 'Vale, Cora', myRating: 4, pages: 100 }),
  buildBook({ author: 'Marsh, Bruno', shelves: ['to-read'], myRating: 1, pages: 999 }),
];

describe('calculateStatistics', () => {
  it('summarizes every book on the read shelf', () => {
    expect(calculateStatistics(books)).toEqual({
      year: null,
      booksRead: 3,
      pagesRead: 400,
      booksWithoutPageCount: 1,
      booksWithoutReadDate: 1,
      averageRating: 4.33,
      ratingDistribution: { '4': 2, '5': 1 },
      booksReadByYear: { '2024': 1, '2026': 2 },
      totalAuthors: 2,
      topAuthors: [
        { author: 'Quill, Ada', booksRead: 2 },
        { author: 'Vale, Cora', booksRead: 1 },
      ],
    });
  });

  it('restricts the numbers to one year but keeps the overall history', () => {
    expect(calculateStatistics(books, 2024)).toMatchObject({
      year: 2024,
      booksRead: 1,
      pagesRead: 300,
      averageRating: 5,
      booksWithoutReadDate: 1,
      booksReadByYear: { '2024': 1, '2026': 2 },
      totalAuthors: 1,
    });
  });

  it('has no average rating without rated books', () => {
    expect(calculateStatistics([])).toMatchObject({ booksRead: 0, averageRating: null });
  });

  it('lists at most ten authors and reports the total author count', () => {
    const manyAuthors = Array.from({ length: 12 }, (_value, index) =>
      buildBook({ author: `Author ${index}` }),
    );

    const stats = calculateStatistics(manyAuthors);
    expect(stats.topAuthors).toHaveLength(10);
    expect(stats.totalAuthors).toBe(12);
  });

  it('keeps half-star ratings in the distribution and the average', () => {
    const books = [2.5, 4].map((myRating) => buildBook({ shelves: ['read'], myRating }));

    expect(calculateStatistics(books)).toMatchObject({
      averageRating: 3.25,
      ratingDistribution: { '2.5': 1, '4': 1 },
    });
  });
});
