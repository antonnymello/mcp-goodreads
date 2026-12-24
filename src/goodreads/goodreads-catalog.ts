import { CookieJar } from 'tough-cookie';
import type { CatalogBook, CatalogSearchResult, GoodreadsCatalog } from '../domain/catalog.js';
import { GoodreadsError, UnexpectedPageError, UnreachableError } from './errors.js';
import {
  createImpitClient,
  fetchWithTrustedRedirects,
  GOODREADS_URL,
  type HttpClientFactory,
  type HttpResponseLike,
} from './goodreads-http.js';
import { parseCatalogBookPage, parseCatalogSearchResults } from './parse-catalog.js';

export type CatalogDependencies = {
  createClient?: HttpClientFactory;
  now?: () => number;
  cacheLifetimeMs?: number;
  maximumCacheEntries?: number;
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
  } = dependencies;

  // Anonymous in-memory session so public catalog lookups never touch the user's cookies.
  const anonymousCookieJar = new CookieJar();
  const client = createClient(anonymousCookieJar);
  const searchCache = createTimedCache<CatalogSearchResult[]>(
    now,
    cacheLifetimeMs,
    maximumCacheEntries,
  );
  const bookCache = createTimedCache<CatalogBook>(now, cacheLifetimeMs, maximumCacheEntries);

  return {
    searchBooks: async (query, options = {}) => {
      const normalizedQuery = query.trim();
      const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
      const safeLimit = Math.max(0, Math.floor(limit));
      if (normalizedQuery === '' || safeLimit === 0) return [];

      const cacheKey = normalizedQuery.toLowerCase();
      const cached = searchCache.get(cacheKey);
      if (cached !== undefined) {
        return cached.slice(0, safeLimit);
      }

      const url = `${GOODREADS_URL}/book/auto_complete?format=json&q=${encodeURIComponent(normalizedQuery)}`;
      const response = await fetchWithTrustedRedirects(client, url, {
        method: 'GET',
        headers: AUTOCOMPLETE_HEADERS,
      });

      if (response.status === 202 || !response.ok) {
        throw new GoodreadsError(
          `Goodreads did not serve the public catalog search (HTTP ${response.status}). Wait a few minutes and try again.`,
        );
      }

      const body = await readBodyText(response);
      const payload = parseJsonPayload(body);
      const results = parseCatalogSearchResults(payload);

      searchCache.set(cacheKey, results);
      return results.slice(0, safeLimit);
    },

    getBook: async (bookId) => {
      if (!BOOK_ID_PATTERN.test(bookId)) {
        throw new GoodreadsError('Invalid Goodreads book_id.');
      }

      const cached = bookCache.get(bookId);
      if (cached !== undefined) return cached;

      const url = `${GOODREADS_URL}/book/show/${bookId}`;
      const response = await fetchWithTrustedRedirects(client, url, { method: 'GET' });

      if (response.status === 404) {
        throw new GoodreadsError(`No Goodreads book found with book_id ${bookId}.`);
      }
      if (response.status === 202 || !response.ok) {
        throw new GoodreadsError(
          `Goodreads did not serve the public catalog page (HTTP ${response.status}). Wait a few minutes and try again.`,
        );
      }

      const html = await readBodyText(response);
      let book: CatalogBook;
      try {
        book = parseCatalogBookPage(html, bookId);
      } catch (error) {
        if (error instanceof UnexpectedPageError) {
          throw new GoodreadsError(
            `No Goodreads book found with book_id ${bookId}, or Goodreads changed its public book page.`,
          );
        }
        throw error;
      }

      bookCache.set(bookId, book);
      return book;
    },
  };
};
