import { Impit, type ImpitOptions } from 'impit';
import type { CookieJar } from 'tough-cookie';
import type { HttpClientFactory } from './http-client.js';

// Pinned so the user agent stays equal to DEFAULT_USER_AGENT in aws-waf.ts.
const IMPIT_BROWSER = 'chrome157';
const REQUEST_TIMEOUT_MS = 30_000;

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
    fetch: (url, init) => impit.fetch(url, init),
  };
};
