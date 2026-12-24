import { CookieJar } from 'tough-cookie';
import type { CatalogBookPage, CatalogSearchResult, GoodreadsCatalog } from '../domain/catalog.js';
import { selectCatalogReviews } from '../domain/catalog-reviews.js';
import {
  GoodreadsError,
  TemporarilyUnavailableError,
  UnexpectedPageError,
  UnreachableError,
} from './errors.js';
import { fetchWithTrustedRedirects, GOODREADS_URL } from './goodreads-http.js';
import type { HttpClient, HttpClientFactory, HttpResponseLike } from './http-client.js';
import {
  createConcurrencyLimiter,
  type RetryPolicy,
  retryAfterSecondsFromResponse,
  withRetry,
} from './http-resilience.js';
import { createImpitClient } from './impit-http-client.js';
import { parseCatalogBookPageWithReviews, parseCatalogSearchResults } from './parse-catalog.js';

export type CatalogDependencies = {
  createClient?: HttpClientFactory;
  now?: () => number;
  cacheLifetimeMs?: number;
  maximumCacheEntries?: number;
  maximumConcurrentRequests?: number;
  deadlineMs?: number;
  retryPolicy?: Partial<RetryPolicy>;
};

type CacheEntry<Value> = {
  value: Value;
  expiresAt: number;
};

type TimedCache<Value> = {
  get: (key: string) => Value | undefined;
  set: (key: string, value: Value) => void;
};

const DEFAULT_CACHE_LIFETIME_MS = 15 * 60_000;
const DEFAULT_MAXIMUM_CACHE_ENTRIES = 100;
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_IN_FLIGHT = 2;
const DEFAULT_DEADLINE_MS = 45_000;
const CATALOG_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 1_000,
  maxRetryAfterMs: 10_000,
};
const BOOK_ID_PATTERN = /^\d+$/;

const AUTOCOMPLETE_HEADERS: Record<string, string> = {
  accept: 'application/json, text/javascript, */*; q=0.01',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'x-requested-with': 'XMLHttpRequest',
  referer: `${GOODREADS_URL}/`,
};

const createTimedCache = <Value>(
  now: () => number,
  cacheLifetimeMs: number,
  maximumCacheEntries: number,
): TimedCache<Value> => {
  const entries = new Map<string, CacheEntry<Value>>();

  return {
    get: (key) => {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (now() >= entry.expiresAt) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },

    set: (key, value) => {
      if (cacheLifetimeMs <= 0 || maximumCacheEntries <= 0) return;
      if (entries.has(key)) entries.delete(key);
      while (entries.size >= maximumCacheEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      entries.set(key, { value, expiresAt: now() + cacheLifetimeMs });
    },
  };
};

const loadOnce = <Value>(
  cache: TimedCache<Value>,
  inFlight: Map<string, Promise<Value>>,
  key: string,
  load: () => Promise<Value>,
): Promise<Value> => {
  const cached = cache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);

  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;

  const pending = load()
    .then((value) => {
      cache.set(key, value);
      return value;
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, pending);
  return pending;
};

const normalizeBookId = (rawBookId: string): string => {
  if (!BOOK_ID_PATTERN.test(rawBookId)) {
    throw new GoodreadsError('Invalid Goodreads book_id.');
  }
  return rawBookId.replace(/^0+(?=\d)/, '');
};

const readBodyText = async (response: HttpResponseLike): Promise<string> => {
  try {
    return await response.text();
  } catch {
    throw new UnreachableError();
  }
};

const parseJsonPayload = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    throw new UnexpectedPageError();
  }
};

