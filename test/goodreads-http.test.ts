import { CookieJar } from 'tough-cookie';
import { describe, expect, it, vi } from 'vitest';
import type { CookieStore } from '../src/goodreads/cookie-store.js';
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
} from '../src/goodreads/errors.js';
import {
  addBookToWantToRead,
  GOODREADS_URL,
  libraryUrl,
  moveBookToShelf,
  openHttpLibraryReader,
  signInWithCredentials,
} from '../src/goodreads/goodreads-http.js';
import type {
  HttpClient,
  HttpRequestInit,
  HttpResponseLike,
} from '../src/goodreads/http-client.js';

type MockResponseInput = {
  status?: number;
  url: string;
  body?: string;
  location?: string;
};

const createResponse = ({
  status = 200,
  url,
  body = '',
  location,
}: MockResponseInput): HttpResponseLike => ({
  status,
  ok: status >= 200 && status < 300,
  url,
  headers: new Headers(location === undefined ? undefined : { location }),
  text: async () => body,
});

const createMemoryCookieStore = (initialJar: CookieJar | null = null) => {
  const savedJars: CookieJar[] = [];
  const store: CookieStore = {
    load: vi.fn(async () => initialJar),
    save: vi.fn(async (cookieJar: CookieJar) => {
      savedJars.push(cookieJar);
    }),
    clear: vi.fn(async () => undefined),
  };
  return { store, savedJars };
};

const createSignedInCookieJar = async (): Promise<CookieJar> => {
  const cookieJar = new CookieJar();
  await cookieJar.setCookie(
    'session_id=invented-session; Domain=goodreads.com; Path=/; Secure; HttpOnly',
    GOODREADS_URL,
  );
  return cookieJar;
};

const SIGN_IN_LANDING_HTML = `
  <html>
    <body>
      <a href="/ap/signin?openid.assoc_handle=amzn_goodreads_web_na&amp;identityProvider=Amazon">Amazon</a>
      <a href="/ap/signin?openid.assoc_handle=amzn_goodreads_web_na&amp;identityProvider=Apple">Apple</a>
      <a href="/ap/signin?openid.assoc_handle=amzn_goodreads_web_na&amp;identityProvider=Google">Google</a>
      <a href="/ap/signin?openid.assoc_handle=amzn_goodreads_web_na&amp;openid.mode=checkid_setup">Sign in with email</a>
    </body>
  </html>
`;

const EMAIL_FORM_HTML = `
  <html>
    <body>
      <form name="signIn" method="post" action="https://www.goodreads.com/ap/signin/session-42">
        <input type="hidden" name="appActionToken" value="tok-abc" />
        <input type="hidden" name="appAction" value="SIGNIN" />
        <input type="hidden" name="siteState" value="state-1" />
        <input type="hidden" name="openid.return_to" value="https://www.goodreads.com/" />
        <input type="hidden" name="prevRID" value="rid-9" />
        <input type="hidden" name="workflowState" value="wf-7" />
        <input type="hidden" name="anti-csrftoken-a2z" value="csrf-55" />
        <input type="hidden" name="create" value="0" />
        <input type="hidden" name="kmsiWeblabTreatment" value="T1" />
        <input type="email" name="email" value="" />
        <input type="password" name="password" value="" />
        <input type="checkbox" name="rememberMe" value="true" />
        <input type="submit" name="signInSubmit" value="Sign in" />
        <input type="button" name="ignoredButton" value="Click" />
        <input type="image" name="ignoredImage" value="Go" />
        <input type="reset" name="ignoredReset" value="Reset" />
      </form>
    </body>
  </html>
`;

const SIGNED_IN_HTML = `
  <html>
    <body>
      <a href="/review/list/12345?ref=nav_mybooks">My Books</a>
    </body>
  </html>
`;

const LIBRARY_HTML = `
  <html>
    <body>
      <table id="books"><tbody></tbody></table>
    </body>
  </html>
`;

const WAF_ENDPOINT = 'https://abc.def.sa-east-1.token.awswaf.com/abc/def/ghi';
const WAF_CHALLENGE_HTML = `
  <html>
    <head>
      <script>
        window.gokuProps = { "key": "invented-key" };
      </script>
      <script src="${WAF_ENDPOINT}/challenge.js"></script>
    </head>
  </html>
`;
const WAF_CHALLENGE_SCRIPT = `
  var config = {
    'apiVersion': function() { return '20261224'; },
    'networkBandwidthSizes': function() { return '1024,10240,102400,1048576'; }
  };
`;

describe('libraryUrl', () => {
  it('builds the expected Goodreads library table URL for a given page', () => {
    expect(libraryUrl(3)).toBe(
      'https://www.goodreads.com/review/list?shelf=%23ALL%23&view=table&sort=date_added&order=d&per_page=100&page=3',
    );
  });
});

