import type { CookieJar } from 'tough-cookie';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type HttpHeadersLike = { get: (name: string) => string | null };

export type HttpRequestInit = {
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
  signal?: AbortSignal;
};

export type HttpResponseLike = {
  status: number;
  ok: boolean;
  url: string;
  headers?: HttpHeadersLike;
  text: () => Promise<string>;
};

export type HttpClient = {
  fetch: (url: string, init?: HttpRequestInit) => Promise<HttpResponseLike>;
};

export type HttpClientFactory = (cookieJar: CookieJar) => HttpClient;
