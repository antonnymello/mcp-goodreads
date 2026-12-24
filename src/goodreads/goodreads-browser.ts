import { chmod, mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, chromium, type Page, type Route } from 'playwright-core';
import { resolveDesktopEnvironment } from './desktop-environment.js';
import {
  AccessBlockedError,
  GoodreadsError,
  NotSignedInError,
  UnreachableError,
  WindowClosedError,
} from './errors.js';
import { findBrowser } from './find-browser.js';
import type { LibraryPageReader } from './library-loader.js';

export const BOOKS_PER_PAGE = 100;

const GOODREADS_URL = 'https://www.goodreads.com';
const PROFILE_DIRECTORY = join(homedir(), '.mcp-goodreads', 'browser-profile');
const PAGE_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 1_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const SIGNED_IN_SELECTOR = 'a[href*="/review/list/"][href*="nav_mybooks"]';
const LIBRARY_SELECTOR = '#books, #paginatedShelfList';
const SIGN_IN_PATH_PATTERN = /^\/(user\/sign_in|ap\/signin)/;
const SKIPPED_RESOURCES = ['image', 'font', 'media'];
const READ_METHODS = ['GET', 'HEAD'];

// The browser check in front of Goodreads is the only thing that has to send data while reading.
const isBrowserCheckHost = (hostname: string): boolean => hostname.endsWith('.awswaf.com');

export const isAllowedWhileReading = (request: {
  url: string;
  method: string;
  resourceType: string;
}): boolean => {
  if (SKIPPED_RESOURCES.includes(request.resourceType)) return false;
  return READ_METHODS.includes(request.method) || isBrowserCheckHost(new URL(request.url).hostname);
};

const enforceReadOnly = (route: Route): Promise<void> => {
  const request = route.request();
  const isAllowed = isAllowedWhileReading({
    url: request.url(),
    method: request.method(),
    resourceType: request.resourceType(),
  });
  return isAllowed ? route.continue() : route.abort();
};

const openContext = async (): Promise<BrowserContext> => {
  const executablePath = findBrowser();
  const env = await resolveDesktopEnvironment();
  await mkdir(PROFILE_DIRECTORY, { recursive: true, mode: 0o700 });
  await chmod(PROFILE_DIRECTORY, 0o700);
  try {
    // Goodreads refuses headless browsers, so the window is always visible.
    return await chromium.launchPersistentContext(PROFILE_DIRECTORY, {
      executablePath,
      env,
      headless: false,
      chromiumSandbox: true,
      viewport: null,
      // Requests made by service workers would bypass the read-only filter.
      serviceWorkers: 'block',
    });
  } catch (error) {
    console.error(error);
    throw new GoodreadsError(
      'Could not open the browser window. Close any other window opened by mcp-goodreads and make sure this computer has a graphical desktop.',
    );
  }
};

const firstPage = async (context: BrowserContext): Promise<Page> =>
  context.pages()[0] ?? (await context.newPage());

const libraryUrl = (pageNumber: number): string => {
  const parameters = new URLSearchParams({
    shelf: '#ALL#',
    view: 'table',
    sort: 'date_added',
    order: 'd',
    per_page: String(BOOKS_PER_PAGE),
    page: String(pageNumber),
  });
  return `${GOODREADS_URL}/review/list?${parameters}`;
};

// A pending navigation fails slightly before the page is marked as closed.
const wasWindowClosed = async (page: Page): Promise<boolean> =>
  page.isClosed() ||
  page
    .waitForEvent('close', { timeout: CLOSE_GRACE_MS })
    .then(() => true)
    .catch(() => page.isClosed());

const openPage = async (page: Page, url: string): Promise<number | null> => {
  try {
    const response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: PAGE_TIMEOUT_MS,
    });
    return response?.status() ?? null;
  } catch {
    throw (await wasWindowClosed(page)) ? new WindowClosedError() : new UnreachableError();
  }
};

const readLibraryPage = async (page: Page, pageNumber: number): Promise<string> => {
  const firstStatus = await openPage(page, libraryUrl(pageNumber));
  // The first response may be a browser check that reloads the page by itself.
  const outcome = await Promise.race([
    page
      .waitForSelector(LIBRARY_SELECTOR, { state: 'attached', timeout: PAGE_TIMEOUT_MS })
      .then(() => 'library' as const),
    page
      .waitForURL((url) => SIGN_IN_PATH_PATTERN.test(url.pathname), {
        waitUntil: 'commit',
        timeout: PAGE_TIMEOUT_MS,
      })
      .then(() => 'sign-in' as const),
  ]).catch(() => 'blocked' as const);

  if (page.isClosed()) throw new WindowClosedError();
  if (outcome === 'sign-in') throw new NotSignedInError();
  if (outcome === 'blocked') {
    throw new AccessBlockedError(`first response: HTTP ${firstStatus ?? 'unknown'}`);
  }
  await page.waitForLoadState('domcontentloaded');
  return page.content();
};

export const openLibraryReader = async (): Promise<LibraryPageReader> => {
  const context = await openContext();
  try {
    await context.route('**/*', enforceReadOnly);
    await context.routeWebSocket(/.*/, (webSocket) => webSocket.close());
    const page = await firstPage(context);
    return {
      readPage: (pageNumber) => readLibraryPage(page, pageNumber),
      close: () => context.close(),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
};

export const signInWithWindow = async (): Promise<boolean> => {
  const context = await openContext();
  try {
    const page = await firstPage(context);
    await openPage(page, `${GOODREADS_URL}/user/sign_in`);
    return await page
      .waitForSelector(SIGNED_IN_SELECTOR, { state: 'attached', timeout: LOGIN_TIMEOUT_MS })
      .then(() => true)
      .catch(() => false);
  } finally {
    await context.close();
  }
};

export const deleteSession = (): Promise<void> =>
  rm(PROFILE_DIRECTORY, { recursive: true, force: true, maxRetries: 3 });