describe('openHttpLibraryReader', () => {
  it('throws NotSignedInError when no cookie jar exists', async () => {
    const { store } = createMemoryCookieStore(null);

    await expect(openHttpLibraryReader({ cookieStore: store })).rejects.toThrow(NotSignedInError);
  });

  it('throws NotSignedInError when the cookie jar has no Goodreads cookies', async () => {
    const emptyJar = new CookieJar();
    const { store } = createMemoryCookieStore(emptyJar);

    await expect(openHttpLibraryReader({ cookieStore: store })).rejects.toThrow(NotSignedInError);
  });

  it('fetches library pages with GET and saves cookies on close after a successful read', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store, savedJars } = createMemoryCookieStore(cookieJar);
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
      createResponse({ url, body: LIBRARY_HTML }),
    );

    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({ fetch: fetchMock }),
    });

    const html = await reader.readPage(1);
    expect(html).toBe(LIBRARY_HTML);
    expect(fetchMock).toHaveBeenCalledWith(libraryUrl(1), { method: 'GET' });

    await reader.readPage(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, libraryUrl(2), {
      method: 'GET',
      headers: {
        'sec-fetch-site': 'same-origin',
        referer: libraryUrl(1),
      },
    });

    await reader.close();
    expect(store.save).toHaveBeenCalledOnce();
    expect(savedJars[0]).toBe(cookieJar);
  });

  it.each([
    'https://www.goodreads.com/user/sign_in',
    'https://www.goodreads.com/ap/signin?openid.mode=checkid_setup',
  ])(
    'throws NotSignedInError when redirected to %s and does not save cookies',
    async (redirectedUrl) => {
      const cookieJar = await createSignedInCookieJar();
      const { store } = createMemoryCookieStore(cookieJar);
      const reader = await openHttpLibraryReader({
        cookieStore: store,
        createClient: () => ({
          fetch: async () => createResponse({ url: redirectedUrl, body: '<html>Sign in</html>' }),
        }),
      });

      await expect(reader.readPage(1)).rejects.toThrow(NotSignedInError);
      await reader.close();
      expect(store.save).not.toHaveBeenCalled();
    },
  );

  it('throws NotSignedInError on HTTP 401', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async (url) => createResponse({ status: 401, url }),
      }),
    });

    await expect(reader.readPage(1)).rejects.toThrow(NotSignedInError);
    await reader.close();
    expect(store.save).not.toHaveBeenCalled();
  });

  it('solves an AWS WAF challenge, saves aws-waf-token and retries the library page', async () => {
    const cookieJar = await createSignedInCookieJar();
    await cookieJar.setCookie(
      'aws-waf-token=stale-token; Domain=www.goodreads.com; Path=/; Secure; SameSite=Lax',
      GOODREADS_URL,
    );
    const { store, savedJars } = createMemoryCookieStore(cookieJar);
    let libraryRequests = 0;
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url, init) => {
      if (url === libraryUrl(1)) {
        libraryRequests += 1;
        return libraryRequests === 1
          ? createResponse({ status: 202, url, body: WAF_CHALLENGE_HTML })
          : createResponse({ url, body: LIBRARY_HTML });
      }
      if (url === `${WAF_ENDPOINT}/challenge.js`) {
        return createResponse({ url, body: WAF_CHALLENGE_SCRIPT });
      }
      if (url === `${WAF_ENDPOINT}/inputs?client=browser&v=20261224`) {
        return createResponse({
          url,
          body: JSON.stringify({
            challenge: { input: 'invented-challenge', region: 'sa-east-1' },
            challenge_type: 'ha9faaffd31b4d5ede2a2e19d2d7fd525f66fee61911511960dcbb52d3c48ce25',
            difficulty: 3,
          }),
        });
      }
      if (url === `${WAF_ENDPOINT}/mp_verify?region=sa-east-1`) {
        expect(init?.method).toBe('POST');
        return createResponse({
          url,
          body: JSON.stringify({ token: 'solved-token', inputs: null }),
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({ fetch: fetchMock }),
    });

    expect(await reader.readPage(1)).toBe(LIBRARY_HTML);
    expect(libraryRequests).toBe(2);
    await reader.close();
    expect(store.save).toHaveBeenCalledOnce();
    const savedHeader = savedJars[0]?.getCookieStringSync(libraryUrl(1));
    expect(savedHeader).toContain('aws-waf-token=solved-token');
    expect(savedHeader).not.toContain('aws-waf-token=stale-token');
    const savedWafCookies = savedJars[0]
      ?.getCookiesSync(libraryUrl(1))
      .filter((cookie) => cookie.key === 'aws-waf-token');
    expect(savedWafCookies).toHaveLength(1);
  });

  it.each([202, 403])('throws AccessBlockedError on HTTP %i', async (status) => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async (url) => createResponse({ status, url }),
      }),
    });

    await expect(reader.readPage(1)).rejects.toThrow(AccessBlockedError);
    await reader.close();
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each([429, 503])(
    'retries HTTP %i up to 3 attempts and throws TemporarilyUnavailableError without suggesting login',
    async (status) => {
      const cookieJar = await createSignedInCookieJar();
      const { store } = createMemoryCookieStore(cookieJar);
      const fetchMock = vi.fn<HttpClient['fetch']>(async (url) => ({
        ...createResponse({ status, url }),
        headers: new Headers({ 'retry-after': '5' }),
      }));
      const reader = await openHttpLibraryReader({
        cookieStore: store,
        createClient: () => ({ fetch: fetchMock }),
        retryPolicy: { sleep: async () => undefined, random: () => 0 },
      });

      await expect(reader.readPage(1)).rejects.toThrow(TemporarilyUnavailableError);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      try {
        await reader.readPage(1);
      } catch (error) {
        expect(error).toBeInstanceOf(TemporarilyUnavailableError);
        expect((error as TemporarilyUnavailableError).status).toBe(status);
        expect((error as TemporarilyUnavailableError).retryAfterSeconds).toBe(5);
        expect((error as Error).message).not.toContain('goodreads_login');
      }

      await reader.close();
      expect(store.save).not.toHaveBeenCalled();
    },
  );

  it('recovers when a 429 or 503 library read succeeds on retry', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const responses = [
      createResponse({ status: 429, url: libraryUrl(1) }),
      createResponse({ status: 503, url: libraryUrl(1) }),
      createResponse({ status: 200, url: libraryUrl(1), body: LIBRARY_HTML }),
    ];
    const fetchMock = vi.fn<HttpClient['fetch']>(
      async () => responses.shift() ?? createResponse({ status: 500, url: libraryUrl(1) }),
    );
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({ fetch: fetchMock }),
      retryPolicy: { sleep: async () => undefined, random: () => 0 },
    });

    expect(await reader.readPage(1)).toBe(LIBRARY_HTML);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await reader.close();
    expect(store.save).toHaveBeenCalledOnce();
  });

  it('throws NotSignedInError when HTTP 200 contains a sign-in page', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async (url) => createResponse({ status: 200, url, body: SIGN_IN_LANDING_HTML }),
      }),
    });

    await expect(reader.readPage(1)).rejects.toThrow(NotSignedInError);
    await reader.close();
    expect(store.save).not.toHaveBeenCalled();
  });

  it('throws AccessBlockedError when HTTP 200 has neither library nor sign-in content', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async (url) =>
          createResponse({ status: 200, url, body: '<html><body>Challenge</body></html>' }),
      }),
    });

    await expect(reader.readPage(1)).rejects.toThrow(AccessBlockedError);
    await reader.close();
    expect(store.save).not.toHaveBeenCalled();
  });

  it('throws UnreachableError when fetch fails and does not save cookies on close', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async () => {
          throw new Error('socket hang up');
        },
      }),
    });

    await expect(reader.readPage(1)).rejects.toThrow(UnreachableError);
    await reader.close();
    expect(store.save).not.toHaveBeenCalled();
  });

  it('follows trusted HTTPS Goodreads redirects and refuses HTTP downgrades or external hosts', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);

    const trustedReader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async (url) => {
          if (url === libraryUrl(1)) {
            return createResponse({
              status: 302,
              url,
              location: '/review/list/42?shelf=%23ALL%23&view=table',
            });
          }
          return createResponse({ url, body: LIBRARY_HTML });
        },
      }),
    });
    expect(await trustedReader.readPage(1)).toBe(LIBRARY_HTML);

    for (const unsafeLocation of [
      'http://www.goodreads.com/review/list',
      'https://attacker.example.test/steal',
    ]) {
      const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
        createResponse({ status: 302, url, location: unsafeLocation }),
      );
      const unsafeReader = await openHttpLibraryReader({
        cookieStore: store,
        createClient: () => ({ fetch: fetchMock }),
      });

      await expect(unsafeReader.readPage(1)).rejects.toThrow(UnexpectedPageError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });
});

