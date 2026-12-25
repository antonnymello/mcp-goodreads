import { CookieJar } from 'tough-cookie';
import { normalizeBookId } from '../domain/book.js';
import type { ReadingStatusShelf } from '../domain/reading-status.js';
import { isAwsWafChallengePage, solveAwsWafChallenge, WAF_TOKEN_COOKIE } from './aws-waf.js';
import { type CookieStore, isGoodreadsDomain } from './cookie-store.js';
import type { GoodreadsCredentials } from './env.js';
import {
  AccessBlockedError,
  GoodreadsError,
  InvalidCredentialsError,
  NotSignedInError,
  TemporarilyUnavailableError,
  UnexpectedPageError,
  UnreachableError,
  VerificationRequiredError,
  WriteOutcomeUnknownError,
} from './errors.js';
import {
  attribute,
  findAll,
  findFirst,
  type HtmlElement,
  type HtmlNode,
  parseHtml,
} from './html.js';
import type {
  HttpClient,
  HttpClientFactory,
  HttpRequestInit,
  HttpResponseLike,
} from './http-client.js';
import { type RetryPolicy, retryAfterSecondsFromResponse, withRetry } from './http-resilience.js';
import { createImpitClient } from './impit-http-client.js';
import type { LibraryPageReader } from './library-loader.js';

export type { HttpClient, HttpResponseLike } from './http-client.js';
export { createImpitClient } from './impit-http-client.js';

export const BOOKS_PER_PAGE = 100;
export const GOODREADS_URL = 'https://www.goodreads.com';
export const SIGNED_IN_SELECTOR = 'a[href*="/review/list/"][href*="nav_mybooks"]';

const MAXIMUM_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PRESERVE_BODY_REDIRECT_STATUSES = new Set([307, 308]);
const LIBRARY_SELECTOR = '#books, #paginatedShelfList';
const SIGN_IN_PATH_PATTERN = /^\/(user\/sign_in|ap\/signin)/;
const VERIFICATION_PATH_PATTERN = /^\/ap\/(cvf|mfa)/;
const SIGN_IN_FORM_SELECTOR = 'form[name="signIn"], form[action*="/ap/signin"]';
const SIGN_IN_PAGE_SELECTOR = `${SIGN_IN_FORM_SELECTOR}, a[href*="/ap/signin"]`;
const VERIFICATION_SELECTOR = [
  '#auth-captcha-image',
  'input[name="cvf_captcha_input"]',
  '#auth-mfa-form',
  'input[name="otpCode"]',
  '#cvf-page-content',
].join(', ');
const AUTH_ERROR_SELECTOR =
  '#auth-error-message-box, #auth-warning-message-box, .a-alert-error:not(.aok-hidden)';
const IGNORED_INPUT_TYPES = new Set(['submit', 'button', 'image', 'reset']);
const BOOK_ID_PATTERN = /^\d+$/;
const TO_READ_SHELF_URL = `${GOODREADS_URL}/shelf/show/to-read`;
const ADD_TO_SHELF_URL = `${GOODREADS_URL}/shelf/add_to_shelf`;
const CSRF_META_SELECTOR = 'meta[name="csrf-token"]';
const ADD_TO_SHELF_TOKEN_SELECTOR =
  'form[action*="/shelf/add_to_shelf"] input[name="authenticity_token"]';
const LIBRARY_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 2_000,
  maxRetryAfterMs: 30_000,
};

type FetchedPage = {
  response: HttpResponseLike;
  html: string;
  document: HtmlNode;
};

export const libraryUrl = (pageNumber: number): string => {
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

const pathnameOf = (url: string): string => {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
};

export const isSignInUrl = (url: string): boolean => SIGN_IN_PATH_PATTERN.test(pathnameOf(url));

export const isSignInPage = (html: string): boolean =>
  findFirst(parseHtml(html), SIGN_IN_PAGE_SELECTOR) !== null;

const performFetch = async (
  client: HttpClient,
  url: string,
  init?: HttpRequestInit,
): Promise<HttpResponseLike> => {
  try {
    return await client.fetch(url, init);
  } catch {
    throw new UnreachableError();
  }
};

const getHeaderValue = (
  headers: HttpRequestInit['headers'],
  targetName: string,
): string | undefined => {
  if (headers === undefined) return undefined;
  const lowerTarget = targetName.toLowerCase();
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === lowerTarget);
  return entry?.[1];
};

