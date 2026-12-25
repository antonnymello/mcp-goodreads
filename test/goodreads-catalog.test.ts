import { CookieJar } from 'tough-cookie';
import { describe, expect, it, vi } from 'vitest';
import {
  GoodreadsError,
  TemporarilyUnavailableError,
  UnexpectedPageError,
  UnreachableError,
} from '../src/goodreads/errors.js';
import { createGoodreadsCatalog } from '../src/goodreads/goodreads-catalog.js';
import { GOODREADS_URL } from '../src/goodreads/goodreads-http.js';
import type {
  HttpClient,
  HttpRequestInit,
  HttpResponseLike,
} from '../src/goodreads/http-client.js';

type MockResponseInput = {
  status?: number;
  url: string;
  body?: string;
  location?: string;
  retryAfter?: string;
};

const createResponse = ({
  status = 200,
  url,
  body = '',
  location,
  retryAfter,
}: MockResponseInput): HttpResponseLike => {
  const headers = new Headers();
  if (location !== undefined) headers.set('location', location);
  if (retryAfter !== undefined) headers.set('retry-after', retryAfter);
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers,
    text: async () => body,
  };
};

const buildBookHtml = (bookId: string, title: string): string => {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Book',
    name: title,
    numberOfPages: 300,
    author: [{ '@type': 'Person', name: 'Rowan Vale' }],
    aggregateRating: { ratingValue: 4.25, ratingCount: 1200, reviewCount: 85 },
  };
  return `<html><head><script type="application/ld+json">${JSON.stringify(jsonLd)}</script></head><body><!-- ${bookId} --></body></html>`;
};

const buildBookHtmlWithReviews = (bookId: string, title: string): string => {
  const nextData = {
    props: {
      pageProps: {
        apolloState: {
          ROOT_QUERY: {
            [`getBookByLegacyId({"legacyId":"${bookId}"})`]: { __ref: `Book:${bookId}` },
            getReviews: {
              totalCount: 50,
              edges: [{ node: { __ref: 'Review:1' } }, { node: { __ref: 'Review:2' } }],
            },
          },
          [`Book:${bookId}`]: {
            legacyId: bookId,
            title,
          },
          'Review:1': {
            rating: 5,
            text: 'Memorable worldbuilding.',
            spoilerStatus: false,
            likeCount: 15,
            commentCount: 2,
            createdAt: Date.UTC(2026, 0, 10),
          },
          'Review:2': {
            rating: 3,
            text: 'Big plot reveal!',
            spoilerStatus: true,
            likeCount: 4,
            commentCount: 0,
            createdAt: Date.UTC(2026, 1, 10),
          },
        },
      },
    },
  };

  return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
};

const sampleSearchPayload = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    bookId: String(800001 + index),
    title: `Harbor Tale ${index + 1}`,
    numPages: 200 + index * 10,
    avgRating: '4.10',
    ratingsCount: 100 + index,
    author: { name: `Author ${index + 1}` },
    description: { html: `<p>Summary ${index + 1}</p>` },
  }));

const fastRetry = { sleep: async () => undefined, random: () => 0 };

