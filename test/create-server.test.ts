import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CatalogBook,
  CatalogReviewsResult,
  CatalogSearchResult,
  GoodreadsCatalog,
} from '../src/domain/catalog.js';
import { COMMUNITY_REVIEWS_NOTICE } from '../src/domain/catalog-reviews.js';
import { NotSignedInError } from '../src/goodreads/errors.js';
import type { GoodreadsAccount } from '../src/goodreads/goodreads-account.js';
import { createServer } from '../src/mcp/create-server.js';
import { buildBook, buildLibrary } from './support/book.js';

const PRIVATE_NOTES = 'Invented secret about the lantern.';

const library = buildLibrary({
  books: [
    buildBook({
      reviewId: '101',
      bookId: '456',
      title: 'The Paper Lighthouse',
      myRating: 5,
      review: 'Glows.',
      privateNotes: PRIVATE_NOTES,
      readDates: ['2024-02', '2026-12-22'],
      addedDate: '2026-03',
    }),
    buildBook({ reviewId: '102', bookId: null, shelves: ['to-read'], addedDate: '2026-02' }),
    buildBook({ reviewId: '103', addedDate: '2026-01' }),
  ],
  shelves: [{ name: 'read', bookCount: 2 }],
});

const catalogSearchResults: CatalogSearchResult[] = [
  {
    bookId: '456',
    title: 'The Paper Lighthouse',
    author: 'Clara Verne',
    averageRating: 4.35,
    ratingsCount: 1240,
    pages: 312,
    descriptionSnippet: 'A coastal keeper rebuilds a beacon from folded charts.',
    url: 'https://www.goodreads.com/book/show/456',
  },
];

const catalogBook: CatalogBook = {
  bookId: '456',
  title: 'The Paper Lighthouse',
  authors: ['Clara Verne'],
  description: 'A coastal keeper rebuilds a beacon from folded charts.',
  averageRating: 4.35,
  ratingsCount: 1240,
  reviewsCount: 180,
  pages: 312,
  publishedYear: 2024,
  firstPublishedYear: 2023,
  publisher: 'Harbor Press',
  language: 'English',
  format: 'Hardcover',
  isbn13: '9780000000456',
  genres: ['Fiction', 'Mystery'],
  series: ['Coastal Tales #1'],
  awards: ['Harbor Prize (2024)'],
  url: 'https://www.goodreads.com/book/show/456',
};

const catalogReviewsResult: CatalogReviewsResult = {
  bookId: '456',
  title: 'The Paper Lighthouse',
  url: 'https://www.goodreads.com/book/show/456',
  totalReviewsCount: 180,
  sampledReviewsCount: 25,
  hiddenSpoilerReviewsCount: 3,
  matchingReviewsCount: 12,
  offset: 0,
  nextOffset: 10,
  notice: COMMUNITY_REVIEWS_NOTICE,
  reviews: [
    {
      rating: 4.5,
      text: 'Atmospheric and heartfelt.',
      isTruncated: false,
      hasSpoilers: false,
      likeCount: 19,
      commentCount: 2,
      createdAt: '2026-01-12T00:00:00.000Z',
      isGoodreadsAuthor: false,
    },
  ],
};

const openClients: Client[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
});

