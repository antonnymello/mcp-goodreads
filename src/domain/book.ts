/** ISO date with the precision Goodreads provides: YYYY, YYYY-MM or YYYY-MM-DD. */
export type PartialDate = string;

export type Book = {
  reviewId: string;
  bookId: string | null;
  title: string;
  author: string;
  isbn13: string | null;
  pages: number | null;
  publishedYear: number | null;
  averageRating: number | null;
  myRating: number | null;
  shelves: string[];
  review: string | null;
  privateNotes: string | null;
  readCount: number | null;
  startedDates: PartialDate[];
  readDates: PartialDate[];
  addedDate: PartialDate | null;
};

export type Shelf = { name: string; bookCount: number | null };

export type Library = {
  books: Book[];
  shelves: Shelf[];
  isComplete: boolean;
  fetchedAt: string;
};

export const latestDate = (dates: PartialDate[]): PartialDate | null =>
  [...dates].sort().at(-1) ?? null;

export const normalizeBookId = (bookId: string): string => bookId.replace(/^0+(?=\d)/, '');

export const findBookById = (library: Library, normalizedBookId: string): Book | null =>
  library.books.find(
    ({ bookId }) => bookId !== null && normalizeBookId(bookId) === normalizedBookId,
  ) ?? null;

/** Only a complete library whose books are all identified proves that a book is absent. */
export const canProveAbsence = ({ isComplete, books }: Library): boolean =>
  isComplete && books.every(({ bookId }) => bookId !== null);
