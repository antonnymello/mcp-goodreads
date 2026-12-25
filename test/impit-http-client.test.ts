import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CookieJar } from 'tough-cookie';
import { afterEach, describe, expect, it } from 'vitest';
import type { HttpClient } from '../src/goodreads/http-client.js';
import { buildImpitOptions, createImpitClient } from '../src/goodreads/impit-http-client.js';

const closeCallbacks: Array<() => Promise<void>> = [];

const startLocalServer = async (listener: RequestListener): Promise<string> => {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closeCallbacks.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}/`;
};

const neverRespond: RequestListener = () => undefined;

afterEach(async () => {
  await Promise.all(closeCallbacks.splice(0).map((close) => close()));
});

describe('buildImpitOptions', () => {
  it('enables Chrome impersonation, HTTP/3, strict TLS and manual redirect validation', () => {
    const cookieJar = new CookieJar();

    const options = buildImpitOptions(cookieJar);

    expect(options).toEqual({
      browser: 'chrome157',
      http3: true,
      ignoreTlsErrors: false,
      followRedirects: false,
      cookieJar,
      timeout: 30_000,
    });
    expect(options.cookieJar).toBe(cookieJar);
  });
});

describe('createImpitClient', () => {
  it('sends method, headers, body and jar cookies while keeping the Chrome headers', async () => {
    const url = await startLocalServer(async (request, response) => {
      const chunks = await request.toArray();
      response.setHeader('x-answer', 'yes');
      response.setHeader('set-cookie', 'received=2');
      response.end(
        JSON.stringify({
          method: request.method,
          headers: request.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    const cookieJar = new CookieJar();
    await cookieJar.setCookie('sent=1', url);
    const client: HttpClient = createImpitClient(cookieJar);

    const response = await client.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', referer: url },
      body: '{"title":"Ficção"}',
    });

    expect(response).toMatchObject({ status: 200, ok: true, url });
    expect(response.headers?.get('x-answer')).toBe('yes');
    expect(JSON.parse(await response.text())).toMatchObject({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        referer: url,
        cookie: 'sent=1',
        'user-agent': expect.stringContaining('Chrome/157.'),
        'sec-ch-ua': expect.stringContaining('157'),
      },
      body: '{"title":"Ficção"}',
    });
    expect(await cookieJar.getCookieString(url)).toContain('received=2');
  });

  it('defaults to GET and returns redirects without following them', async () => {
    const receivedMethods: Array<string | undefined> = [];
    const url = await startLocalServer((request, response) => {
      receivedMethods.push(request.method);
      response.writeHead(302, { location: '/next' }).end();
    });

    const response = await createImpitClient(new CookieJar()).fetch(url);

    expect(response).toMatchObject({ status: 302, ok: false, url });
    expect(response.headers?.get('location')).toBe('/next');
    expect(receivedMethods).toEqual(['GET']);
  });

  it('applies the request timeout', async () => {
    const url = await startLocalServer(neverRespond);

    await expect(
      createImpitClient(new CookieJar()).fetch(url, { timeout: 100 }),
    ).rejects.toMatchObject({ name: expect.stringContaining('Timeout') });
  });

  it('aborts with the signal reason', async () => {
    const abortController = new AbortController();
    const reason = new Error('stopped by the caller');
    const url = await startLocalServer(() => abortController.abort(reason));

    await expect(
      createImpitClient(new CookieJar()).fetch(url, { signal: abortController.signal }),
    ).rejects.toBe(reason);
  });

  it('keeps navigation headers on GET navigations and strips sec-fetch-user on XHR/fetch requests', async () => {
    const url = await startLocalServer((request, response) => {
      response.end(JSON.stringify(request.headers));
    });
    const client = createImpitClient(new CookieJar());

    const navigationHeaders = JSON.parse(
      await (await client.fetch(url, { method: 'GET' })).text(),
    ) as Record<string, string>;
    expect(navigationHeaders['sec-fetch-mode']).toBe('navigate');
    expect(navigationHeaders['sec-fetch-dest']).toBe('document');
    expect(navigationHeaders['sec-fetch-user']).toBe('?1');
    expect(navigationHeaders['upgrade-insecure-requests']).toBe('1');

    const origin = new URL(url).origin;
    const xhrHeaders = JSON.parse(
      await (
        await client.fetch(url, {
          method: 'POST',
          headers: {
            'sec-fetch-site': 'same-origin',
            'sec-fetch-mode': 'cors',
            'sec-fetch-dest': 'empty',
            origin,
            referer: url,
          },
          body: 'book_id=456',
        })
      ).text(),
    ) as Record<string, string>;
    expect(xhrHeaders['sec-fetch-site']).toBe('same-origin');
    expect(xhrHeaders['sec-fetch-mode']).toBe('cors');
    expect(xhrHeaders['sec-fetch-dest']).toBe('empty');
    expect(xhrHeaders.origin).toBe(origin);
    expect(xhrHeaders.referer).toBe(url);
    expect(xhrHeaders['sec-fetch-user']).toBeUndefined();
    expect(xhrHeaders['upgrade-insecure-requests']).toBeUndefined();
    expect(xhrHeaders.priority).toBeUndefined();
  });
});
