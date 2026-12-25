import type { Book, Library, Shelf } from '../domain/book.js';
import { UnexpectedPageError } from './errors.js';
import { parseLibraryPage } from './parse-library-page.js';

const DEFAULT_PAUSE_JITTER_RATIO = 0.25;

export type LibraryPageReader = {
  readPage: (pageNumber: number) => Promise<string>;
  close: () => Promise<void>;
};

export type LibraryLoaderOptions = {
  openReader: () => Promise<LibraryPageReader>;
  booksPerPage: number;
  maximumPages: number;
  pauseBetweenPagesMs: number;
  pauseJitterRatio?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
  onProgress?: (loadedBooks: number) => void;
};

export const computePagePauseMs = (
  pauseBetweenPagesMs: number,
  pauseJitterRatio: number = DEFAULT_PAUSE_JITTER_RATIO,
  random: () => number = Math.random,
): number => {
  if (pauseBetweenPagesMs <= 0) return 0;
  const clampedRatio = Math.min(1, Math.max(0, pauseJitterRatio));
  const clampedSample = Math.min(1, Math.max(0, random()));
  const multiplier = 1 - clampedRatio + 2 * clampedRatio * clampedSample;
  return Math.round(pauseBetweenPagesMs * multiplier);
};

// Goodreads may paginate the shelf list, so shelves seen only on books are added to it.
const mergeShelves = (listedShelves: Shelf[], books: Book[]): Shelf[] => {
  const listedNames = new Set(listedShelves.map(({ name }) => name));
  const missingNames = new Set(
    books.flatMap(({ shelves }) => shelves).filter((name) => !listedNames.has(name)),
  );
  const missingShelves = [...missingNames].map((name) => ({
    name,
    bookCount: books.filter(({ shelves }) => shelves.includes(name)).length,
  }));
  return [...listedShelves, ...missingShelves];
};

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export const loadLibrary = async (options: LibraryLoaderOptions): Promise<Library> => {
  const {
    openReader,
    booksPerPage,
    maximumPages,
    pauseBetweenPagesMs,
    pauseJitterRatio = DEFAULT_PAUSE_JITTER_RATIO,
    sleep = defaultSleep,
    random = Math.random,
    onProgress,
  } = options;
  const reader = await openReader();
  const buildLibrary = (books: Map<string, Book>, shelves: Shelf[], isComplete: boolean) => ({
    books: [...books.values()],
    shelves: mergeShelves(shelves, [...books.values()]),
    isComplete,
    fetchedAt: new Date().toISOString(),
  });

  const loadFrom = async (
    pageNumber: number,
    previousBooks: Map<string, Book>,
    previousShelves: Shelf[],
  ): Promise<Library> => {
    const page = parseLibraryPage(await reader.readPage(pageNumber));
    const shelves = previousShelves.length === 0 ? page.shelves : previousShelves;
    const books = new Map([
      ...previousBooks,
      ...page.books.map((book) => [book.reviewId, book] as const),
    ]);
    onProgress?.(books.size);

    if (books.size === 0 && page.totalBooks !== 0) throw new UnexpectedPageError();

    const isComplete = page.totalBooks !== null && books.size >= page.totalBooks;
    const isLastPage =
      isComplete ||
      books.size === previousBooks.size ||
      (page.totalBooks === null && page.books.length < booksPerPage);
    if (isLastPage || pageNumber >= maximumPages) return buildLibrary(books, shelves, isComplete);

    const delayMs = computePagePauseMs(pauseBetweenPagesMs, pauseJitterRatio, random);
    if (delayMs > 0) await sleep(delayMs);
    return loadFrom(pageNumber + 1, books, shelves);
  };

  try {
    return await loadFrom(1, new Map(), []);
  } finally {
    await reader.close();
  }
};