const connect = async (
  overrides: Partial<GoodreadsAccount> = {},
  catalogOverrides: Partial<GoodreadsCatalog> = {},
) => {
  const account = {
    login: vi.fn<GoodreadsAccount['login']>(overrides.login ?? (async () => 'signed_in' as const)),
    logout: vi.fn<GoodreadsAccount['logout']>(overrides.logout ?? (async () => undefined)),
    getLibrary: vi.fn<GoodreadsAccount['getLibrary']>(
      overrides.getLibrary ?? (async () => ({ status: 'ready', library }) as const),
    ),
    addToWantToRead: vi.fn<GoodreadsAccount['addToWantToRead']>(
      overrides.addToWantToRead ??
        (async (bookId) => ({ status: 'added', bookId, shelf: 'to-read' }) as const),
    ),
    updateReadingStatus: vi.fn<GoodreadsAccount['updateReadingStatus']>(
      overrides.updateReadingStatus ??
        (async (bookId, shelf) => ({
          status: 'updated',
          bookId,
          previousShelf: 'to-read',
          shelf,
          title: 'The Paper Lighthouse',
          startedDates: [],
          readDates: [],
        })),
    ),
    publishReview: vi.fn<GoodreadsAccount['publishReview']>(
      overrides.publishReview ??
        (async ({ bookId, hasSpoilers }) => ({
          status: 'published',
          bookId,
          title: 'The Paper Lighthouse',
          hasSpoilers,
          rating: 4,
          readDates: [],
        })),
    ),
    removeFromLibrary: vi.fn<GoodreadsAccount['removeFromLibrary']>(
      overrides.removeFromLibrary ??
        (async (bookId) => ({
          status: 'removed',
          bookId,
          title: 'The Paper Lighthouse',
          previousShelves: ['to-read'],
        })),
    ),
  };
  const catalog = {
    searchBooks: vi.fn<GoodreadsCatalog['searchBooks']>(
      catalogOverrides.searchBooks ?? (async () => catalogSearchResults),
    ),
    getBook: vi.fn<GoodreadsCatalog['getBook']>(
      catalogOverrides.getBook ?? (async () => catalogBook),
    ),
    getBookReviews: vi.fn<GoodreadsCatalog['getBookReviews']>(
      catalogOverrides.getBookReviews ?? (async () => catalogReviewsResult),
    ),
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer(account, '0.0.0-test', catalog).connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  openClients.push(client);

  const call = (name: string, parameters: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: parameters });
  return { account, catalog, client, call };
};

const listedReviewIds = (data: unknown) =>
  (data as { books: { reviewId: string }[] }).books.map(({ reviewId }) => reviewId);

