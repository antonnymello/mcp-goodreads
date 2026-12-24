import { type Book, latestDate } from './book.js';

export const SORT_FIELDS = [
  'date_added',
  'date_read',
  'my_rating',
  'average_rating',
  'title',
  'author',
  'pages',
] as const;

export type SortField = (typeof SORT_FIELDS)[number];

export type BookFilters = {
  shelf?: string | undefined;
  text?: string | undefined;
  minimumRating?: number | undefined;
  yearRead?: number | undefined;
  hasReview?: boolean | undefined;
};

export type SortOrder = 'ascending' | 'descending';

const normalize = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

const matchesText = (book: Book, text: string): boolean => {
  const searchableText = normalize(`${book.title} ${book.author} ${book.isbn13 ?? ''}`);
  return normalize(text)
    .split(/\s+/)
    .every((word) => searchableText.includes(word));
};

export const wasReadInYear = (book: Book, year: number): boolean =>
  book.readDates.some((date) => date.startsWith(String(year)));

export const filterBooks = (books: Book[], filters: BookFilters): Book[] => {
  const { shelf, text, minimumRating, yearRead, hasReview } = filters;
  return books.filter(
    (book) =>
      (shelf === undefined || book.shelves.includes(shelf)) &&
      (text === undefined || matchesText(book, text)) &&
      (minimumRating === undefined || (book.myRating ?? 0) >= minimumRating) &&
      (yearRead === undefined || wasReadInYear(book, yearRead)) &&
      (hasReview === undefined || (book.review !== null) === hasReview),
  );
};

const sortValue = (book: Book, field: SortField): string | number | null => {
  const values: Record<SortField, string | number | null> = {
    date_added: book.addedDate,
    date_read: latestDate(book.readDates),
    my_rating: book.myRating,
    average_rating: book.averageRating,
    title: normalize(book.title),
    author: normalize(book.author),
    pages: book.pages,
  };
  return values[field];
};

export const sortBooks = (books: Book[], field: SortField, order: SortOrder): Book[] => {
  const direction = order === 'ascending' ? 1 : -1;
  return [...books].sort((left, right) => {
    const leftValue = sortValue(left, field);
    const rightValue = sortValue(right, field);
    if (leftValue === rightValue) return 0;
    if (leftValue === null) return 1;
    if (rightValue === null) return -1;
    return leftValue < rightValue ? -direction : direction;
  });
};
