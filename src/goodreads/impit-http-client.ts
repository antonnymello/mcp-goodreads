import { Impit, type ImpitOptions } from 'impit';
import type { CookieJar } from 'tough-cookie';
import type { HttpClientFactory, HttpRequestInit } from './http-client.js';

// Pinned so the user agent stays equal to DEFAULT_USER_AGENT in aws-waf.ts.
const IMPIT_BROWSER = 'chrome157';
const REQUEST_TIMEOUT_MS = 30_000;
const NAVIGATION_ONLY_HEADERS = [
  'sec-fetch-user',
  'upgrade-insecure-requests',
  'priority',
] as const;

const findHeaderValue = (
  headers: Record<string, string>,
  targetName: string,
): string | undefined => {
  const lowerTarget = targetName.toLowerCase();
  return Object.entries(headers).find(([name]) => name.toLowerCase() === lowerTarget)?.[1];
};

const isNonNavigationRequest = (headers: Record<string, string> | undefined): boolean => {
  if (headers === undefined) return false;
  const fetchMode = findHeaderValue(headers, 'sec-fetch-mode')?.toLowerCase();
  if (fetchMode !== undefined && fetchMode !== 'navigate') return true;
  const fetchDest = findHeaderValue(headers, 'sec-fetch-dest')?.toLowerCase();
  return fetchDest !== undefined && fetchDest !== 'document';
};

// Impit injects navigation defaults (Sec-Fetch-User, Upgrade-Insecure-Requests, Priority) on every request;
// empty-string overrides strip them from XHR/fetch/Server Action calls without affecting navigations.
const normalizeImpitInit = (init: HttpRequestInit | undefined): HttpRequestInit | undefined => {
  if (init === undefined || !isNonNavigationRequest(init.headers)) return init;

  const existingHeaders = init.headers ?? {};
  const strippedNavigationHeaders = Object.fromEntries(
    NAVIGATION_ONLY_HEADERS.filter(
      (headerName) => findHeaderValue(existingHeaders, headerName) === undefined,
    ).map((headerName) => [headerName, '']),
  );

  if (Object.keys(strippedNavigationHeaders).length === 0) return init;
  return {
    ...init,
    headers: { ...existingHeaders, ...strippedNavigationHeaders },
  };
};

export const buildImpitOptions = (cookieJar: CookieJar): ImpitOptions => ({
  browser: IMPIT_BROWSER,
  http3: true,
  ignoreTlsErrors: false,
  cookieJar,
  followRedirects: false,
  timeout: REQUEST_TIMEOUT_MS,
});

export const createImpitClient: HttpClientFactory = (cookieJar) => {
  const impit = new Impit(buildImpitOptions(cookieJar));
  return {
    fetch: (url, init) => impit.fetch(url, normalizeImpitInit(init)),
  };
};
