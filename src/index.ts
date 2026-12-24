#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCookieStore } from './goodreads/cookie-store.js';
import { readCredentials } from './goodreads/env.js';
import { createGoodreadsAccount } from './goodreads/goodreads-account.js';
import { deleteBrowserProfile, signInWithWindow } from './goodreads/goodreads-browser.js';
import { createGoodreadsCatalog } from './goodreads/goodreads-catalog.js';
import {
  BOOKS_PER_PAGE,
  moveBookToShelf,
  openHttpLibraryReader,
  signInWithCredentials,
} from './goodreads/goodreads-http.js';
import { createReviewActionClient } from './goodreads/goodreads-review-edit.js';
import { loadLibrary } from './goodreads/library-loader.js';
import { createSignInHandler } from './goodreads/sign-in.js';
import { createServer } from './mcp/create-server.js';

const MAXIMUM_PAGES = 100;
const PAUSE_BETWEEN_PAGES_MS = 1_000;
const WAIT_LIMIT_MS = 45_000;
const CACHE_LIFETIME_MS = 15 * 60_000;
const WRITE_FRESHNESS_MS = 2 * 60_000;

const DOT_ENV_PATHS = [
  ...new Set([fileURLToPath(new URL('../.env', import.meta.url)), join(process.cwd(), '.env')]),
];

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

const cookieStore = createCookieStore();

const reviewActions = createReviewActionClient({ cookieStore });

const signIn = createSignInHandler({
  readCredentials: () => readCredentials(process.env, DOT_ENV_PATHS),
  signInWithCredentials: (credentials) => signInWithCredentials(credentials, { cookieStore }),
  signInWithWindow: () => signInWithWindow({ cookieStore }),
});

const account = createGoodreadsAccount({
  signIn,
  deleteSession: async () => {
    await Promise.all([cookieStore.clear(), deleteBrowserProfile()]);
  },
  loadLibrary: (onProgress) =>
    loadLibrary({
      openReader: () => openHttpLibraryReader({ cookieStore }),
      booksPerPage: BOOKS_PER_PAGE,
      maximumPages: MAXIMUM_PAGES,
      pauseBetweenPagesMs: PAUSE_BETWEEN_PAGES_MS,
      onProgress,
    }),
  moveBookToShelf: (bookId, shelf) => moveBookToShelf(bookId, shelf, { cookieStore }),
  readReviewEditState: reviewActions.readEditState,
  submitReview: reviewActions.submitReview,
  rateBook: (kcaBookId, rating) => reviewActions.rateBook({ kcaBookId, rating }),
  unshelveBook: reviewActions.unshelveBook,
  now: Date.now,
  waitLimitMs: WAIT_LIMIT_MS,
  cacheLifetimeMs: CACHE_LIFETIME_MS,
  writeFreshnessMs: WRITE_FRESHNESS_MS,
});

const catalog = createGoodreadsCatalog({
  now: Date.now,
  cacheLifetimeMs: CACHE_LIFETIME_MS,
});

serveStdio(() => createServer(account, version, catalog));

process.stdin.on('end', () => process.exit(0));
