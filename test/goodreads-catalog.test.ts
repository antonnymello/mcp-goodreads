import type { RequestInit } from 'impit';
import { CookieJar } from 'tough-cookie';
import { describe, expect, it, vi } from 'vitest';
import { GoodreadsError, UnexpectedPageError, UnreachableError } from '../src/goodreads/errors.js';
import { createGoodreadsCatalog } from '../src/goodreads/goodreads-catalog.js';
import {
  GOODREADS_URL,
  type HttpClient,
  type HttpResponseLike,
} from '../src/goodreads/goodreads-http.js';

type MockResponseInput = {
  status?: number;
  url: string;
  body?: string;
  location?: string;
};

const createResponse = ({
  status = 200,
  url,
  body = '',
  location,
}: MockResponseInput): HttpResponseLike => ({
  status,
  ok: status >= 200 && status < 300,
  url,
  headers: new Headers(location === undefined ? undefined : { location }),
  text: async () => body,
});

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
      const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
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
      expect(fetchCalls).toEqual([
        {
          url: `${GOODREADS_URL}/book/auto_complete?format=json&q=Clockwork%20Harbor`,
          init: {
            method: 'GET',
            headers: {
              accept: 'application/json, text/javascript, */*; q=0.01',
              'sec-fetch-site': 'same-origin',
              'sec-fetch-mode': 'cors',
              'sec-fetch-dest': 'empty',
              'x-requested-with': 'XMLHttpRequest',
              referer: `${GOODREADS_URL}/`,
            },
          },
        },
      ]);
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

  describe('getBook', () => {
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
      expect(fetchMock).toHaveBeenCalledWith(`${GOODREADS_URL}/book/show/555123`, {
        method: 'GET',
      });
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
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('maps 404, 202, 503 and missing-book HTTP 200 to catalog-specific GoodreadsError without caching failures', async () => {
      const responses = [
        createResponse({ status: 404, url: `${GOODREADS_URL}/book/show/404001` }),
        createResponse({ status: 202, url: `${GOODREADS_URL}/book/show/404001` }),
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
      });

      await expect(catalog.getBook('404001')).rejects.toThrow(
        new GoodreadsError('No Goodreads book found with book_id 404001.'),
      );
      await expect(catalog.getBook('404001')).rejects.toThrow(/public catalog page \(HTTP 202\)/);
      await expect(catalog.getBook('404001')).rejects.toThrow(/public catalog page \(HTTP 503\)/);
      await expect(catalog.getBook('404001')).rejects.toThrow(
        /No Goodreads book found with book_id 404001/,
      );
      expect((await catalog.getBook('404001')).title).toBe('Recovered Book');
      expect(fetchMock).toHaveBeenCalledTimes(5);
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
  });
});
