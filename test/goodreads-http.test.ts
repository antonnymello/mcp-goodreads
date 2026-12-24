import type { RequestInit } from 'impit';
import { CookieJar } from 'tough-cookie';
import { describe, expect, it, vi } from 'vitest';
import type { CookieStore } from '../src/goodreads/cookie-store.js';
import {
  AccessBlockedError,
  InvalidCredentialsError,
  NotSignedInError,
  UnexpectedPageError,
  UnreachableError,
  VerificationRequiredError,
} from '../src/goodreads/errors.js';
import {
  buildImpitOptions,
  GOODREADS_URL,
  type HttpClient,
  type HttpResponseLike,
  libraryUrl,
  openHttpLibraryReader,
  signInWithCredentials,
} from '../src/goodreads/goodreads-http.js';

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

describe('buildImpitOptions', () => {
  it('enables Chrome impersonation, HTTP/3, strict TLS and manual redirect validation', () => {
    const cookieJar = new CookieJar();
    const options = buildImpitOptions(cookieJar);

    expect(options).toMatchObject({
      browser: 'chrome157',
      http3: true,
      ignoreTlsErrors: false,
      followRedirects: false,
      cookieJar,
    });
    expect(options.headers).toBeUndefined();
  });
});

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

  it.each([202, 403, 503])('throws AccessBlockedError on HTTP %i', async (status) => {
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
    const requests: Array<{ url: string; init?: RequestInit }> = [];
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
    const requests: Array<{ url: string; init?: RequestInit }> = [];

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
