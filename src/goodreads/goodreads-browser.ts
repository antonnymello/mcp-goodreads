import { chmod, mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, chromium, type Page } from 'playwright-core';
import {
  type CookieStore,
  cookieJarFromBrowserCookies,
  createCookieStore,
} from './cookie-store.js';
import { resolveDesktopEnvironment } from './desktop-environment.js';
import { GoodreadsError, UnreachableError, WindowClosedError } from './errors.js';
import { findBrowser } from './find-browser.js';
import { GOODREADS_URL, SIGNED_IN_SELECTOR } from './goodreads-http.js';

const PROFILE_DIRECTORY = join(homedir(), '.mcp-goodreads', 'browser-profile');
const PAGE_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 1_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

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

// A pending navigation fails slightly before the page is marked as closed.
const wasWindowClosed = async (page: Page): Promise<boolean> =>
  page.isClosed() ||
  page
    .waitForEvent('close', { timeout: CLOSE_GRACE_MS })
    .then(() => true)
    .catch(() => page.isClosed());

const openPage = async (page: Page, url: string): Promise<void> => {
  try {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: PAGE_TIMEOUT_MS,
    });
  } catch {
    throw (await wasWindowClosed(page)) ? new WindowClosedError() : new UnreachableError();
  }
};

export const signInWithWindow = async (options?: {
  cookieStore?: CookieStore;
}): Promise<boolean> => {
  const cookieStore = options?.cookieStore ?? createCookieStore();
  const context = await openContext();
  try {
    const page = await firstPage(context);
    await openPage(page, `${GOODREADS_URL}/user/sign_in`);
    const isSignedIn = await page
      .waitForSelector(SIGNED_IN_SELECTOR, { state: 'attached', timeout: LOGIN_TIMEOUT_MS })
      .then(() => true)
      .catch(() => false);
    if (isSignedIn) {
      const browserCookies = await context.cookies();
      await cookieStore.save(cookieJarFromBrowserCookies(browserCookies));
    }
    return isSignedIn;
  } finally {
    await context.close();
  }
};

export const deleteBrowserProfile = (): Promise<void> =>
  rm(PROFILE_DIRECTORY, { recursive: true, force: true, maxRetries: 3 });
