#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCookieStore } from './goodreads/cookie-store.js';
import { readCredentials } from './goodreads/env.js';
import { MissingCredentialsError } from './goodreads/errors.js';
import { createGoodreadsAccount, type LoginMethod } from './goodreads/goodreads-account.js';
import { deleteBrowserProfile, signInWithWindow } from './goodreads/goodreads-browser.js';
import {
  BOOKS_PER_PAGE,
  openHttpLibraryReader,
  signInWithCredentials,
} from './goodreads/goodreads-http.js';
import { loadLibrary } from './goodreads/library-loader.js';
import { createServer } from './mcp/create-server.js';

const MAXIMUM_PAGES = 100;
const PAUSE_BETWEEN_PAGES_MS = 1_000;
const WAIT_LIMIT_MS = 45_000;
const CACHE_LIFETIME_MS = 15 * 60_000;

const DOT_ENV_PATHS = [
  ...new Set([fileURLToPath(new URL('../.env', import.meta.url)), join(process.cwd(), '.env')]),
];

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

const cookieStore = createCookieStore();

const signIn = async (method: LoginMethod): Promise<boolean> => {
  if (method === 'browser') return signInWithWindow({ cookieStore });

  const credentials = readCredentials(process.env, DOT_ENV_PATHS);
  if (credentials !== null) return signInWithCredentials(credentials, { cookieStore });
  if (method === 'credentials') throw new MissingCredentialsError();
  return signInWithWindow({ cookieStore });
};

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
  now: Date.now,
  waitLimitMs: WAIT_LIMIT_MS,
  cacheLifetimeMs: CACHE_LIFETIME_MS,
});

serveStdio(() => createServer(account, version));

process.stdin.on('end', () => process.exit(0));