describe('MCP server', () => {
  it('lists the tools and marks the reading ones as read-only', async () => {
    const { client } = await connect();

    const { tools } = await client.listTools();

    expect(
      Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])),
    ).toEqual({
      goodreads_login: false,
      goodreads_logout: false,
      goodreads_list_shelves: true,
      goodreads_list_books: true,
      goodreads_get_book: true,
      goodreads_reading_stats: true,
      goodreads_search_catalog: true,
      goodreads_get_catalog_book: true,
      goodreads_get_catalog_reviews: true,
      goodreads_add_to_want_to_read: false,
      goodreads_update_reading_status: false,
      goodreads_publish_review: false,
      goodreads_remove_from_library: false,
    });

    const addTool = tools.find((tool) => tool.name === 'goodreads_add_to_want_to_read');
    expect(addTool?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it('signs in and out through the account', async () => {
    const { account, call } = await connect();

    expect((await call('goodreads_login')).structuredContent).toMatchObject({
      status: 'signed_in',
    });
    expect(account.login).toHaveBeenCalledWith({ method: 'auto' });
    expect((await call('goodreads_logout')).structuredContent).toEqual({ status: 'signed_out' });
    expect(account.logout).toHaveBeenCalledOnce();
  });

  it.each(['credentials', 'browser'] as const)(
    'forwards goodreads_login method %s to the account',
    async (method) => {
      const { account, call } = await connect();

      const result = await call('goodreads_login', { method });

      expect(result.structuredContent).toMatchObject({ status: 'signed_in' });
      expect(account.login).toHaveBeenCalledWith({ method });
    },
  );

  it('rejects an invalid goodreads_login method', async () => {
    const { account, call } = await connect();

    const result = await call('goodreads_login', { method: 'invalid' });

    expect(result.isError).toBe(true);
    expect(account.login).not.toHaveBeenCalled();
  });

  it('lists shelves with the source of the data', async () => {
    const { call } = await connect();

    expect((await call('goodreads_list_shelves')).structuredContent).toEqual({
      totalBooks: 3,
      shelves: [{ name: 'read', bookCount: 2 }],
      fetchedAt: library.fetchedAt,
      isComplete: true,
    });
  });

  it.each([
    [0, ['101', '102'], 2],
    [2, ['103'], null],
    [10, [], null],
  ])('paginates books from offset %i', async (offset, expectedReviewIds, nextOffset) => {
    const { call } = await connect();

    const { structuredContent } = await call('goodreads_list_books', { limit: 2, offset });

    expect(structuredContent).toMatchObject({ total: 3, offset, nextOffset });
    expect(listedReviewIds(structuredContent)).toEqual(expectedReviewIds);
  });

  it('filters and summarizes books without their notes or review text', async () => {
    const { account, call } = await connect();

    const result = await call('goodreads_list_books', { year_read: 2026, refresh: true });

    expect(listedReviewIds(result.structuredContent)).toEqual(['101']);
    expect(result.structuredContent).toMatchObject({
      books: [
        {
          bookId: '456',
          lastReadDate: '2026-12-22',
          hasReview: true,
          url: 'https://www.goodreads.com/book/show/456',
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(PRIVATE_NOTES);
    expect(JSON.stringify(result)).not.toContain('Glows.');
    expect(account.getLibrary).toHaveBeenCalledWith({ shouldRefresh: true });
  });

  it('returns a full book and only says that private notes exist', async () => {
    const { call } = await connect();

    const result = await call('goodreads_get_book', { review_id: '101' });

    expect(result.structuredContent).toMatchObject({ review: 'Glows.', hasPrivateNotes: true });
    expect(result.structuredContent).not.toHaveProperty('privateNotes');
    expect(JSON.stringify(result)).not.toContain(PRIVATE_NOTES);
  });

  it('includes private notes only when asked', async () => {
    const { call } = await connect();

    const result = await call('goodreads_get_book', {
      review_id: '101',
      include_private_notes: true,
    });

    expect(result.structuredContent).toMatchObject({ privateNotes: PRIVATE_NOTES });
  });

  it('reports an unknown review_id as an error', async () => {
    const { call } = await connect();

    const result = await call('goodreads_get_book', { review_id: '999' });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('No book with review_id 999') },
    ]);
  });

  it('computes reading statistics', async () => {
    const { call } = await connect();

    const result = await call('goodreads_reading_stats', { year: 2026 });

    expect(result.structuredContent).toMatchObject({ year: 2026, booksRead: 1, isComplete: true });
  });

  it('reports that the library is still loading', async () => {
    const { call } = await connect({
      getLibrary: async () => ({ status: 'loading', loadedBooks: 42 }),
    });

    const result = await call('goodreads_list_shelves');

    expect(result.structuredContent).toMatchObject({ status: 'loading', loadedBooks: 42 });
  });

  it.each([
    ['goodreads_list_books', { limit: 101 }],
    ['goodreads_list_books', { offset: -1 }],
    ['goodreads_list_books', { sort: 'color' }],
    ['goodreads_list_books', { unknown_filter: true }],
    ['goodreads_get_book', { review_id: 'abc' }],
    ['goodreads_get_book', {}],
    ['goodreads_reading_stats', { year: 26 }],
  ])('rejects invalid arguments of %s: %o', async (name, parameters) => {
    const { account, call } = await connect();

    const result = await call(name, parameters);

    expect(result.isError).toBe(true);
    expect(account.getLibrary).not.toHaveBeenCalled();
  });

  it('searches the public catalog with default limit and without reading the private library', async () => {
    const { account, catalog, call } = await connect();

    const result = await call('goodreads_search_catalog', { query: '  Paper Lighthouse  ' });

    expect(catalog.searchBooks).toHaveBeenCalledWith('Paper Lighthouse', { limit: 5 });
    expect(account.getLibrary).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({
      query: 'Paper Lighthouse',
      total: catalogSearchResults.length,
      results: catalogSearchResults,
    });
  });

  it('forwards an explicit limit when searching the public catalog', async () => {
    const { account, catalog, call } = await connect();

    const result = await call('goodreads_search_catalog', { query: 'Dune', limit: 12 });

    expect(catalog.searchBooks).toHaveBeenCalledWith('Dune', { limit: 12 });
    expect(account.getLibrary).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({
      query: 'Dune',
      total: catalogSearchResults.length,
      results: catalogSearchResults,
    });
  });

  it('returns public book details without reading the private library', async () => {
    const { account, catalog, call } = await connect();

    const result = await call('goodreads_get_catalog_book', { book_id: '456' });

    expect(catalog.getBook).toHaveBeenCalledWith('456');
    expect(account.getLibrary).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual(catalogBook);
  });

  it('returns public community reviews with defaults and forwards explicit query options', async () => {
    const { account, catalog, call } = await connect();

    const defaultResult = await call('goodreads_get_catalog_reviews', { book_id: '456' });
    expect(catalog.getBookReviews).toHaveBeenCalledWith('456', {
      includeSpoilers: false,
      minimumRating: undefined,
      maximumRating: undefined,
      sort: 'default',
      limit: 10,
      offset: 0,
    });
    expect(defaultResult.structuredContent).toEqual(catalogReviewsResult);

    await call('goodreads_get_catalog_reviews', {
      book_id: '456',
      include_spoilers: true,
      minimum_rating: 3.5,
      maximum_rating: 5,
      sort: 'likes',
      limit: 20,
      offset: 5,
    });
    expect(catalog.getBookReviews).toHaveBeenLastCalledWith('456', {
      includeSpoilers: true,
      minimumRating: 3.5,
      maximumRating: 5,
      sort: 'likes',
      limit: 20,
      offset: 5,
    });
    expect(account.getLibrary).not.toHaveBeenCalled();
  });

  it('returns an error when minimum_rating is greater than maximum_rating', async () => {
    const { catalog, call } = await connect();

    const result = await call('goodreads_get_catalog_reviews', {
      book_id: '456',
      minimum_rating: 4.5,
      maximum_rating: 3,
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'minimum_rating cannot be greater than maximum_rating.' },
    ]);
    expect(catalog.getBookReviews).not.toHaveBeenCalled();
  });

  it.each([
    ['goodreads_search_catalog', { query: '   ' }],
    ['goodreads_search_catalog', { query: 'Dune', limit: 21 }],
    ['goodreads_search_catalog', { query: 'Dune', limit: 0 }],
    ['goodreads_search_catalog', { query: 'Dune', extra: true }],
    ['goodreads_search_catalog', {}],
    ['goodreads_get_catalog_book', { book_id: 'abc' }],
    ['goodreads_get_catalog_book', { book_id: '' }],
    ['goodreads_get_catalog_book', { book_id: '456', extra: true }],
    ['goodreads_get_catalog_book', {}],
    ['goodreads_get_catalog_reviews', { book_id: 'abc' }],
    ['goodreads_get_catalog_reviews', { book_id: '456', minimum_rating: 4.3 }],
    ['goodreads_get_catalog_reviews', { book_id: '456', maximum_rating: 5.5 }],
    ['goodreads_get_catalog_reviews', { book_id: '456', sort: 'rating' }],
    ['goodreads_get_catalog_reviews', { book_id: '456', limit: 31 }],
    ['goodreads_get_catalog_reviews', { book_id: '456', limit: 0 }],
    ['goodreads_get_catalog_reviews', { book_id: '456', offset: -1 }],
    ['goodreads_get_catalog_reviews', { book_id: '456', extra: true }],
    ['goodreads_get_catalog_reviews', {}],
  ])('rejects invalid catalog arguments of %s: %o', async (name, parameters) => {
    const { account, catalog, call } = await connect();

    const result = await call(name, parameters);

    expect(result.isError).toBe(true);
    expect(catalog.searchBooks).not.toHaveBeenCalled();
    expect(catalog.getBook).not.toHaveBeenCalled();
    expect(catalog.getBookReviews).not.toHaveBeenCalled();
    expect(account.getLibrary).not.toHaveBeenCalled();
  });

  it('tells the client how to recover when the user is not signed in', async () => {
    const { call } = await connect({
      getLibrary: async () => {
        throw new NotSignedInError();
      },
    });

    const result = await call('goodreads_list_books');

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('goodreads_login') },
    ]);
  });

  it('adds a book to want to read via goodreads_add_to_want_to_read', async () => {
    const { account, call } = await connect();

    const result = await call('goodreads_add_to_want_to_read', { book_id: '456' });

    expect(account.addToWantToRead).toHaveBeenCalledWith('456');
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      status: 'added',
      bookId: '456',
      shelf: 'to-read',
      url: 'https://www.goodreads.com/book/show/456',
      message: 'Added to your to-read shelf.',
    });
  });

  it('reports already_on_shelf when the book is already in to-read', async () => {
    const { call } = await connect({
      addToWantToRead: async (bookId) => ({
        status: 'already_on_shelf',
        bookId,
        shelf: 'to-read',
        title: 'The Paper Lighthouse',
      }),
    });

    const result = await call('goodreads_add_to_want_to_read', { book_id: '456' });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      status: 'already_on_shelf',
      bookId: '456',
      shelf: 'to-read',
      title: 'The Paper Lighthouse',
      url: 'https://www.goodreads.com/book/show/456',
      message: 'This book is already on your to-read shelf.',
    });
  });

  it('returns an error when the book is already in another shelf of the library', async () => {
    const { call } = await connect({
      addToWantToRead: async (bookId) => ({
        status: 'already_in_library',
        bookId,
        shelves: ['read', 'favorites'],
        title: 'The Paper Lighthouse',
      }),
    });

    const result = await call('goodreads_add_to_want_to_read', { book_id: '456' });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: 'text',
        text: '"The Paper Lighthouse" is already in your library (read, favorites). Refused to move it to to-read.',
      },
    ]);
  });

  it('reports loading when goodreads_add_to_want_to_read is still loading the library', async () => {
    const { call } = await connect({
      addToWantToRead: async () => ({ status: 'loading', loadedBooks: 18 }),
    });

    const result = await call('goodreads_add_to_want_to_read', { book_id: '456' });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      status: 'loading',
      loadedBooks: 18,
      message:
        'The library is still loading to verify your shelves. Call goodreads_add_to_want_to_read again shortly.',
    });
  });

  it.each([{ book_id: 'abc' }, { book_id: '' }, { book_id: '456', extra: true }, {}])(
    'rejects invalid goodreads_add_to_want_to_read arguments: %o',
    async (parameters) => {
      const { account, call } = await connect();

      const result = await call('goodreads_add_to_want_to_read', parameters);

      expect(result.isError).toBe(true);
      expect(account.addToWantToRead).not.toHaveBeenCalled();
    },
  );

  it('marks the new write tools as destructive', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const annotationsOf = (name: string) => tools.find((tool) => tool.name === name)?.annotations;

    expect(annotationsOf('goodreads_update_reading_status')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(annotationsOf('goodreads_publish_review')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });

  it('updates the reading status and warns about a missing finish date', async () => {
    const { account, call } = await connect();

    const result = await call('goodreads_update_reading_status', {
      book_id: '456',
      status: 'read',
    });

    expect(account.updateReadingStatus).toHaveBeenCalledWith('456', 'read');
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: 'updated',
      previousShelf: 'to-read',
      readDates: [],
      message: expect.stringContaining('no finish date'),
    });
  });

  it('returns refusals of the write tools as errors', async () => {
    const { call } = await connect({
      updateReadingStatus: async (bookId) => ({
        status: 'refused',
        bookId,
        reason: 'already_read',
        message: 'Already read.',
      }),
      publishReview: async ({ bookId }) => ({
        status: 'refused',
        bookId,
        reason: 'existing_review',
        message: 'Already reviewed.',
      }),
    });

    expect(
      await call('goodreads_update_reading_status', { book_id: '456', status: 'read' }),
    ).toMatchObject({ isError: true, content: [{ text: 'Already read.' }] });
    expect(
      await call('goodreads_publish_review', {
        book_id: '456',
        review_text: 'Fine.',
        has_spoilers: false,
      }),
    ).toMatchObject({ isError: true, content: [{ text: 'Already reviewed.' }] });
  });

  it('forwards the review with its parsed finish date and trimmed text', async () => {
    const { account, call } = await connect();

    const result = await call('goodreads_publish_review', {
      book_id: '456',
      review_text: '  Glows.  ',
      has_spoilers: true,
      rating: 4,
      finished_on: '2024-02-29',
    });

    expect(result.structuredContent).toMatchObject({ status: 'published', bookId: '456' });
    expect(account.publishReview).toHaveBeenCalledWith({
      bookId: '456',
      reviewText: 'Glows.',
      hasSpoilers: true,
      rating: 4,
      finishedOn: { year: 2024, month: 2, day: 29 },
      replaceExisting: false,
    });
  });

  it('returns a partial publication as an error that keeps the structured result', async () => {
    const partial = {
      status: 'partial',
      bookId: '456',
      title: 'The Paper Lighthouse',
      review: 'saved',
      rating: 'unknown',
      message: 'Review saved.',
    } as const;
    const { call } = await connect({ publishReview: async () => partial });

    const result = await call('goodreads_publish_review', {
      book_id: '456',
      review_text: 'Glows.',
      has_spoilers: false,
      rating: 4,
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject(partial);
  });

  it.each([
    { finished_on: '2026-02-30' },
    { finished_on: '9999-01-01' },
    { finished_on: '2026-2-3' },
    { rating: 4.5 },
    { rating: 6 },
    { review_text: '   ' },
    { review_text: 'a'.repeat(20_001) },
    { has_spoilers: undefined },
    { extra: true },
  ])('rejects invalid goodreads_publish_review arguments: %o', async (parameters) => {
    const { account, call } = await connect();

    const result = await call('goodreads_publish_review', {
      book_id: '456',
      review_text: 'Glows.',
      has_spoilers: false,
      ...parameters,
    });

    expect(result.isError).toBe(true);
    expect(account.publishReview).not.toHaveBeenCalled();
  });

  it('rejects to-read as a goodreads_update_reading_status target', async () => {
    const { account, call } = await connect();

    const result = await call('goodreads_update_reading_status', {
      book_id: '456',
      status: 'to-read',
    });

    expect(result.isError).toBe(true);
    expect(account.updateReadingStatus).not.toHaveBeenCalled();
  });

  it('describes goodreads_remove_from_library as a destructive tool with a strict schema', async () => {
    const { client } = await connect();

    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === 'goodreads_remove_from_library');

    expect(tools).toHaveLength(13);
    expect(tool).toMatchObject({
      title: 'Remove book from library',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        properties: {
          book_id: { type: 'string' },
          confirm_data_loss: { type: 'boolean', default: false },
        },
        additionalProperties: false,
      },
    });
    expect(client.getInstructions()).toMatch(/Four tools.*goodreads_remove_from_library/);
  });

  it('removes a book without confirming data loss unless asked to', async () => {
    const { account, call } = await connect();

    const result = await call('goodreads_remove_from_library', { book_id: '456' });
    await call('goodreads_remove_from_library', { book_id: '456', confirm_data_loss: true });

    expect(account.removeFromLibrary.mock.calls).toEqual([
      ['456', { confirmDataLoss: false }],
      ['456', { confirmDataLoss: true }],
    ]);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      status: 'removed',
      bookId: '456',
      title: 'The Paper Lighthouse',
      previousShelves: ['to-read'],
      url: 'https://www.goodreads.com/book/show/456',
      message: 'Removed from your library.',
    });
  });

  it.each<[Awaited<ReturnType<GoodreadsAccount['removeFromLibrary']>>, string]>([
    [{ status: 'not_in_library', bookId: '456' }, 'not in your library'],
    [
      { status: 'unconfirmed', bookId: '456', title: 'The Paper Lighthouse', message: 'Check it.' },
      'Check it.',
    ],
    [{ status: 'loading', loadedBooks: 18 }, 'Call goodreads_remove_from_library again shortly'],
  ])('returns %o of goodreads_remove_from_library as data', async (outcome, message) => {
    const { call } = await connect({ removeFromLibrary: async () => outcome });

    const result = await call('goodreads_remove_from_library', { book_id: '456' });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      ...outcome,
      message: expect.stringContaining(message),
    });
  });

  it.each(['requires_data_loss_confirmation', 'incomplete_library'] as const)(
    'returns the %s refusal of goodreads_remove_from_library as an error',
    async (reason) => {
      const { call } = await connect({
        removeFromLibrary: async (bookId) => ({
          status: 'refused',
          bookId,
          reason,
          message: 'Would delete: review.',
        }),
      });

      expect(await call('goodreads_remove_from_library', { book_id: '456' })).toMatchObject({
        isError: true,
        content: [{ text: 'Would delete: review.' }],
      });
    },
  );

  it.each([
    {},
    { book_id: 'abc' },
    { book_id: 456 },
    { book_id: '456', confirm_data_loss: 'true' },
    { book_id: '456', extra: true },
  ])('rejects invalid goodreads_remove_from_library arguments: %o', async (parameters) => {
    const { account, call } = await connect();

    const result = await call('goodreads_remove_from_library', parameters);

    expect(result.isError).toBe(true);
    expect(account.removeFromLibrary).not.toHaveBeenCalled();
  });
});