export const createGoodreadsCatalog = (
  dependencies: CatalogDependencies = {},
): GoodreadsCatalog => {
  const {
    createClient = createImpitClient,
    now = Date.now,
    cacheLifetimeMs = DEFAULT_CACHE_LIFETIME_MS,
    maximumCacheEntries = DEFAULT_MAXIMUM_CACHE_ENTRIES,
    maximumConcurrentRequests = MAX_IN_FLIGHT,
    deadlineMs = DEFAULT_DEADLINE_MS,
    retryPolicy,
  } = dependencies;

  // Anonymous in-memory session so public catalog lookups never touch the user's cookies.
  const anonymousCookieJar = new CookieJar();
  const baseClient = createClient(anonymousCookieJar);
  const limitConcurrency = createConcurrencyLimiter(maximumConcurrentRequests);

  const searchCache = createTimedCache<CatalogSearchResult[]>(
    now,
    cacheLifetimeMs,
    maximumCacheEntries,
  );
  const searchInFlight = new Map<string, Promise<CatalogSearchResult[]>>();
  const bookPageCache = createTimedCache<CatalogBookPage>(
    now,
    cacheLifetimeMs,
    maximumCacheEntries,
  );
  const bookPageInFlight = new Map<string, Promise<CatalogBookPage>>();

  const clock = retryPolicy?.now ?? now;

  const createDeadlineExceededError = (): GoodreadsError =>
    new GoodreadsError('Goodreads took too long to respond. Try again in a moment.');

  const runWithBudget = async <Result>(
    operation: (scopedClient: HttpClient, signal: AbortSignal) => Promise<Result>,
  ): Promise<Result> => {
    const deadlineAt = clock() + deadlineMs;
    const abortController = new AbortController();
    const remainingBeforeQueue = deadlineAt - clock();
    if (remainingBeforeQueue <= 0) {
      abortController.abort(new Error('Request deadline exceeded'));
      throw createDeadlineExceededError();
    }

    const timer = setTimeout(() => {
      abortController.abort(new Error('Request deadline exceeded'));
    }, remainingBeforeQueue);
    timer.unref?.();

    try {
      return await limitConcurrency(async () => {
        if (abortController.signal.aborted || deadlineAt - clock() <= 0) {
          throw createDeadlineExceededError();
        }
        const scopedClient = withRetry(baseClient, {
          ...CATALOG_RETRY_POLICY,
          now: clock,
          ...retryPolicy,
          deadlineAt,
        });
        return await operation(scopedClient, abortController.signal);
      });
    } catch (error) {
      if (abortController.signal.aborted && error instanceof UnreachableError) {
        throw createDeadlineExceededError();
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  const loadBookPage = (normalizedBookId: string): Promise<CatalogBookPage> =>
    loadOnce(bookPageCache, bookPageInFlight, normalizedBookId, () =>
      runWithBudget(async (scopedClient, signal) => {
        const url = `${GOODREADS_URL}/book/show/${normalizedBookId}`;
        const response = await fetchWithTrustedRedirects(scopedClient, url, {
          method: 'GET',
          signal,
        });

        if (response.status === 404) {
          throw new GoodreadsError(`No Goodreads book found with book_id ${normalizedBookId}.`);
        }
        if (response.status === 429 || response.status === 503) {
          throw new TemporarilyUnavailableError(
            response.status,
            retryAfterSecondsFromResponse(response, clock()),
          );
        }
        if (response.status === 202 || !response.ok) {
          throw new GoodreadsError(
            `Goodreads did not serve the public catalog page (HTTP ${response.status}). Wait a few minutes and try again.`,
          );
        }

        const html = await readBodyText(response);
        try {
          return parseCatalogBookPageWithReviews(html, normalizedBookId);
        } catch (error) {
          if (error instanceof UnexpectedPageError) {
            throw new GoodreadsError(
              `No Goodreads book found with book_id ${normalizedBookId}, or Goodreads changed its public book page.`,
            );
          }
          throw error;
        }
      }),
    );

  return {
    searchBooks: async (query, options = {}) => {
      const normalizedQuery = query.trim();
      const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
      const safeLimit = Math.max(0, Math.floor(limit));
      if (normalizedQuery === '' || safeLimit === 0) return [];

      const cacheKey = normalizedQuery.toLowerCase();
      const results = await loadOnce(searchCache, searchInFlight, cacheKey, () =>
        runWithBudget(async (scopedClient, signal) => {
          const url = `${GOODREADS_URL}/book/auto_complete?format=json&q=${encodeURIComponent(normalizedQuery)}`;
          const response = await fetchWithTrustedRedirects(scopedClient, url, {
            method: 'GET',
            headers: AUTOCOMPLETE_HEADERS,
            signal,
          });

          if (response.status === 429 || response.status === 503) {
            throw new TemporarilyUnavailableError(
              response.status,
              retryAfterSecondsFromResponse(response, clock()),
            );
          }
          if (response.status === 202 || !response.ok) {
            throw new GoodreadsError(
              `Goodreads did not serve the public catalog search (HTTP ${response.status}). Wait a few minutes and try again.`,
            );
          }

          const body = await readBodyText(response);
          const payload = parseJsonPayload(body);
          return parseCatalogSearchResults(payload);
        }),
      );

      return results.slice(0, safeLimit);
    },

    getBook: async (rawBookId) => {
      const bookId = normalizeBookId(rawBookId);
      const page = await loadBookPage(bookId);
      return page.book;
    },

    getBookReviews: async (rawBookId, query = {}) => {
      const bookId = normalizeBookId(rawBookId);
      if (
        query.minimumRating !== undefined &&
        query.maximumRating !== undefined &&
        query.minimumRating > query.maximumRating
      ) {
        throw new GoodreadsError('minimumRating cannot be greater than maximumRating.');
      }

      const page = await loadBookPage(bookId);
      if (page.reviewSample === null) {
        throw new GoodreadsError(`Community reviews could not be extracted for book_id ${bookId}.`);
      }

      return selectCatalogReviews(page.book, page.reviewSample, query);
    },
  };
};
