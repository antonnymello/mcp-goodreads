#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createGoodreadsAccount } from './goodreads/goodreads-account.js';
import {
  BOOKS_PER_PAGE,
  deleteSession,
  openLibraryReader,
  signInWithWindow,
} from './goodreads/goodreads-browser.js';
import { loadLibrary } from './goodreads/library-loader.js';
import { createServer } from './mcp/create-server.js';

const MAXIMUM_PAGES = 100;
const PAUSE_BETWEEN_PAGES_MS = 1_000;
const WAIT_LIMIT_MS = 45_000;
const CACHE_LIFETIME_MS = 15 * 60_000;

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

const account = createGoodreadsAccount({
  signIn: signInWithWindow,
  deleteSession,
  loadLibrary: (onProgress) =>
    loadLibrary({
      openReader: openLibraryReader,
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