describe('signInWithCredentials', () => {
  const credentials = {
    email: 'reader@example.test',
    password: 'invented-secret-password',
  };

  it('completes the full email sign-in flow and saves the cookie jar', async () => {
    const { store, savedJars } = createMemoryCookieStore();
    const requests: Array<{ url: string; init?: HttpRequestInit }> = [];
    const emailFormUrl =
      'https://www.goodreads.com/ap/signin?openid.assoc_handle=amzn_goodreads_web_na&openid.mode=checkid_setup';

    const result = await signInWithCredentials(credentials, {
      cookieStore: store,
      createClient: (cookieJar) => ({
        fetch: async (url, init) => {
          requests.push({ url, init });
          if (url === `${GOODREADS_URL}/user/sign_in`) {
            return createResponse({ url, body: SIGN_IN_LANDING_HTML });
          }
          if (url === emailFormUrl) {
            return createResponse({ url, body: EMAIL_FORM_HTML });
          }
          if (url === 'https://www.goodreads.com/ap/signin/session-42') {
            await cookieJar.setCookie('session_id=signed-in; Domain=goodreads.com; Path=/', url);
            return createResponse({ url: `${GOODREADS_URL}/`, body: SIGNED_IN_HTML });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }),
    });

    expect(result).toBe(true);
    expect(store.save).toHaveBeenCalledOnce();
    expect(savedJars[0]?.getCookieStringSync(GOODREADS_URL)).toContain('session_id=signed-in');

    expect(requests).toHaveLength(3);
    expect(requests[1]).toEqual({
      url: emailFormUrl,
      init: {
        method: 'GET',
        headers: {
          'sec-fetch-site': 'same-origin',
          referer: `${GOODREADS_URL}/user/sign_in`,
        },
      },
    });

    const postRequest = requests[2];
    expect(postRequest?.url).toBe('https://www.goodreads.com/ap/signin/session-42');
    expect(postRequest?.init?.method).toBe('POST');
    expect(postRequest?.init?.headers).toEqual({
      'cache-control': 'max-age=0',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/x-www-form-urlencoded',
      origin: GOODREADS_URL,
      referer: emailFormUrl,
    });

    const sentParams = new URLSearchParams(String(postRequest?.init?.body));
    expect(sentParams.get('appActionToken')).toBe('tok-abc');
    expect(sentParams.get('appAction')).toBe('SIGNIN');
    expect(sentParams.get('siteState')).toBe('state-1');
    expect(sentParams.get('openid.return_to')).toBe('https://www.goodreads.com/');
    expect(sentParams.get('prevRID')).toBe('rid-9');
    expect(sentParams.get('workflowState')).toBe('wf-7');
    expect(sentParams.get('anti-csrftoken-a2z')).toBe('csrf-55');
    expect(sentParams.get('create')).toBe('0');
    expect(sentParams.get('kmsiWeblabTreatment')).toBe('T1');
    expect(sentParams.get('email')).toBe(credentials.email);
    expect(sentParams.get('password')).toBe(credentials.password);
    expect(sentParams.get('rememberMe')).toBe('true');
    expect(sentParams.has('signInSubmit')).toBe(false);
    expect(sentParams.has('ignoredButton')).toBe(false);
    expect(sentParams.has('ignoredImage')).toBe(false);
    expect(sentParams.has('ignoredReset')).toBe(false);
  });

  it('confirms sign-in via GET / when the POST returns an intermediate page', async () => {
    const { store } = createMemoryCookieStore();
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) => {
      if (url === `${GOODREADS_URL}/user/sign_in`) {
        return createResponse({ url, body: EMAIL_FORM_HTML });
      }
      if (url === 'https://www.goodreads.com/ap/signin/session-42') {
        return createResponse({
          url: `${GOODREADS_URL}/welcome`,
          body: '<html><body>Redirecting...</body></html>',
        });
      }
      if (url === `${GOODREADS_URL}/`) {
        return createResponse({ url, body: SIGNED_IN_HTML });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await signInWithCredentials(credentials, {
      cookieStore: store,
      createClient: () => ({ fetch: fetchMock }),
    });

    expect(result).toBe(true);
    expect(store.save).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(`${GOODREADS_URL}/`, {
      method: 'GET',
      headers: {
        'sec-fetch-site': 'same-origin',
        referer: `${GOODREADS_URL}/welcome`,
      },
    });
  });

  it('solves a WAF challenge reached after the sign-in POST redirect and retries with GET', async () => {
    const { store, savedJars } = createMemoryCookieStore();
    let signInPostCount = 0;
    let homeGetCount = 0;
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url, init) => {
      if (url === `${GOODREADS_URL}/user/sign_in`) {
        return createResponse({ url, body: EMAIL_FORM_HTML });
      }
      if (url === 'https://www.goodreads.com/ap/signin/session-42') {
        signInPostCount += 1;
        return createResponse({ status: 302, url, location: '/' });
      }
      if (url === `${GOODREADS_URL}/`) {
        homeGetCount += 1;
        expect(init?.method).toBe('GET');
        return homeGetCount === 1
          ? createResponse({ status: 202, url, body: WAF_CHALLENGE_HTML })
          : createResponse({ url, body: SIGNED_IN_HTML });
      }
      if (url === `${WAF_ENDPOINT}/challenge.js`) {
        return createResponse({ url, body: WAF_CHALLENGE_SCRIPT });
      }
      if (url === `${WAF_ENDPOINT}/inputs?client=browser&v=20261224`) {
        return createResponse({
          url,
          body: JSON.stringify({
            challenge: { input: 'invented-challenge', region: 'sa-east-1' },
            challenge_type: 'ha9faaffd31b4d5ede2a2e19d2d7fd525f66fee61911511960dcbb52d3c48ce25',
            difficulty: 3,
          }),
        });
      }
      if (url === `${WAF_ENDPOINT}/mp_verify?region=sa-east-1`) {
        return createResponse({
          url,
          body: JSON.stringify({ token: 'solved-token', inputs: null }),
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await signInWithCredentials(credentials, {
      cookieStore: store,
      createClient: () => ({ fetch: fetchMock }),
    });

    expect(result).toBe(true);
    expect(signInPostCount).toBe(1);
    expect(homeGetCount).toBe(2);
    expect(store.save).toHaveBeenCalledOnce();
    const savedHeader = savedJars[0]?.getCookieStringSync(GOODREADS_URL);
    expect(savedHeader).toContain('aws-waf-token=solved-token');
  });

  it('throws AccessBlockedError when WAF recovery throws unexpectedly during a 202 challenge', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const challengeHtml =
      '<html><script>window.gokuProps={"key":"k","iv":"v","context":"c"};</script><script src="https://abc.token.awswaf.com/abc/def/challenge.js"></script></html>';
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async (url) => {
          if (url.includes('token.awswaf.com')) {
            throw new Error('WAF endpoint failed');
          }
          return createResponse({ status: 202, url, body: challengeHtml });
        },
      }),
    });

    await expect(reader.readPage(1)).rejects.toThrow(AccessBlockedError);
    await reader.close();
    expect(store.save).not.toHaveBeenCalled();
  });

  it('throws InvalidCredentialsError without leaking credentials when auth error box is returned', async () => {
    const { store } = createMemoryCookieStore();
    const action = () =>
      signInWithCredentials(credentials, {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url) => {
            if (url === `${GOODREADS_URL}/user/sign_in`) {
              return createResponse({ url, body: EMAIL_FORM_HTML });
            }
            return createResponse({
              url: 'https://www.goodreads.com/ap/signin',
              body: '<html><body><div id="auth-error-message-box">Incorrect password</div></body></html>',
            });
          },
        }),
      });

    await expect(action()).rejects.toThrow(InvalidCredentialsError);
    try {
      await action();
    } catch (error) {
      expect((error as Error).message).not.toContain(credentials.email);
      expect((error as Error).message).not.toContain(credentials.password);
    }
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each([
    [
      'CVF URL',
      'https://www.goodreads.com/ap/cvf/request',
      '<html><body><input name="code" /></body></html>',
    ],
    [
      'MFA URL',
      'https://www.goodreads.com/ap/mfa',
      '<html><body><form id="auth-mfa-form"><input name="otpCode" /></form></body></html>',
    ],
    [
      'CAPTCHA image',
      'https://www.goodreads.com/ap/signin',
      '<html><body><img id="auth-captcha-image" src="/captcha.png" /></body></html>',
    ],
    [
      'CVF captcha input',
      'https://www.goodreads.com/ap/signin',
      '<html><body><input name="cvf_captcha_input" /></body></html>',
    ],
    [
      'CVF page content',
      'https://www.goodreads.com/ap/signin',
      '<html><body><div id="cvf-page-content">Verify</div></body></html>',
    ],
  ])('throws VerificationRequiredError on %s', async (_label, responseUrl, responseBody) => {
    const { store } = createMemoryCookieStore();

    await expect(
      signInWithCredentials(credentials, {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url) => {
            if (url === `${GOODREADS_URL}/user/sign_in`) {
              return createResponse({ url, body: EMAIL_FORM_HTML });
            }
            return createResponse({ url: responseUrl, body: responseBody });
          },
        }),
      }),
    ).rejects.toThrow(VerificationRequiredError);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('throws AccessBlockedError when POST returns an HTTP 200 AWS WAF challenge', async () => {
    const { store } = createMemoryCookieStore();

    await expect(
      signInWithCredentials(credentials, {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url) => {
            if (url === `${GOODREADS_URL}/user/sign_in`) {
              return createResponse({ url, body: EMAIL_FORM_HTML });
            }
            return createResponse({
              status: 200,
              url: 'https://www.goodreads.com/ap/signin/session-42',
              body: '<html><script src="https://token.awswaf.com/challenge.js"></script></html>',
            });
          },
        }),
      }),
    ).rejects.toThrow(AccessBlockedError);
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each([202, 403])('throws AccessBlockedError on HTTP %i', async (status) => {
    const { store } = createMemoryCookieStore();

    await expect(
      signInWithCredentials(credentials, {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url) => createResponse({ status, url }),
        }),
      }),
    ).rejects.toThrow(AccessBlockedError);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('throws UnreachableError on network error', async () => {
    const { store } = createMemoryCookieStore();

    await expect(
      signInWithCredentials(credentials, {
        cookieStore: store,
        createClient: () => ({
          fetch: async () => {
            throw new Error('ECONNRESET');
          },
        }),
      }),
    ).rejects.toThrow(UnreachableError);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('rejects a sign-in form whose action points outside HTTPS Goodreads', async () => {
    const { store } = createMemoryCookieStore();
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
      createResponse({
        url,
        body: `
          <html>
            <body>
              <form name="signIn" method="post" action="https://attacker.example.test/ap/signin">
                <input type="email" name="email" />
                <input type="password" name="password" />
              </form>
            </body>
          </html>
        `,
      }),
    );

    await expect(
      signInWithCredentials(credentials, {
        cookieStore: store,
        createClient: () => ({ fetch: fetchMock }),
      }),
    ).rejects.toThrow(UnexpectedPageError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('follows a 302 redirect after POST as GET without body and refuses 307/308 POST redirects', async () => {
    const { store } = createMemoryCookieStore();
    const requests: Array<{ url: string; init?: HttpRequestInit }> = [];

    const result = await signInWithCredentials(credentials, {
      cookieStore: store,
      createClient: () => ({
        fetch: async (url, init) => {
          requests.push({ url, init });
          if (url === `${GOODREADS_URL}/user/sign_in`) {
            return createResponse({ url, body: EMAIL_FORM_HTML });
          }
          if (url === 'https://www.goodreads.com/ap/signin/session-42') {
            return createResponse({ status: 302, url, location: '/' });
          }
          if (url === `${GOODREADS_URL}/`) {
            return createResponse({ url, body: SIGNED_IN_HTML });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }),
    });

    expect(result).toBe(true);
    expect(requests[2]).toEqual({
      url: `${GOODREADS_URL}/`,
      init: {
        method: 'GET',
        headers: {
          'sec-fetch-site': 'same-origin',
          referer: `${GOODREADS_URL}/user/sign_in`,
        },
      },
    });

    for (const status of [307, 308]) {
      const fetchMock = vi.fn<HttpClient['fetch']>(async (url) => {
        if (url === `${GOODREADS_URL}/user/sign_in`) {
          return createResponse({ url, body: EMAIL_FORM_HTML });
        }
        return createResponse({
          status,
          url,
          location: 'https://www.goodreads.com/ap/signin/again',
        });
      });

      await expect(
        signInWithCredentials(credentials, {
          cookieStore: store,
          createClient: () => ({ fetch: fetchMock }),
        }),
      ).rejects.toThrow(UnexpectedPageError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  it('throws UnexpectedPageError when the sign-in page has neither a form nor an email link', async () => {
    const { store } = createMemoryCookieStore();

    await expect(
      signInWithCredentials(credentials, {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url) =>
            createResponse({ url, body: '<html><body><p>Something else</p></body></html>' }),
        }),
      }),
    ).rejects.toThrow(UnexpectedPageError);
  });
});

describe('addBookToWantToRead', () => {
  const TO_READ_SHELF_URL = `${GOODREADS_URL}/shelf/show/to-read`;
  const ADD_TO_SHELF_URL = `${GOODREADS_URL}/shelf/add_to_shelf`;

  const TO_READ_META_CSRF_HTML = `
    <html>
      <head>
        <meta name="csrf-token" content="meta-csrf-123" />
      </head>
      <body>
        <a href="/review/list/12345?ref=nav_mybooks">My Books</a>
      </body>
    </html>
  `;

  const TO_READ_FORM_CSRF_HTML = `
    <html>
      <head>
        <meta name="csrf-token" content="   " />
      </head>
      <body>
        <a href="/review/list/12345?ref=nav_mybooks">My Books</a>
        <form action="/shelf/add_to_shelf" method="post">
          <input type="hidden" name="authenticity_token" value="form-csrf-789" />
        </form>
      </body>
    </html>
  `;

  it('loads the to-read shelf CSRF token, posts to add_to_shelf and saves cookies', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store, savedJars } = createMemoryCookieStore(cookieJar);
    const requests: Array<{ url: string; init?: HttpRequestInit }> = [];

    await addBookToWantToRead('456', {
      cookieStore: store,
      createClient: () => ({
        fetch: async (url, init) => {
          requests.push({ url, init });
          if (url === TO_READ_SHELF_URL) {
            return createResponse({ url, body: TO_READ_META_CSRF_HTML });
          }
          if (url === ADD_TO_SHELF_URL) {
            return createResponse({ status: 200, url, body: '{"status":"ok"}' });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }),
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual({ url: TO_READ_SHELF_URL, init: { method: 'GET' } });

    const postRequest = requests[1];
    expect(postRequest?.url).toBe(ADD_TO_SHELF_URL);
    expect(postRequest?.init?.method).toBe('POST');
    expect(postRequest?.init?.headers).toEqual({
      accept: 'text/javascript, text/html, application/xml, text/xml, */*',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      origin: GOODREADS_URL,
      referer: TO_READ_SHELF_URL,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'x-csrf-token': 'meta-csrf-123',
      'x-requested-with': 'XMLHttpRequest',
    });

    const sentParams = new URLSearchParams(String(postRequest?.init?.body));
    expect(sentParams.get('utf8')).toBe('✓');
    expect(sentParams.get('authenticity_token')).toBe('meta-csrf-123');
    expect(sentParams.get('book_id')).toBe('456');
    expect(sentParams.get('name')).toBe('to-read');

    expect(store.save).toHaveBeenCalledOnce();
    expect(savedJars[0]).toBe(cookieJar);
  });

  it('falls back to the authenticity_token input in the add_to_shelf form', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const requests: Array<{ url: string; init?: HttpRequestInit }> = [];

    await addBookToWantToRead('789', {
      cookieStore: store,
      createClient: () => ({
        fetch: async (url, init) => {
          requests.push({ url, init });
          if (url === TO_READ_SHELF_URL) {
            return createResponse({ url, body: TO_READ_FORM_CSRF_HTML });
          }
          if (url === ADD_TO_SHELF_URL) {
            return createResponse({ status: 200, url });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }),
    });

    const postRequest = requests[1];
    expect(postRequest?.init?.headers).toMatchObject({ 'x-csrf-token': 'form-csrf-789' });
    const sentParams = new URLSearchParams(String(postRequest?.init?.body));
    expect(sentParams.get('authenticity_token')).toBe('form-csrf-789');
    expect(sentParams.get('book_id')).toBe('789');
    expect(store.save).toHaveBeenCalledOnce();
  });

  it.each(['', 'abc', '456-book', ' 456 '])(
    'throws GoodreadsError for invalid bookId %j without making HTTP requests',
    async (invalidBookId) => {
      const cookieJar = await createSignedInCookieJar();
      const { store } = createMemoryCookieStore(cookieJar);
      const createClient = vi.fn();

      await expect(
        addBookToWantToRead(invalidBookId, { cookieStore: store, createClient }),
      ).rejects.toThrow(new GoodreadsError('Invalid Goodreads book_id.'));

      expect(store.load).not.toHaveBeenCalled();
      expect(createClient).not.toHaveBeenCalled();
      expect(store.save).not.toHaveBeenCalled();
    },
  );

  it('throws NotSignedInError when no cookie jar or no Goodreads cookies exist', async () => {
    const createClient = vi.fn();
    const { store: missingStore } = createMemoryCookieStore(null);
    await expect(
      addBookToWantToRead('456', { cookieStore: missingStore, createClient }),
    ).rejects.toThrow(NotSignedInError);

    const { store: emptyStore } = createMemoryCookieStore(new CookieJar());
    await expect(
      addBookToWantToRead('456', { cookieStore: emptyStore, createClient }),
    ).rejects.toThrow(NotSignedInError);

    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    'https://www.goodreads.com/user/sign_in',
    'https://www.goodreads.com/ap/signin?openid.mode=checkid_setup',
  ])('throws NotSignedInError when GET redirects to %s', async (redirectedUrl) => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);

    await expect(
      addBookToWantToRead('456', {
        cookieStore: store,
        createClient: () => ({
          fetch: async () => createResponse({ url: redirectedUrl, body: '<html>Sign in</html>' }),
        }),
      }),
    ).rejects.toThrow(NotSignedInError);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('throws NotSignedInError when GET returns HTTP 401 or lacks SIGNED_IN_SELECTOR', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store: unauthorizedStore } = createMemoryCookieStore(cookieJar);
    await expect(
      addBookToWantToRead('456', {
        cookieStore: unauthorizedStore,
        createClient: () => ({
          fetch: async (url) => createResponse({ status: 401, url }),
        }),
      }),
    ).rejects.toThrow(NotSignedInError);

    const { store: signedOutStore } = createMemoryCookieStore(cookieJar);
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
      createResponse({
        url,
        body: '<html><head><meta name="csrf-token" content="tok" /></head><body>Guest</body></html>',
      }),
    );
    await expect(
      addBookToWantToRead('456', {
        cookieStore: signedOutStore,
        createClient: () => ({ fetch: fetchMock }),
      }),
    ).rejects.toThrow(NotSignedInError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signedOutStore.save).not.toHaveBeenCalled();
  });

  it('throws NotSignedInError when POST returns HTTP 401 or redirects to sign-in', async () => {
    const cookieJar = await createSignedInCookieJar();

    for (const postResponse of [
      createResponse({ status: 401, url: ADD_TO_SHELF_URL }),
      createResponse({ url: 'https://www.goodreads.com/user/sign_in' }),
      createResponse({ status: 302, url: ADD_TO_SHELF_URL, location: '/user/sign_in' }),
    ]) {
      const { store } = createMemoryCookieStore(cookieJar);
      await expect(
        addBookToWantToRead('456', {
          cookieStore: store,
          createClient: () => ({
            fetch: async (url) =>
              url === TO_READ_SHELF_URL
                ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
                : postResponse,
          }),
        }),
      ).rejects.toThrow(NotSignedInError);
      expect(store.save).not.toHaveBeenCalled();
    }
  });

  it('throws UnexpectedPageError when the shelf page has no CSRF token', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
      createResponse({ url, body: SIGNED_IN_HTML }),
    );

    await expect(
      addBookToWantToRead('456', {
        cookieStore: store,
        createClient: () => ({ fetch: fetchMock }),
      }),
    ).rejects.toThrow(UnexpectedPageError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('throws GoodreadsError on HTTP 404 and HTTP 422 from POST', async () => {
    const cookieJar = await createSignedInCookieJar();

    const { store: notFoundStore } = createMemoryCookieStore(cookieJar);
    await expect(
      addBookToWantToRead('456', {
        cookieStore: notFoundStore,
        createClient: () => ({
          fetch: async (url) =>
            url === TO_READ_SHELF_URL
              ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
              : createResponse({ status: 404, url }),
        }),
      }),
    ).rejects.toThrow(new GoodreadsError('No Goodreads book found with book_id 456.'));
    expect(notFoundStore.save).not.toHaveBeenCalled();

    const { store: rejectedStore } = createMemoryCookieStore(cookieJar);
    await expect(
      addBookToWantToRead('456', {
        cookieStore: rejectedStore,
        createClient: () => ({
          fetch: async (url) =>
            url === TO_READ_SHELF_URL
              ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
              : createResponse({ status: 422, url }),
        }),
      }),
    ).rejects.toThrow(
      new GoodreadsError('Goodreads rejected adding book_id 456 to the to-read shelf.'),
    );
    expect(rejectedStore.save).not.toHaveBeenCalled();
  });

  it.each([403, 429, 500, 503])(
    'blocks on HTTP %i from GET and reports an unknown outcome from POST without retrying',
    async (status) => {
      const cookieJar = await createSignedInCookieJar();

      const { store: getStore } = createMemoryCookieStore(cookieJar);
      await expect(
        addBookToWantToRead('456', {
          cookieStore: getStore,
          createClient: () => ({
            fetch: async (url) => createResponse({ status, url, body: WAF_CHALLENGE_HTML }),
          }),
        }),
      ).rejects.toThrow(AccessBlockedError);
      expect(getStore.save).not.toHaveBeenCalled();

      const { store: postStore } = createMemoryCookieStore(cookieJar);
      const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
        url === TO_READ_SHELF_URL
          ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
          : createResponse({ status, url, body: WAF_CHALLENGE_HTML }),
      );
      await expect(
        addBookToWantToRead('456', {
          cookieStore: postStore,
          createClient: () => ({ fetch: fetchMock }),
        }),
      ).rejects.toThrow(WriteOutcomeUnknownError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(postStore.save).not.toHaveBeenCalled();
    },
  );

  it('blocks on HTTP 202 from GET and treats a 202 POST that is not a WAF challenge as unknown', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store: getStore } = createMemoryCookieStore(cookieJar);
    await expect(
      addBookToWantToRead('456', {
        cookieStore: getStore,
        createClient: () => ({
          fetch: async (url) => createResponse({ status: 202, url, body: 'busy' }),
        }),
      }),
    ).rejects.toThrow(AccessBlockedError);

    const { store: postStore } = createMemoryCookieStore(cookieJar);
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
      url === TO_READ_SHELF_URL
        ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
        : createResponse({ status: 202, url, body: 'busy' }),
    );
    await expect(
      addBookToWantToRead('456', {
        cookieStore: postStore,
        createClient: () => ({ fetch: fetchMock }),
      }),
    ).rejects.toThrow(WriteOutcomeUnknownError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(postStore.save).not.toHaveBeenCalled();
  });

  it('solves an AWS WAF challenge on POST, saves the token and replays the same write once', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store, savedJars } = createMemoryCookieStore(cookieJar);
    const postRequests: HttpRequestInit[] = [];
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url, init) => {
      if (url === TO_READ_SHELF_URL) {
        return createResponse({ url, body: TO_READ_META_CSRF_HTML });
      }
      if (url === ADD_TO_SHELF_URL) {
        postRequests.push(init ?? {});
        return postRequests.length === 1
          ? createResponse({ status: 202, url, body: WAF_CHALLENGE_HTML })
          : createResponse({ status: 200, url, body: '{"status":"ok"}' });
      }
      if (url === `${WAF_ENDPOINT}/challenge.js`) {
        return createResponse({ url, body: WAF_CHALLENGE_SCRIPT });
      }
      if (url === `${WAF_ENDPOINT}/inputs?client=browser&v=20261224`) {
        return createResponse({
          url,
          body: JSON.stringify({
            challenge: { input: 'invented-challenge', region: 'sa-east-1' },
            challenge_type: 'ha9faaffd31b4d5ede2a2e19d2d7fd525f66fee61911511960dcbb52d3c48ce25',
            difficulty: 3,
          }),
        });
      }
      if (url === `${WAF_ENDPOINT}/mp_verify?region=sa-east-1`) {
        return createResponse({
          url,
          body: JSON.stringify({ token: 'solved-token', inputs: null }),
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await addBookToWantToRead('456', {
      cookieStore: store,
      createClient: () => ({ fetch: fetchMock }),
    });

    expect(postRequests).toHaveLength(2);
    expect(postRequests[1]).toEqual(postRequests[0]);
    const savedHeader = savedJars[0]?.getCookieStringSync(ADD_TO_SHELF_URL);
    expect(savedHeader).toContain('aws-waf-token=solved-token');
    expect(store.save).toHaveBeenCalledOnce();
  });

  it('throws UnreachableError on network error', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);

    await expect(
      addBookToWantToRead('456', {
        cookieStore: store,
        createClient: () => ({
          fetch: async () => {
            throw new Error('ECONNRESET');
          },
        }),
      }),
    ).rejects.toThrow(UnreachableError);
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each([
    [302, 'https://attacker.example.test/steal'],
    [302, 'http://www.goodreads.com/shelf/add_to_shelf'],
    [307, 'https://www.goodreads.com/shelf/add_to_shelf'],
  ])(
    'reports an unknown outcome on unexpected POST redirect (%i -> %s) without saving cookies',
    async (status, location) => {
      const cookieJar = await createSignedInCookieJar();
      const { store } = createMemoryCookieStore(cookieJar);
      const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
        url === TO_READ_SHELF_URL
          ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
          : createResponse({ status, url, location }),
      );

      await expect(
        addBookToWantToRead('456', {
          cookieStore: store,
          createClient: () => ({ fetch: fetchMock }),
        }),
      ).rejects.toThrow(WriteOutcomeUnknownError);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(store.save).not.toHaveBeenCalled();
    },
  );

  it('rejects HTTP 200 POST responses containing a sign-in page or AWS WAF challenge', async () => {
    const cookieJar = await createSignedInCookieJar();
    const { store } = createMemoryCookieStore(cookieJar);

    await expect(
      addBookToWantToRead('456', {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url) =>
            url === TO_READ_SHELF_URL
              ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
              : createResponse({ status: 200, url, body: SIGN_IN_LANDING_HTML }),
        }),
      }),
    ).rejects.toThrow(NotSignedInError);

    await expect(
      addBookToWantToRead('456', {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url) =>
            url === TO_READ_SHELF_URL
              ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
              : createResponse({
                  status: 200,
                  url,
                  body: '<html><script src="https://token.awswaf.com/challenge.js"></script></html>',
                }),
        }),
      }),
    ).rejects.toThrow(AccessBlockedError);

    expect(store.save).not.toHaveBeenCalled();
  });

  it.each(['currently-reading', 'read'] as const)('moves a book to %s', async (shelf) => {
    const { store } = createMemoryCookieStore(await createSignedInCookieJar());
    const fetchMock = vi.fn<HttpClient['fetch']>(async (url) =>
      createResponse({ url, body: url === TO_READ_SHELF_URL ? TO_READ_META_CSRF_HTML : '{}' }),
    );

    await moveBookToShelf('0456', shelf, {
      cookieStore: store,
      createClient: () => ({ fetch: fetchMock }),
    });

    const sentParams = new URLSearchParams(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(sentParams.get('book_id')).toBe('456');
    expect(sentParams.get('name')).toBe(shelf);
  });

  it('reports an unknown outcome when the POST or its body fails, without leaking the token', async () => {
    const failures: HttpClient['fetch'][] = [
      async () => {
        throw new Error('timeout meta-csrf-123');
      },
      async (url) => ({
        ...createResponse({ url }),
        text: async () => {
          throw new Error('reset meta-csrf-123');
        },
      }),
    ];
    for (const failure of failures) {
      const { store } = createMemoryCookieStore(await createSignedInCookieJar());
      const error = await moveBookToShelf('456', 'read', {
        cookieStore: store,
        createClient: () => ({
          fetch: async (url, init) =>
            url === TO_READ_SHELF_URL
              ? createResponse({ url, body: TO_READ_META_CSRF_HTML })
              : failure(url, init),
        }),
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(WriteOutcomeUnknownError);
      expect(String(error)).not.toContain('meta-csrf-123');
      expect(store.save).not.toHaveBeenCalled();
    }
  });

  it('sends coherent XHR/CORS headers without sec-fetch-user on add_to_shelf POST and navigation headers on library GETs', async () => {
    const headerKeysLower = (headers: HttpRequestInit['headers']): string[] =>
      Object.keys(headers ?? {}).map((name) => name.toLowerCase());

    const { store } = createMemoryCookieStore(await createSignedInCookieJar());
    const shelfCalls: Array<{ url: string; init?: HttpRequestInit }> = [];
    await moveBookToShelf('456', 'currently-reading', {
      cookieStore: store,
      createClient: () => ({
        fetch: async (url, init) => {
          shelfCalls.push({ url, init });
          return createResponse({
            url,
            body: url === TO_READ_SHELF_URL ? TO_READ_META_CSRF_HTML : '{}',
          });
        },
      }),
    });

    const [shelfGet, shelfPost] = shelfCalls;
    expect(shelfGet?.init?.method).toBe('GET');
    expect(headerKeysLower(shelfGet?.init?.headers)).not.toContain('x-requested-with');
    expect(shelfPost?.init?.method).toBe('POST');
    expect(shelfPost?.init?.headers).toMatchObject({
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      origin: GOODREADS_URL,
      referer: TO_READ_SHELF_URL,
      'x-requested-with': 'XMLHttpRequest',
    });
    expect(headerKeysLower(shelfPost?.init?.headers)).not.toContain('sec-fetch-user');
    expect(headerKeysLower(shelfPost?.init?.headers)).not.toContain('upgrade-insecure-requests');
    expect(new URL(shelfPost?.init?.headers?.referer ?? '').origin).toBe(
      shelfPost?.init?.headers?.origin,
    );

    const libraryCalls: Array<{ url: string; init?: HttpRequestInit }> = [];
    const reader = await openHttpLibraryReader({
      cookieStore: store,
      createClient: () => ({
        fetch: async (url, init) => {
          libraryCalls.push({ url, init });
          return createResponse({ url, body: LIBRARY_HTML });
        },
      }),
    });
    await reader.readPage(1);
    await reader.readPage(2);
    await reader.close();

    expect(libraryCalls[0]?.init?.method).toBe('GET');
    expect(headerKeysLower(libraryCalls[0]?.init?.headers)).not.toContain('x-requested-with');
    expect(libraryCalls[1]?.init?.headers).toEqual({
      'sec-fetch-site': 'same-origin',
      referer: libraryUrl(1),
    });
    expect(headerKeysLower(libraryCalls[1]?.init?.headers)).not.toContain('origin');
  });
});
