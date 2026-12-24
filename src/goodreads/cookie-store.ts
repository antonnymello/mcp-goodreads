import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CookieJar, type SerializedCookie, type SerializedCookieJar } from 'tough-cookie';

export type BrowserCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
};

export type CookieStore = {
  load: () => Promise<CookieJar | null>;
  save: (cookieJar: CookieJar) => Promise<void>;
  clear: () => Promise<void>;
};

const GOODREADS_ROOT_DOMAIN = 'goodreads.com';

export const DEFAULT_COOKIES_PATH = join(homedir(), '.mcp-goodreads', 'cookies.json');

const isMissingFileError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as NodeJS.ErrnoException).code === 'ENOENT';

const readOptionalFile = async (filePath: string): Promise<string | null> => {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
};

const filterSerializedJar = (serialized: SerializedCookieJar): SerializedCookieJar => ({
  ...serialized,
  cookies: serialized.cookies.filter(
    (cookie) => typeof cookie.domain === 'string' && isGoodreadsDomain(cookie.domain),
  ),
});

const deserializeCookieJar = (content: string): CookieJar | null => {
  try {
    const cookieJar = CookieJar.deserializeSync(content);
    return CookieJar.deserializeSync(filterSerializedJar(cookieJar.serializeSync()));
  } catch {
    return null;
  }
};

export const isGoodreadsDomain = (domain: string): boolean => {
  const normalized = domain.trim().toLowerCase().replace(/^\./, '');
  if (normalized.length === 0 || normalized.startsWith('.')) return false;
  return normalized === GOODREADS_ROOT_DOMAIN || normalized.endsWith(`.${GOODREADS_ROOT_DOMAIN}`);
};

const toSerializedCookie = (browserCookie: BrowserCookie): SerializedCookie => {
  const trimmedDomain = browserCookie.domain.trim().toLowerCase();
  const isDomainCookie = trimmedDomain.startsWith('.');
  const domain = isDomainCookie ? trimmedDomain.slice(1) : trimmedDomain;
  const expires =
    Number.isFinite(browserCookie.expires) && browserCookie.expires >= 0
      ? new Date(browserCookie.expires * 1000).toISOString()
      : 'Infinity';

  return {
    key: browserCookie.name,
    value: browserCookie.value,
    domain,
    path: browserCookie.path || '/',
    hostOnly: !isDomainCookie,
    httpOnly: browserCookie.httpOnly,
    secure: browserCookie.secure,
    expires,
    ...(browserCookie.sameSite ? { sameSite: browserCookie.sameSite.toLowerCase() } : {}),
  };
};

export const cookieJarFromBrowserCookies = (browserCookies: BrowserCookie[]): CookieJar => {
  const serializedCookies = browserCookies
    .filter((browserCookie) => isGoodreadsDomain(browserCookie.domain))
    .map(toSerializedCookie);
  const emptyJar = new CookieJar().serializeSync();
  return CookieJar.deserializeSync({
    ...emptyJar,
    cookies: serializedCookies,
  });
};

export const createCookieStore = (filePath: string = DEFAULT_COOKIES_PATH): CookieStore => ({
  load: async () => {
    const content = await readOptionalFile(filePath);
    if (content === null) return null;
    return deserializeCookieJar(content);
  },

  save: async (cookieJar) => {
    const directory = dirname(filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);

    const filteredSerialized = filterSerializedJar(cookieJar.serializeSync());
    const tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const serialized = JSON.stringify(filteredSerialized, null, 2);
    try {
      await writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await chmod(tempPath, 0o600);
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  },

  clear: () => rm(filePath, { force: true, maxRetries: 3 }),
});
