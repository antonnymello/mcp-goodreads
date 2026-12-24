import type { Book } from './book.js';
import { wasReadInYear } from './search.js';

export type ReadingStatistics = {
  year: number | null;
  booksRead: number;
  pagesRead: number;
  booksWithoutPageCount: number;
  booksWithoutReadDate: number;
  averageRating: number | null;
  ratingDistribution: Record<string, number>;
  booksReadByYear: Record<string, number>;
  totalAuthors: number;
  topAuthors: { author: string; booksRead: number }[];
};

const TOP_AUTHORS_LIMIT = 10;

const countBy = <Item>(items: Item[], keyOf: (item: Item) => string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

const yearsRead = (book: Book): string[] => [
  ...new Set(book.readDates.map((date) => date.slice(0, 4))),
];

export const calculateStatistics = (books: Book[], year?: number): ReadingStatistics => {
  const allReadBooks = books.filter((book) => book.shelves.includes('read'));
  const readBooks =
    year === undefined ? allReadBooks : allReadBooks.filter((book) => wasReadInYear(book, year));
  const ratings = readBooks.flatMap(({ myRating }) => (myRating === null ? [] : [myRating]));
  const pageCounts = readBooks.flatMap(({ pages }) => (pages === null ? [] : [pages]));
  const authorCounts = countBy(readBooks, ({ author }) => author);

  return {
    year: year ?? null,
    booksRead: readBooks.length,
    pagesRead: sum(pageCounts),
    booksWithoutPageCount: readBooks.length - pageCounts.length,
    booksWithoutReadDate: allReadBooks.filter(({ readDates }) => readDates.length === 0).length,
    averageRating:
      ratings.length === 0 ? null : Math.round((sum(ratings) / ratings.length) * 100) / 100,
    ratingDistribution: Object.fromEntries(countBy(ratings, String)),
    booksReadByYear: Object.fromEntries(countBy(allReadBooks.flatMap(yearsRead), String)),
    totalAuthors: authorCounts.size,
    topAuthors: [...authorCounts]
      .map(([author, booksRead]) => ({ author, booksRead }))
      .sort((left, right) => right.booksRead - left.booksRead)
      .slice(0, TOP_AUTHORS_LIMIT),
  };
};
