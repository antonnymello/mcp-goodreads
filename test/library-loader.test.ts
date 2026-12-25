import { describe, expect, it, vi } from 'vitest';
import { UnexpectedPageError } from '../src/goodreads/errors.js';
import {
  computePagePauseMs,
  type LibraryLoaderOptions,
  loadLibrary,
} from '../src/goodreads/library-loader.js';
import { libraryPageHtml } from './support/library-page-html.js';

const createFakeReader = (pages: string[]) => ({
  readPage: vi.fn(async (pageNumber: number) => {
    const page = pages[pageNumber - 1];
    if (page === undefined) throw new Error(`Unexpected request for page ${pageNumber}`);
    return page;
  }),
  close: vi.fn(async () => undefined),
});

const load = (
  reader: ReturnType<typeof createFakeReader>,
  overrides: Partial<LibraryLoaderOptions> = {},
) =>
  loadLibrary({
    openReader: async () => reader,
    booksPerPage: 2,
    maximumPages: 10,
    pauseBetweenPagesMs: 0,
    ...overrides,
  });

const reviewIdsOf = ({ books }: Awaited<ReturnType<typeof loadLibrary>>) =>
  books.map(({ reviewId }) => reviewId);

describe('loadLibrary', () => {
  it('reads pages until the total is reached, adding shelves seen only on books and reporting progress', async () => {
    const reader = createFakeReader([
      libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: 3, shelfName: 'to-read' }),
      libraryPageHtml({ reviewIds: ['3'], totalBooks: 3, shelfName: 'other' }),
    ]);
    const onProgress = vi.fn();

    const library = await load(reader, { onProgress });

    expect(reviewIdsOf(library)).toEqual(['1', '2', '3']);
    expect(library.shelves).toEqual([
      { name: 'to-read', bookCount: 1 },
      { name: 'read', bookCount: 3 },
    ]);
    expect(library.isComplete).toBe(true);
    expect(Number.isNaN(Date.parse(library.fetchedAt))).toBe(false);
    expect(onProgress.mock.calls).toEqual([[2], [3]]);
    expect(reader.readPage).toHaveBeenCalledTimes(2);
    expect(reader.close).toHaveBeenCalledOnce();
  });

  it('counts a book repeated across pages only once', async () => {
    const reader = createFakeReader([
      libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: 3 }),
      libraryPageHtml({ reviewIds: ['2', '3'], totalBooks: 3 }),
    ]);

    expect(reviewIdsOf(await load(reader))).toEqual(['1', '2', '3']);
  });

  it('stops and flags the library as incomplete when a page brings nothing new', async () => {
    const repeatedPage = libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: 6 });
    const reader = createFakeReader([repeatedPage, repeatedPage]);

    const library = await load(reader);

    expect(library.isComplete).toBe(false);
    expect(reader.readPage).toHaveBeenCalledTimes(2);
  });

  it('flags the library as incomplete when it hits the maximum number of pages', async () => {
    const reader = createFakeReader([libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: 6 })]);

    const library = await load(reader, { maximumPages: 1 });

    expect(library.isComplete).toBe(false);
    expect(reader.readPage).toHaveBeenCalledOnce();
  });

  it('stops at a short page but does not claim completeness when the total is unknown', async () => {
    const reader = createFakeReader([
      libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: null }),
      libraryPageHtml({ reviewIds: ['3'], totalBooks: null }),
    ]);

    const library = await load(reader);

    expect(library.isComplete).toBe(false);
    expect(library.books).toHaveLength(3);
  });

  it('accepts a library that Goodreads reports as empty', async () => {
    const reader = createFakeReader([libraryPageHtml({ reviewIds: [], totalBooks: 0 })]);

    expect(await load(reader)).toMatchObject({ books: [], isComplete: true });
  });

  it.each([null, 5])(
    'rejects a page without books when the total is %s and still closes the reader',
    async (totalBooks) => {
      const reader = createFakeReader([libraryPageHtml({ reviewIds: [], totalBooks })]);

      await expect(load(reader)).rejects.toThrow(UnexpectedPageError);
      expect(reader.close).toHaveBeenCalledOnce();
    },
  );

  it.each(['title', 'shelves', 'rating', 'date_read'])(
    'rejects a page whose books lost the %s column instead of returning wrong data',
    async (omittedField) => {
      const reader = createFakeReader([
        libraryPageHtml({ reviewIds: ['1'], totalBooks: 1, omittedField }),
      ]);

      await expect(load(reader)).rejects.toThrow(UnexpectedPageError);
    },
  );

  it('closes the reader when reading a page fails', async () => {
    const reader = createFakeReader([]);

    await expect(load(reader)).rejects.toThrow('Unexpected request for page 1');
    expect(reader.close).toHaveBeenCalledOnce();
  });

  it('applies deterministic injectable jitter between pages without waiting after the last page', async () => {
    const reader = createFakeReader([
      libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: 7 }),
      libraryPageHtml({ reviewIds: ['3', '4'], totalBooks: 7 }),
      libraryPageHtml({ reviewIds: ['5', '6'], totalBooks: 7 }),
      libraryPageHtml({ reviewIds: ['7'], totalBooks: 7 }),
    ]);
    const sleepCalls: number[] = [];
    const samples = [0, 0.5, 1];
    const sleep = vi.fn(async (milliseconds: number) => {
      sleepCalls.push(milliseconds);
    });
    const random = vi.fn(() => samples.shift() ?? 0.5);

    const library = await load(reader, {
      pauseBetweenPagesMs: 1_000,
      sleep,
      random,
    });

    expect(library.isComplete).toBe(true);
    expect(sleepCalls).toEqual([750, 1_000, 1_250]);
    expect(random).toHaveBeenCalledTimes(3);
  });

  it('supports zero jitter ratio and skips sleeping on single-page or zero-pause loads', async () => {
    const multiPageReader = createFakeReader([
      libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: 3 }),
      libraryPageHtml({ reviewIds: ['3'], totalBooks: 3 }),
    ]);
    const multiSleep = vi.fn(async () => undefined);

    await load(multiPageReader, {
      pauseBetweenPagesMs: 800,
      pauseJitterRatio: 0,
      sleep: multiSleep,
      random: () => 0,
    });
    expect(multiSleep).toHaveBeenCalledWith(800);

    const singlePageReader = createFakeReader([
      libraryPageHtml({ reviewIds: ['1'], totalBooks: 1 }),
    ]);
    const singleSleep = vi.fn(async () => undefined);
    await load(singlePageReader, {
      pauseBetweenPagesMs: 1_000,
      sleep: singleSleep,
      random: () => 0.5,
    });
    expect(singleSleep).not.toHaveBeenCalled();

    const zeroPauseReader = createFakeReader([
      libraryPageHtml({ reviewIds: ['1', '2'], totalBooks: 3 }),
      libraryPageHtml({ reviewIds: ['3'], totalBooks: 3 }),
    ]);
    const zeroSleep = vi.fn(async () => undefined);
    await load(zeroPauseReader, {
      pauseBetweenPagesMs: 0,
      sleep: zeroSleep,
      random: () => 0.5,
    });
    expect(zeroSleep).not.toHaveBeenCalled();
  });
});

describe('computePagePauseMs', () => {
  it('returns zero for non-positive pause and clamps ratio and random sample bounds', () => {
    expect(computePagePauseMs(0, 0.25, () => 0.5)).toBe(0);
    expect(computePagePauseMs(-500, 0.25, () => 0.5)).toBe(0);
    expect(computePagePauseMs(1_000, 0.25, () => -1)).toBe(750);
    expect(computePagePauseMs(1_000, 0.25, () => 2)).toBe(1_250);
    expect(computePagePauseMs(1_000, -0.5, () => 0)).toBe(1_000);
    expect(computePagePauseMs(1_000, 2, () => 1)).toBe(2_000);
  });
});