// Follow redirects manually so credentials and cookies never leave HTTPS Goodreads domains.
export const fetchWithTrustedRedirects = async (
  client: HttpClient,
  initialUrl: string,
  initialInit?: HttpRequestInit,
): Promise<HttpResponseLike> => {
  let currentUrl = initialUrl;
  let currentInit = initialInit;

  for (let redirectCount = 0; redirectCount <= MAXIMUM_REDIRECTS; redirectCount += 1) {
    const parsedCurrent = resolveUrl(currentUrl, GOODREADS_URL);
    if (parsedCurrent === null || !isTrustedGoodreadsUrl(parsedCurrent)) {
      throw new UnexpectedPageError();
    }

    const response = await performFetch(client, currentUrl, currentInit);
    if (!REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers?.get('location') ?? null;
    if (location === null) return response;
    if (redirectCount === MAXIMUM_REDIRECTS) {
      throw new AccessBlockedError('too many redirects');
    }

    const nextUrl = resolveUrl(location, currentUrl);
    if (nextUrl === null || !isTrustedGoodreadsUrl(nextUrl)) {
      throw new UnexpectedPageError();
    }

    const currentMethod = currentInit?.method ?? 'GET';
    if (
      PRESERVE_BODY_REDIRECT_STATUSES.has(response.status) &&
      currentMethod === 'POST' &&
      currentInit?.body !== undefined
    ) {
      throw new UnexpectedPageError();
    }

    const referer = getHeaderValue(currentInit?.headers, 'referer');
    const nextUrlString = nextUrl.toString();
    const nextHeaders = navigationHeaders(nextUrlString, referer);
    const nextSignal = currentInit?.signal;
    currentUrl = nextUrlString;
    currentInit = {
      method: 'GET',
      ...(nextHeaders === undefined ? {} : { headers: nextHeaders }),
      ...(nextSignal === undefined ? {} : { signal: nextSignal }),
    };
  }

  throw new AccessBlockedError('too many redirects');
};

export const readBodyText = async (response: HttpResponseLike): Promise<string> => {
  try {
    return await response.text();
  } catch {
    throw new UnreachableError();
  }
};

const saveWafToken = async (cookieJar: CookieJar, token: string): Promise<void> => {
  const cookies = await cookieJar.store.getAllCookies();
  for (const cookie of cookies) {
    if (cookie.key === WAF_TOKEN_COOKIE) {
      await cookieJar.store.removeCookie(cookie.domain, cookie.path, cookie.key);
    }
  }
  await cookieJar.setCookie(
    `${WAF_TOKEN_COOKIE}=${token}; Domain=goodreads.com; Path=/; Secure; SameSite=Lax`,
    GOODREADS_URL,
  );
};

const solveWafChallenge = async (
  client: HttpClient,
  html: string,
  domain: string,
  pageUrl?: string,
  referrer?: string,
): Promise<string> => {
  try {
    return await solveAwsWafChallenge({ client, html, domain, pageUrl, referrer });
  } catch (error) {
    if (error instanceof AccessBlockedError) throw error;
    throw new AccessBlockedError('AWS WAF challenge: could not reach the verification endpoint');
  }
};

export const fetchWithWafRecovery = async (
  client: HttpClient,
  cookieJar: CookieJar,
  url: string,
  init?: HttpRequestInit,
): Promise<HttpResponseLike> => {
  const response = await fetchWithTrustedRedirects(client, url, init);
  if (response.status !== 202) return response;

  const html = await readBodyText(response);
  if (!isAwsWafChallengePage(html)) {
    throw new AccessBlockedError(`HTTP ${response.status}`);
  }
  const targetUrl = resolveUrl(response.url, GOODREADS_URL);
  const domain = targetUrl?.hostname ?? 'www.goodreads.com';
  const referrer = getHeaderValue(init?.headers, 'referer');
  const token = await solveWafChallenge(client, html, domain, response.url, referrer);
  await saveWafToken(cookieJar, token);

  const method = (init?.method ?? 'GET').toUpperCase();
  const isGet = method === 'GET';
  if (!isGet && SIGN_IN_PATH_PATTERN.test(pathnameOf(response.url))) {
    throw new AccessBlockedError(`HTTP ${response.status}`);
  }
  const retryInit =
    isGet || response.url !== url ? (isGet ? init : { method: 'GET' as const }) : init;
  return fetchWithTrustedRedirects(client, response.url, retryInit);
};

const fetchOkPage = async (
  client: HttpClient,
  cookieJar: CookieJar,
  url: string,
  init?: HttpRequestInit,
): Promise<FetchedPage> => {
  const response = await fetchWithWafRecovery(client, cookieJar, url, init);
  if (response.status === 202 || !response.ok) {
    throw new AccessBlockedError(`HTTP ${response.status}`);
  }
  const html = await readBodyText(response);
  return { response, html, document: parseHtml(html) };
};

const hasVerificationChallenge = (url: string, document: HtmlNode): boolean => {
  const pathname = pathnameOf(url);
  if (VERIFICATION_PATH_PATTERN.test(pathname)) return true;
  if (findFirst(document, VERIFICATION_SELECTOR) !== null) return true;
  return pathname.includes('/ap/cvf') && findFirst(document, 'input[name="code"]') !== null;
};

export const hasWafChallenge = (html: string): boolean => /awswaf/i.test(html);

export const resolveUrl = (href: string, baseUrl: string): URL | null => {
  try {
    return new URL(href, baseUrl);
  } catch {
    return null;
  }
};

export const isTrustedGoodreadsUrl = (url: URL): boolean =>
  url.protocol === 'https:' && isGoodreadsDomain(url.hostname);

const computeSecFetchSite = (targetUrl: string, refererUrl: string): string => {
  const target = resolveUrl(targetUrl, GOODREADS_URL);
  const referer = resolveUrl(refererUrl, GOODREADS_URL);
  if (target === null || referer === null) return 'cross-site';
  if (target.origin === referer.origin) return 'same-origin';
  if (isGoodreadsDomain(target.hostname) && isGoodreadsDomain(referer.hostname)) {
    return 'same-site';
  }
  return 'cross-site';
};

// Keep Sec-Fetch-Site aligned with Referer so impit replaces it in Chrome's native header position.
const navigationHeaders = (
  targetUrl: string,
  refererUrl?: string,
): Record<string, string> | undefined => {
  if (refererUrl === undefined) return undefined;
  return {
    'sec-fetch-site': computeSecFetchSite(targetUrl, refererUrl),
    referer: refererUrl,
  };
};

export const sameOriginFetchHeaders = (refererUrl: string): Record<string, string> => ({
  referer: refererUrl,
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
});

const findEmailSignInUrl = (document: HtmlNode, baseUrl: string): string | null => {
  const links = findAll(document, 'a[href*="/ap/signin"]');
  for (const link of links) {
    const href = attribute(link, 'href');
    if (href === null) continue;
    const resolvedUrl = resolveUrl(href, baseUrl);
    if (
      resolvedUrl !== null &&
      isTrustedGoodreadsUrl(resolvedUrl) &&
      !resolvedUrl.searchParams.has('identityProvider')
    ) {
      return resolvedUrl.toString();
    }
  }
  return null;
};

const buildSignInFormBody = (
  form: HtmlElement,
  credentials: GoodreadsCredentials,
): URLSearchParams => {
  const formBody = new URLSearchParams();
  const inputs = findAll(form, 'input[name]');
  const hasRememberMe = inputs.some((input) => attribute(input, 'name') === 'rememberMe');

  for (const input of inputs) {
    const name = attribute(input, 'name');
    if (name === null || name === 'rememberMe') continue;
    const type = (attribute(input, 'type') ?? 'text').toLowerCase();
    if (IGNORED_INPUT_TYPES.has(type)) continue;
    if ((type === 'checkbox' || type === 'radio') && attribute(input, 'checked') === null) {
      continue;
    }
    formBody.set(name, attribute(input, 'value') ?? '');
  }

  formBody.set('email', credentials.email);
  formBody.set('password', credentials.password);
  if (hasRememberMe) formBody.set('rememberMe', 'true');

  return formBody;
};

const resolveSignInFormPage = async (
  client: HttpClient,
  cookieJar: CookieJar,
  signInPage: FetchedPage,
): Promise<FetchedPage> => {
  if (findFirst(signInPage.document, SIGN_IN_FORM_SELECTOR) !== null) return signInPage;

  const emailSignInUrl = findEmailSignInUrl(signInPage.document, signInPage.response.url);
  if (emailSignInUrl === null) {
    if (hasVerificationChallenge(signInPage.response.url, signInPage.document)) {
      throw new VerificationRequiredError();
    }
    if (hasWafChallenge(signInPage.html)) {
      throw new AccessBlockedError(`HTTP ${signInPage.response.status}`);
    }
    throw new UnexpectedPageError();
  }

  return fetchOkPage(client, cookieJar, emailSignInUrl, {
    method: 'GET',
    headers: navigationHeaders(emailSignInUrl, signInPage.response.url),
  });
};

export type SessionOptions = {
  cookieStore: CookieStore;
  createClient?: HttpClientFactory;
};

export const openSignedInSession = async ({
  cookieStore,
  createClient = createImpitClient,
}: SessionOptions): Promise<{ client: HttpClient; cookieJar: CookieJar }> => {
  const cookieJar = await cookieStore.load();
  if (cookieJar === null || (await cookieJar.getCookies(GOODREADS_URL)).length === 0) {
    throw new NotSignedInError();
  }
  return { client: createClient(cookieJar), cookieJar };
};

const isSignInRedirect = (response: HttpResponseLike, requestUrl: string): boolean => {
  const location = response.headers?.get('location') ?? null;
  const target = location === null ? null : resolveUrl(location, requestUrl);
  return target !== null && isTrustedGoodreadsUrl(target) && isSignInUrl(target.toString());
};

// Once a write is sent it may have been applied, so it is never retried and redirects are not followed.
export const sendWriteOnce = async (
  client: HttpClient,
  url: string,
  init: HttpRequestInit,
): Promise<HttpResponseLike> => {
  const response = await client.fetch(url, init).catch(() => {
    throw new WriteOutcomeUnknownError();
  });
  if (response.status === 401 || isSignInUrl(response.url)) throw new NotSignedInError();
  if (!REDIRECT_STATUSES.has(response.status)) return response;
  if (isSignInRedirect(response, url)) throw new NotSignedInError();
  throw new WriteOutcomeUnknownError();
};

const bufferResponseBody = (response: HttpResponseLike, body: string): HttpResponseLike => ({
  status: response.status,
  ok: response.ok,
  url: response.url,
  headers: response.headers,
  text: async () => body,
});

export const sendWriteWithWafRecovery = async (
  client: HttpClient,
  cookieJar: CookieJar,
  url: string,
  init: HttpRequestInit,
): Promise<HttpResponseLike> => {
  const response = await sendWriteOnce(client, url, init);
  if (response.status !== 202) return response;

  let body: string;
  try {
    body = await response.text();
  } catch {
    throw new WriteOutcomeUnknownError();
  }
  if (!isAwsWafChallengePage(body)) return bufferResponseBody(response, body);

  // A verified WAF challenge page means the edge intercepted the write; replay it once with a fresh token.
  const targetUrl = resolveUrl(response.url, GOODREADS_URL);
  const domain = targetUrl?.hostname ?? 'www.goodreads.com';
  const referrer = getHeaderValue(init.headers, 'referer');
  const token = await solveWafChallenge(client, body, domain, response.url, referrer);
  await saveWafToken(cookieJar, token);
  return sendWriteOnce(client, url, init);
};

export const readWriteBody = async (response: HttpResponseLike): Promise<string> => {
  if (response.status === 202 || !response.ok) throw new WriteOutcomeUnknownError();
  try {
    return await response.text();
  } catch {
    throw new WriteOutcomeUnknownError();
  }
};

export const openHttpLibraryReader = async (options: {
  cookieStore: CookieStore;
  createClient?: HttpClientFactory;
  retryPolicy?: Partial<RetryPolicy>;
}): Promise<LibraryPageReader> => {
  const { cookieStore, retryPolicy } = options;
  const session = await openSignedInSession(options);
  const { cookieJar } = session;

  const now = retryPolicy?.now ?? Date.now;
  const client = withRetry(session.client, {
    ...LIBRARY_RETRY_POLICY,
    ...retryPolicy,
  });
  const state: { hasSuccessfulRead: boolean; lastPageUrl?: string } = {
    hasSuccessfulRead: false,
  };

  return {
    readPage: async (pageNumber) => {
      const targetUrl = libraryUrl(pageNumber);
      const headers = navigationHeaders(targetUrl, state.lastPageUrl);
      const response = await fetchWithWafRecovery(
        client,
        cookieJar,
        targetUrl,
        headers === undefined ? { method: 'GET' } : { method: 'GET', headers },
      );
      const pathname = pathnameOf(response.url);

      if (SIGN_IN_PATH_PATTERN.test(pathname) || response.status === 401) {
        throw new NotSignedInError();
      }
      if (response.status === 429 || response.status === 503) {
        throw new TemporarilyUnavailableError(
          response.status,
          retryAfterSecondsFromResponse(response, now()),
        );
      }
      if (response.status === 202 || !response.ok) {
        throw new AccessBlockedError(`HTTP ${response.status}`);
      }

      const html = await readBodyText(response);
      const document = parseHtml(html);

      if (findFirst(document, LIBRARY_SELECTOR) !== null) {
        state.hasSuccessfulRead = true;
        state.lastPageUrl = response.url;
        return html;
      }
      if (findFirst(document, SIGN_IN_PAGE_SELECTOR) !== null) {
        throw new NotSignedInError();
      }
      throw new AccessBlockedError(`HTTP ${response.status} without library content`);
    },

    close: async () => {
      if (state.hasSuccessfulRead) {
        await cookieStore.save(cookieJar);
      }
    },
  };
};

export const signInWithCredentials = async (
  credentials: GoodreadsCredentials,
  options: {
    cookieStore: CookieStore;
    createClient?: HttpClientFactory;
  },
): Promise<boolean> => {
  const { cookieStore, createClient = createImpitClient } = options;
  const cookieJar = new CookieJar();
  const client = createClient(cookieJar);

  const signInPage = await fetchOkPage(client, cookieJar, `${GOODREADS_URL}/user/sign_in`, {
    method: 'GET',
  });
  const formPage = await resolveSignInFormPage(client, cookieJar, signInPage);
  const form = findFirst(formPage.document, SIGN_IN_FORM_SELECTOR);

  if (form === null) {
    if (hasVerificationChallenge(formPage.response.url, formPage.document)) {
      throw new VerificationRequiredError();
    }
    if (hasWafChallenge(formPage.html)) {
      throw new AccessBlockedError(`HTTP ${formPage.response.status}`);
    }
    throw new UnexpectedPageError();
  }

  const resolvedActionUrl = resolveUrl(
    attribute(form, 'action') ?? formPage.response.url,
    formPage.response.url,
  );
  if (resolvedActionUrl === null || !isTrustedGoodreadsUrl(resolvedActionUrl)) {
    throw new UnexpectedPageError();
  }
  const actionUrl = resolvedActionUrl.toString();
  const formBody = buildSignInFormBody(form, credentials);
  const postPage = await fetchOkPage(client, cookieJar, actionUrl, {
    method: 'POST',
    headers: {
      'cache-control': 'max-age=0',
      ...navigationHeaders(actionUrl, formPage.response.url),
      'content-type': 'application/x-www-form-urlencoded',
      origin: new URL(formPage.response.url).origin,
    },
    body: formBody.toString(),
  });

  if (hasVerificationChallenge(postPage.response.url, postPage.document)) {
    throw new VerificationRequiredError();
  }
  if (hasWafChallenge(postPage.html)) {
    throw new AccessBlockedError(`HTTP ${postPage.response.status}`);
  }
  if (findFirst(postPage.document, AUTH_ERROR_SELECTOR) !== null) {
    throw new InvalidCredentialsError();
  }
  if (findFirst(postPage.document, SIGNED_IN_SELECTOR) !== null) {
    await cookieStore.save(cookieJar);
    return true;
  }
  if (SIGN_IN_PATH_PATTERN.test(pathnameOf(postPage.response.url))) {
    throw new InvalidCredentialsError();
  }

  const homeUrl = `${GOODREADS_URL}/`;
  const homePage = await fetchOkPage(client, cookieJar, homeUrl, {
    method: 'GET',
    headers: navigationHeaders(homeUrl, postPage.response.url),
  });
  if (hasVerificationChallenge(homePage.response.url, homePage.document)) {
    throw new VerificationRequiredError();
  }
  if (hasWafChallenge(homePage.html)) {
    throw new AccessBlockedError(`HTTP ${homePage.response.status}`);
  }
  if (findFirst(homePage.document, SIGNED_IN_SELECTOR) !== null) {
    await cookieStore.save(cookieJar);
    return true;
  }
  throw new InvalidCredentialsError();
};

const extractShelfCsrfToken = (document: HtmlNode): string | null => {
  const metaToken = attribute(findFirst(document, CSRF_META_SELECTOR), 'content')?.trim() ?? '';
  if (metaToken.length > 0) return metaToken;

  const formToken =
    attribute(findFirst(document, ADD_TO_SHELF_TOKEN_SELECTOR), 'value')?.trim() ?? '';
  return formToken.length > 0 ? formToken : null;
};

export const moveBookToShelf = async (
  rawBookId: string,
  shelf: ReadingStatusShelf,
  options: SessionOptions,
): Promise<void> => {
  if (!BOOK_ID_PATTERN.test(rawBookId)) {
    throw new GoodreadsError('Invalid Goodreads book_id.');
  }
  const bookId = normalizeBookId(rawBookId);
  const { client, cookieJar } = await openSignedInSession(options);

  const shelfPageResponse = await fetchWithWafRecovery(client, cookieJar, TO_READ_SHELF_URL, {
    method: 'GET',
  });
  if (isSignInUrl(shelfPageResponse.url) || shelfPageResponse.status === 401) {
    throw new NotSignedInError();
  }
  if (shelfPageResponse.status === 202 || !shelfPageResponse.ok) {
    throw new AccessBlockedError(`HTTP ${shelfPageResponse.status}`);
  }

  const shelfPageHtml = await readBodyText(shelfPageResponse);
  const shelfPageDocument = parseHtml(shelfPageHtml);
  if (findFirst(shelfPageDocument, SIGNED_IN_SELECTOR) === null) {
    throw new NotSignedInError();
  }

  const csrfToken = extractShelfCsrfToken(shelfPageDocument);
  if (csrfToken === null) {
    throw new UnexpectedPageError();
  }

  const formBody = new URLSearchParams({
    utf8: '✓',
    authenticity_token: csrfToken,
    book_id: bookId,
    name: shelf,
  });

  const postResponse = await sendWriteWithWafRecovery(client, cookieJar, ADD_TO_SHELF_URL, {
    method: 'POST',
    headers: {
      ...sameOriginFetchHeaders(shelfPageResponse.url),
      accept: 'text/javascript, text/html, application/xml, text/xml, */*',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      origin: GOODREADS_URL,
      'x-csrf-token': csrfToken,
      'x-requested-with': 'XMLHttpRequest',
    },
    body: formBody.toString(),
  });

  if (postResponse.status === 404) {
    throw new GoodreadsError(`No Goodreads book found with book_id ${bookId}.`);
  }
  if (postResponse.status === 422) {
    throw new GoodreadsError(`Goodreads rejected adding book_id ${bookId} to the ${shelf} shelf.`);
  }

  const postBody = await readWriteBody(postResponse);
  if (hasWafChallenge(postBody)) {
    throw new AccessBlockedError(`HTTP ${postResponse.status}`);
  }
  if (isSignInPage(postBody)) {
    throw new NotSignedInError();
  }

  await options.cookieStore.save(cookieJar);
};

export const addBookToWantToRead = (rawBookId: string, options: SessionOptions): Promise<void> =>
  moveBookToShelf(rawBookId, 'to-read', options);