describe('createGoodreadsCatalog', () => {
  it('uses an empty anonymous CookieJar without touching any CookieStore', async () => {
    const receivedJars: CookieJar[] = [];
    const fetchMock = vi.fn(async (url: string) =>
      createResponse({ url, body: JSON.stringify(sampleSearchPayload(1)) }),
    );
    const catalog = createGoodreadsCatalog({
      createClient: (cookieJar): HttpClient => {
        receivedJars.push(cookieJar);
        return { fetch: fetchMock };
      },
    });

    await catalog.searchBooks('harbor');

    expect(receivedJars).toHaveLength(1);
    const [cookieJar] = receivedJars;
    expect(cookieJar).toBeInstanceOf(CookieJar);
    expect(await cookieJar?.getCookies(GOODREADS_URL)).toEqual([]);
  });

  describe('searchBooks', () => {
    it('requests the autocomplete endpoint with expected URL, headers, and limit', async () => {
      const fetchCalls: Array<{ url: string; init?: HttpRequestInit }> = [];
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({
          fetch: async (url, init) => {
            fetchCalls.push({ url, init });
            return createResponse({ url, body: JSON.stringify(sampleSearchPayload(7)) });
          },
        }),
      });

      const results = await catalog.searchBooks('  Clockwork Harbor  ', { limit: 3 });

      expect(results).toHaveLength(3);
      expect(results[0]?.bookId).toBe('800001');
      expect(results[2]?.bookId).toBe('800003');
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]?.url).toBe(
        `${GOODREADS_URL}/book/auto_complete?format=json&q=Clockwork%20Harbor`,
      );
      expect(fetchCalls[0]?.init).toMatchObject({
        method: 'GET',
        headers: {
          accept: 'application/json, text/javascript, */*; q=0.01',
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
          'x-requested-with': 'XMLHttpRequest',
          referer: `${GOODREADS_URL}/`,
        },
      });
      const autocompleteHeaderKeys = Object.keys(fetchCalls[0]?.init?.headers ?? {}).map((name) =>
        name.toLowerCase(),
      );
      expect(autocompleteHeaderKeys).not.toContain('sec-fetch-user');
      expect(autocompleteHeaderKeys).not.toContain('origin');
      expect(new URL(fetchCalls[0]?.init?.headers?.referer ?? '').origin).toBe(GOODREADS_URL);
    });

    it('reuses cached search results before TTL expires and refreshes after expiration', async () => {
      let currentTime = 1_000;
      const fetchMock = vi.fn(async (url: string) =>
        createResponse({ url, body: JSON.stringify(sampleSearchPayload(6)) }),
      );
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
        now: () => currentTime,
        cacheLifetimeMs: 60_000,
      });

      const firstBatch = await catalog.searchBooks('Clockwork', { limit: 2 });
      currentTime += 30_000;
      const secondBatch = await catalog.searchBooks('  clockwork  ');

      expect(firstBatch).toHaveLength(2);
      expect(secondBatch).toHaveLength(5);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      currentTime += 30_000;
      await catalog.searchBooks('clockwork', { limit: 4 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('throws GoodreadsError on 202 or 403 without suggesting login and does not cache failures', async () => {
      const responses = [
        createResponse({ status: 202, url: `${GOODREADS_URL}/book/auto_complete` }),
        createResponse({ status: 403, url: `${GOODREADS_URL}/book/auto_complete` }),
        createResponse({
          status: 200,
          url: `${GOODREADS_URL}/book/auto_complete`,
          body: JSON.stringify(sampleSearchPayload(1)),
        }),
      ];
      const fetchMock = vi.fn(async () => {
        const next = responses.shift();
        if (next === undefined) throw new Error('unexpected fetch');
        return next;
      });
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
      });

      await expect(catalog.searchBooks('harbor')).rejects.toThrow(
        /public catalog search \(HTTP 202\)/,
      );
      await expect(catalog.searchBooks('harbor')).rejects.toThrow(
        /public catalog search \(HTTP 403\)/,
      );

      const recovered = await catalog.searchBooks('harbor');
      expect(recovered).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('retries transient 429 responses on searchBooks and succeeds', async () => {
      const responses = [
        createResponse({ status: 429, url: `${GOODREADS_URL}/book/auto_complete` }),
        createResponse({
          status: 200,
          url: `${GOODREADS_URL}/book/auto_complete`,
          body: JSON.stringify(sampleSearchPayload(2)),
        }),
      ];
      const fetchMock = vi.fn(
        async () => responses.shift() ?? createResponse({ status: 500, url: GOODREADS_URL }),
      );
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
        retryPolicy: fastRetry,
      });

      const results = await catalog.searchBooks('harbor');
      expect(results).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('throws UnexpectedPageError on invalid JSON and UnreachableError on network errors', async () => {
      let shouldThrowNetworkError = false;
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({
          fetch: async (url) => {
            if (shouldThrowNetworkError) throw new Error('ECONNRESET');
            return createResponse({ url, body: '<html>not json</html>' });
          },
        }),
      });

      await expect(catalog.searchBooks('harbor')).rejects.toThrow(UnexpectedPageError);

      shouldThrowNetworkError = true;
      await expect(catalog.searchBooks('harbor')).rejects.toThrow(UnreachableError);
    });
  });

  describe('getBook and getBookReviews', () => {
    it('fetches the public book page URL and parses the book', async () => {
      const fetchMock = vi.fn(async (url: string) =>
        createResponse({ url, body: buildBookHtml('555123', 'Tidal Atlas') }),
      );
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
      });

      const book = await catalog.getBook('555123');

      expect(book.bookId).toBe('555123');
      expect(book.title).toBe('Tidal Atlas');
      expect(book.url).toBe(`${GOODREADS_URL}/book/show/555123`);
      expect(fetchMock).toHaveBeenCalledWith(
        `${GOODREADS_URL}/book/show/555123`,
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('rejects invalid bookId without performing HTTP requests', async () => {
      const fetchMock = vi.fn();
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
      });

      await expect(catalog.getBook('abc')).rejects.toThrow(
        new GoodreadsError('Invalid Goodreads book_id.'),
      );
      await expect(catalog.getBook('123/../../secret')).rejects.toThrow(
        new GoodreadsError('Invalid Goodreads book_id.'),
      );
      await expect(catalog.getBook('')).rejects.toThrow(
        new GoodreadsError('Invalid Goodreads book_id.'),
      );
      await expect(catalog.getBookReviews('abc')).rejects.toThrow(
        new GoodreadsError('Invalid Goodreads book_id.'),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('maps 404, 202, 503 and missing-book HTTP 200 to expected errors without caching failures', async () => {
      const responses = [
        createResponse({ status: 404, url: `${GOODREADS_URL}/book/show/404001` }),
        createResponse({ status: 202, url: `${GOODREADS_URL}/book/show/404001` }),
        createResponse({ status: 503, url: `${GOODREADS_URL}/book/show/404001` }),
        createResponse({ status: 503, url: `${GOODREADS_URL}/book/show/404001` }),
        createResponse({ status: 503, url: `${GOODREADS_URL}/book/show/404001` }),
        createResponse({
          status: 200,
          url: `${GOODREADS_URL}/book/show/404001`,
          body: '<html><body>Not found</body></html>',
        }),
        createResponse({
          status: 200,
          url: `${GOODREADS_URL}/book/show/404001`,
          body: buildBookHtml('404001', 'Recovered Book'),
        }),
      ];
      const fetchMock = vi.fn(
        async () => responses.shift() ?? createResponse({ status: 500, url: GOODREADS_URL }),
      );
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
        retryPolicy: fastRetry,
      });

      await expect(catalog.getBook('404001')).rejects.toThrow(
        new GoodreadsError('No Goodreads book found with book_id 404001.'),
      );
      await expect(catalog.getBook('404001')).rejects.toThrow(/public catalog page \(HTTP 202\)/);
      await expect(catalog.getBook('404001')).rejects.toThrow(TemporarilyUnavailableError);
      await expect(catalog.getBook('404001')).rejects.toThrow(
        /No Goodreads book found with book_id 404001/,
      );
      expect((await catalog.getBook('404001')).title).toBe('Recovered Book');
      expect(fetchMock).toHaveBeenCalledTimes(7);
    });

    it('retries 429 and 503 on getBook and succeeds on recovery', async () => {
      const responses = [
        createResponse({ status: 429, url: `${GOODREADS_URL}/book/show/700`, retryAfter: '2' }),
        createResponse({ status: 503, url: `${GOODREADS_URL}/book/show/700` }),
        createResponse({
          status: 200,
          url: `${GOODREADS_URL}/book/show/700`,
          body: buildBookHtml('700', 'Resilient Book'),
        }),
      ];
      const fetchMock = vi.fn(
        async () => responses.shift() ?? createResponse({ status: 500, url: GOODREADS_URL }),
      );
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
        retryPolicy: fastRetry,
      });

      const book = await catalog.getBook('700');
      expect(book.title).toBe('Resilient Book');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('fails immediately with TemporarilyUnavailableError when Retry-After exceeds 10s', async () => {
      const sleep = vi.fn(async () => undefined);
      const fetchMock = vi.fn(async (url: string) =>
        createResponse({ status: 429, url, retryAfter: '45' }),
      );
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
        retryPolicy: { sleep },
      });

      await expect(catalog.getBook('701')).rejects.toMatchObject({
        status: 429,
        retryAfterSeconds: 45,
        message: expect.stringContaining('45 seconds'),
      });
      await expect(catalog.getBook('701')).rejects.toThrow(TemporarilyUnavailableError);
      expect(sleep).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('limits concurrent requests to MAX_IN_FLIGHT = 2 across 5 parallel calls', async () => {
      let active = 0;
      let peakActive = 0;
      const resolvers: Array<() => void> = [];

      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({
          fetch: async (url) => {
            active += 1;
            peakActive = Math.max(peakActive, active);
            try {
              await new Promise<void>((resolve) => {
                resolvers.push(resolve);
              });
              const bookId = url.split('/').at(-1) ?? '0';
              return createResponse({ url, body: buildBookHtml(bookId, `Book ${bookId}`) });
            } finally {
              active -= 1;
            }
          },
        }),
      });

      const pending = ['1', '2', '3', '4', '5'].map((bookId) => catalog.getBook(bookId));

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(active).toBe(2);
      expect(resolvers).toHaveLength(2);

      while (resolvers.length > 0) {
        resolvers.shift()?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      const books = await Promise.all(pending);
      expect(books).toHaveLength(5);
      expect(peakActive).toBe(2);
    });

    it('deduplicates in-flight getBook and getBookReviews calls and normalizes leading zeros', async () => {
      let releaseFetch: (() => void) | undefined;
      const fetchMock = vi.fn(async (url: string) => {
        await new Promise<void>((resolve) => {
          releaseFetch = resolve;
        });
        return createResponse({ url, body: buildBookHtmlWithReviews('555', 'Shared Page') });
      });

      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
      });

      const bookPromise = catalog.getBook('0555');
      const reviewsPromise = catalog.getBookReviews('555', { includeSpoilers: false });

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        `${GOODREADS_URL}/book/show/555`,
        expect.objectContaining({ method: 'GET' }),
      );

      releaseFetch?.();
      const [book, reviews] = await Promise.all([bookPromise, reviewsPromise]);

      expect(book.bookId).toBe('555');
      expect(book.title).toBe('Shared Page');
      expect(reviews.bookId).toBe('555');
      expect(reviews.totalReviewsCount).toBe(50);
      expect(reviews.hiddenSpoilerReviewsCount).toBe(1);
      expect(reviews.reviews).toHaveLength(1);
      expect(reviews.reviews[0]?.text).toBe('Memorable worldbuilding.');

      // Subsequent call with leading zeros hits the shared cache without HTTP.
      const cachedReviews = await catalog.getBookReviews('000555', { includeSpoilers: true });
      expect(cachedReviews.reviews).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('throws a clean GoodreadsError in getBookReviews when reviewSample could not be extracted', async () => {
      const fetchMock = vi.fn(async (url: string) =>
        createResponse({ url, body: buildBookHtml('556', 'JSON-LD Only') }),
      );
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
      });

      await expect(catalog.getBookReviews('556')).rejects.toThrow(
        new GoodreadsError('Community reviews could not be extracted for book_id 556.'),
      );
    });

    it('follows trusted HTTPS Goodreads redirects when fetching a public book', async () => {
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({
          fetch: async (url) => {
            if (url === `${GOODREADS_URL}/book/show/555123`) {
              return createResponse({
                status: 301,
                url,
                location: '/book/show/555123-tidal-atlas',
              });
            }
            return createResponse({ url, body: buildBookHtml('555123', 'Tidal Atlas') });
          },
        }),
      });

      expect((await catalog.getBook('555123')).title).toBe('Tidal Atlas');
    });

    it('caches book responses with TTL and evicts the oldest entry when maximumCacheEntries is reached', async () => {
      let currentTime = 5_000;
      const fetchMock = vi.fn(async (url: string) => {
        const bookId = url.split('/').at(-1) ?? '0';
        return createResponse({ url, body: buildBookHtml(bookId, `Book ${bookId}`) });
      });
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({ fetch: fetchMock }),
        now: () => currentTime,
        cacheLifetimeMs: 10_000,
        maximumCacheEntries: 2,
      });

      await catalog.getBook('1001');
      await catalog.getBook('1002');
      await catalog.getBook('1001');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Adding a third distinct entry evicts the oldest inserted entry (1001).
      await catalog.getBook('1003');
      expect(fetchMock).toHaveBeenCalledTimes(3);

      await catalog.getBook('1002');
      expect(fetchMock).toHaveBeenCalledTimes(3);

      await catalog.getBook('1001');
      expect(fetchMock).toHaveBeenCalledTimes(4);

      // Advancing past TTL expires remaining cached entries.
      currentTime += 10_000;
      await catalog.getBook('1001');
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it('rejects redirects outside HTTPS Goodreads domains with UnexpectedPageError', async () => {
      const locations = [
        'https://untrusted.example.com/book/show/999',
        'http://www.goodreads.com/book/show/999',
      ];
      const catalog = createGoodreadsCatalog({
        createClient: (): HttpClient => ({
          fetch: async (url) =>
            createResponse({
              status: 302,
              url,
              location: locations.shift(),
            }),
        }),
      });

      await expect(catalog.getBook('999')).rejects.toThrow(UnexpectedPageError);
      await expect(catalog.getBook('999')).rejects.toThrow(UnexpectedPageError);
    });

    it('aborts slow response body reads and queued calls when deadlineMs expires', async () => {
      const releases: Array<() => void> = [];
      const catalog = createGoodreadsCatalog({
        deadlineMs: 60,
        maximumConcurrentRequests: 2,
        createClient: (): HttpClient => ({
          fetch: async (url, init) => ({
            status: 200,
            ok: true,
            url,
            headers: new Headers(),
            text: () =>
              new Promise<string>((resolve, reject) => {
                const signal = init?.signal;
                const onAbort = (): void => {
                  reject(signal?.reason ?? new Error('aborted'));
                };
                if (signal?.aborted) {
                  onAbort();
                  return;
                }
                signal?.addEventListener('abort', onAbort, { once: true });
                releases.push(() => resolve(buildBookHtml('1', 'Too Late')));
              }),
          }),
        }),
      });

      const results = await Promise.allSettled([
        catalog.getBook('901'),
        catalog.getBook('902'),
        catalog.getBook('903'),
      ]);

      for (const release of releases) release();

      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(GoodreadsError);
          expect(result.reason.message).toContain('took too long to respond');
        }
      }
    });
  });
});
