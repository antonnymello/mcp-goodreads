import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CookieJar } from 'tough-cookie';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type BrowserCookie,
  cookieJarFromBrowserCookies,
  createCookieStore,
  isGoodreadsDomain,
} from '../src/goodreads/cookie-store.js';

const temporaryDirectories: string[] = [];

const createTempDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-goodreads-cookies-'));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('isGoodreadsDomain', () => {
  it.each([
    ['goodreads.com', true],
    ['.goodreads.com', true],
    ['www.goodreads.com', true],
    ['.www.goodreads.com', true],
    ['SUB.GOODREADS.COM', true],
    ['notgoodreads.com', false],
    ['evil.notgoodreads.com', false],
    ['goodreads.com.evil.test', false],
    ['google.com', false],
    ['amazon.com', false],
    ['..goodreads.com', false],
    ['', false],
  ])('returns %s for domain %s', (domain, expected) => {
    expect(isGoodreadsDomain(domain)).toBe(expected);
  });
});

describe('cookieJarFromBrowserCookies', () => {
  it('filters third-party cookies and preserves domain, host-only, session and future cookies', () => {
    const futureExpirySeconds = Math.floor(Date.now() / 1000) + 86_400;
    const browserCookies: BrowserCookie[] = [
      {
        name: 'session_domain',
        value: 'domain-token',
        domain: '.goodreads.com',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
      {
        name: 'host_persistent',
        value: 'host-token',
        domain: 'www.goodreads.com',
        path: '/',
        expires: futureExpirySeconds,
        httpOnly: false,
        secure: true,
        sameSite: 'Strict',
      },
      {
        name: 'google_sid',
        value: 'drop-me',
        domain: '.google.com',
        path: '/',
        expires: futureExpirySeconds,
        httpOnly: true,
        secure: true,
      },
      {
        name: 'amazon_sid',
        value: 'drop-me',
        domain: '.amazon.com',
        path: '/',
        expires: futureExpirySeconds,
        httpOnly: true,
        secure: true,
      },
      {
        name: 'lookalike',
        value: 'drop-me',
        domain: 'notgoodreads.com',
        path: '/',
        expires: futureExpirySeconds,
        httpOnly: true,
        secure: true,
      },
    ];

    const cookieJar = cookieJarFromBrowserCookies(browserCookies);
    const wwwCookieHeader = cookieJar.getCookieStringSync('https://www.goodreads.com/review/list');
    const apexCookieHeader = cookieJar.getCookieStringSync('https://goodreads.com/review/list');

    expect(wwwCookieHeader).toContain('session_domain=domain-token');
    expect(wwwCookieHeader).toContain('host_persistent=host-token');
    expect(wwwCookieHeader).not.toContain('google_sid');
    expect(wwwCookieHeader).not.toContain('amazon_sid');
    expect(wwwCookieHeader).not.toContain('lookalike');

    expect(apexCookieHeader).toContain('session_domain=domain-token');
    expect(apexCookieHeader).not.toContain('host_persistent=host-token');

    const roundTripped = CookieJar.deserializeSync(JSON.stringify(cookieJar.serializeSync()));
    const roundTrippedHeader = roundTripped.getCookieStringSync(
      'https://www.goodreads.com/review/list',
    );
    expect(roundTrippedHeader).toContain('session_domain=domain-token');
    expect(roundTrippedHeader).toContain('host_persistent=host-token');

    const storedCookies = roundTripped.getCookiesSync('https://www.goodreads.com/review/list');
    const domainCookie = storedCookies.find((cookie) => cookie.key === 'session_domain');
    const hostCookie = storedCookies.find((cookie) => cookie.key === 'host_persistent');

    expect(domainCookie).toMatchObject({
      domain: 'goodreads.com',
      hostOnly: false,
      httpOnly: true,
      secure: true,
      expires: 'Infinity',
    });
    expect(hostCookie).toMatchObject({
      domain: 'www.goodreads.com',
      hostOnly: true,
      httpOnly: false,
      secure: true,
    });
    expect(hostCookie?.expires).toBeInstanceOf(Date);
  });

  it('treats expires=0 as an expired cookie rather than a session cookie', () => {
    const cookieJar = cookieJarFromBrowserCookies([
      {
        name: 'expired_epoch',
        value: 'old',
        domain: '.goodreads.com',
        path: '/',
        expires: 0,
        httpOnly: true,
        secure: true,
      },
    ]);

    expect(cookieJar.getCookieStringSync('https://www.goodreads.com/review/list')).toBe('');
  });
});

describe('createCookieStore', () => {
  it('returns null when the cookie file does not exist', async () => {
    const directory = await createTempDirectory();
    const store = createCookieStore(join(directory, 'nested', 'cookies.json'));

    expect(await store.load()).toBeNull();
  });

  it('returns null when the cookie file has invalid JSON or corrupted structure', async () => {
    const directory = await createTempDirectory();
    const filePath = join(directory, 'cookies.json');
    const store = createCookieStore(filePath);

    await writeFile(filePath, '{not valid json', 'utf8');
    expect(await store.load()).toBeNull();

    await writeFile(filePath, JSON.stringify({ unexpected: true }), 'utf8');
    expect(await store.load()).toBeNull();
  });

  it('saves and loads cookies with 0700 directory and 0600 file permissions, then clears', async () => {
    const directory = await createTempDirectory();
    const storeDirectory = join(directory, 'session');
    const filePath = join(storeDirectory, 'cookies.json');
    const store = createCookieStore(filePath);
    const futureExpirySeconds = Math.floor(Date.now() / 1000) + 3_600;

    const originalJar = cookieJarFromBrowserCookies([
      {
        name: 'gr_session',
        value: 'token-abc',
        domain: '.goodreads.com',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
      },
      {
        name: 'gr_host',
        value: 'host-xyz',
        domain: 'www.goodreads.com',
        path: '/',
        expires: futureExpirySeconds,
        httpOnly: true,
        secure: true,
      },
    ]);

    await store.save(originalJar);

    const directoryStats = await stat(storeDirectory);
    const fileStats = await stat(filePath);
    expect(directoryStats.mode & 0o777).toBe(0o700);
    expect(fileStats.mode & 0o777).toBe(0o600);

    const loadedJar = await store.load();
    expect(loadedJar).not.toBeNull();
    const header = loadedJar?.getCookieStringSync('https://www.goodreads.com/review/list');
    expect(header).toContain('gr_session=token-abc');
    expect(header).toContain('gr_host=host-xyz');

    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it('drops non-Goodreads cookies when saving a CookieJar from HTTP redirects', async () => {
    const directory = await createTempDirectory();
    const filePath = join(directory, 'cookies.json');
    const store = createCookieStore(filePath);
    const jar = new CookieJar();
    await jar.setCookie(
      'gr_sid=keep; Domain=goodreads.com; Path=/; Secure',
      'https://www.goodreads.com',
    );
    await jar.setCookie(
      'amz_sid=drop; Domain=amazon.com; Path=/; Secure',
      'https://www.amazon.com',
    );

    await store.save(jar);
    const loadedJar = await store.load();

    expect(loadedJar?.getCookieStringSync('https://www.goodreads.com')).toContain('gr_sid=keep');
    expect(loadedJar?.getCookieStringSync('https://www.amazon.com')).toBe('');
  });

  it('drops non-Goodreads cookies even when loading an externally modified cookies file', async () => {
    const directory = await createTempDirectory();
    const filePath = join(directory, 'cookies.json');
    const store = createCookieStore(filePath);
    const jar = new CookieJar();
    await jar.setCookie(
      'gr_sid=keep; Domain=goodreads.com; Path=/; Secure',
      'https://www.goodreads.com',
    );
    await jar.setCookie(
      'amz_sid=drop; Domain=amazon.com; Path=/; Secure',
      'https://www.amazon.com',
    );
    await writeFile(filePath, JSON.stringify(jar.serializeSync()), 'utf8');

    const loadedJar = await store.load();

    expect(loadedJar?.getCookieStringSync('https://www.goodreads.com')).toContain('gr_sid=keep');
    expect(loadedJar?.getCookieStringSync('https://www.amazon.com')).toBe('');
  });
});
