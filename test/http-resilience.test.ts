import { describe, expect, it, vi } from 'vitest';
import type { HttpClient, HttpResponseLike } from '../src/goodreads/goodreads-http.js';
import {
  createConcurrencyLimiter,
  parseRetryAfterMs,
  retryAfterSecondsFromResponse,
  withRetry,
} from '../src/goodreads/http-resilience.js';

const createResponse = (status: number, retryAfter?: string): HttpResponseLike => ({
  status,
  ok: status >= 200 && status < 300,
  url: 'https://www.goodreads.com/book/show/1',
  headers: new Headers(retryAfter === undefined ? undefined : { 'retry-after': retryAfter }),
  text: async () => '',
});

describe('parseRetryAfterMs', () => {
  const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);

  it('parses non-negative integer seconds', () => {
    expect(parseRetryAfterMs('5', nowMs)).toBe(5_000);
    expect(parseRetryAfterMs('  12  ', nowMs)).toBe(12_000);
    expect(parseRetryAfterMs('0', nowMs)).toBe(0);
  });

  it('parses future and past HTTP-date values', () => {
    const futureDate = new Date(nowMs + 7_500).toUTCString();
    const pastDate = new Date(nowMs - 5_000).toUTCString();

    expect(parseRetryAfterMs(futureDate, nowMs)).toBe(7_000);
    expect(parseRetryAfterMs(pastDate, nowMs)).toBe(0);
  });

  it('returns null for missing, empty, negative or invalid values', () => {
    expect(parseRetryAfterMs(null, nowMs)).toBeNull();
    expect(parseRetryAfterMs(undefined, nowMs)).toBeNull();
    expect(parseRetryAfterMs('', nowMs)).toBeNull();
    expect(parseRetryAfterMs('   ', nowMs)).toBeNull();
    expect(parseRetryAfterMs('-5', nowMs)).toBeNull();
    expect(parseRetryAfterMs('not-a-date', nowMs)).toBeNull();
    expect(parseRetryAfterMs('foo 1', nowMs)).toBeNull();
  });
});

describe('retryAfterSecondsFromResponse', () => {
  it('rounds milliseconds up to seconds and returns null when absent', () => {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const futureDate = new Date(nowMs + 4_200).toUTCString();

    expect(retryAfterSecondsFromResponse(createResponse(429, '15'), nowMs)).toBe(15);
    expect(retryAfterSecondsFromResponse(createResponse(503, futureDate), nowMs)).toBe(4);
    expect(retryAfterSecondsFromResponse(createResponse(503), nowMs)).toBeNull();
  });
});

describe('withRetry', () => {
  it('returns immediately on first-attempt success without sleeping', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchMock = vi.fn<HttpClient['fetch']>(async () => createResponse(200));
    const client = withRetry(
      { fetch: fetchMock },
      { maxRetries: 2, baseDelayMs: 1_000, maxRetryAfterMs: 10_000, sleep },
    );

    const response = await client.fetch('https://www.goodreads.com/book/show/1', { method: 'GET' });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries GET requests on 429 and 503 using exponential backoff with jitter', async () => {
    const delays: number[] = [];
    const responses = [createResponse(429), createResponse(503), createResponse(200)];
    const fetchMock = vi.fn<HttpClient['fetch']>(
      async () => responses.shift() ?? createResponse(500),
    );
    const client = withRetry(
      { fetch: fetchMock },
      {
        maxRetries: 2,
        baseDelayMs: 1_000,
        maxRetryAfterMs: 10_000,
        random: () => 0.5,
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
        },
      },
    );

    const response = await client.fetch('https://www.goodreads.com/book/show/1', { method: 'GET' });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // baseDelay * 2^attempt * (0.5 + 0.5 * 0.5) => 750ms, 1500ms
    expect(delays).toEqual([750, 1_500]);
  });

  it('respects Retry-After within maxRetryAfterMs plus 0..250ms jitter', async () => {
    const delays: number[] = [];
    const responses = [createResponse(429, '3'), createResponse(200)];
    const fetchMock = vi.fn<HttpClient['fetch']>(
      async () => responses.shift() ?? createResponse(500),
    );
    const client = withRetry(
      { fetch: fetchMock },
      {
        maxRetries: 2,
        baseDelayMs: 1_000,
        maxRetryAfterMs: 10_000,
        random: () => 0.4,
        sleep: async (milliseconds) => {
          delays.push(milliseconds);
        },
      },
    );

    const response = await client.fetch('https://www.goodreads.com/book/show/1');

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([3_100]);
  });

  it('returns immediately without sleeping when Retry-After exceeds maxRetryAfterMs', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchMock = vi.fn<HttpClient['fetch']>(async () => createResponse(429, '30'));
    const client = withRetry(
      { fetch: fetchMock },
      { maxRetries: 2, baseDelayMs: 1_000, maxRetryAfterMs: 10_000, sleep },
    );

    const response = await client.fetch('https://www.goodreads.com/book/show/1');

    expect(response.status).toBe(429);
    expect(response.headers?.get('retry-after')).toBe('30');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([202, 403, 404])('does not retry on HTTP %i', async (status) => {
    const sleep = vi.fn(async () => undefined);
    const fetchMock = vi.fn<HttpClient['fetch']>(async () => createResponse(status));
    const client = withRetry(
      { fetch: fetchMock },
      { maxRetries: 2, baseDelayMs: 1_000, maxRetryAfterMs: 10_000, sleep },
    );

    const response = await client.fetch('https://www.goodreads.com/book/show/1');

    expect(response.status).toBe(status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never retries non-GET requests such as POST even on 429 or 503', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchMock = vi.fn<HttpClient['fetch']>(async () => createResponse(503));
    const client = withRetry(
      { fetch: fetchMock },
      { maxRetries: 2, baseDelayMs: 1_000, maxRetryAfterMs: 10_000, sleep },
    );

    const response = await client.fetch('https://www.goodreads.com/shelf/add_to_shelf', {
      method: 'POST',
      body: 'book_id=1',
    });

    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never retries network or timeout errors', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchMock = vi.fn<HttpClient['fetch']>(async () => {
      throw new Error('ECONNRESET');
    });
    const client = withRetry(
      { fetch: fetchMock },
      { maxRetries: 2, baseDelayMs: 1_000, maxRetryAfterMs: 10_000, sleep },
    );

    await expect(client.fetch('https://www.goodreads.com/book/show/1')).rejects.toThrow(
      'ECONNRESET',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops retrying without sleeping when delay would reach or exceed the deadline and caps timeout', async () => {
    let currentTime = 1_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      currentTime += milliseconds;
    });
    const seenTimeouts: Array<number | null | undefined> = [];
    const fetchMock = vi.fn<HttpClient['fetch']>(async (_url, init) => {
      seenTimeouts.push(init?.timeout);
      currentTime += 1_500;
      return createResponse(503);
    });
    const client = withRetry(
      { fetch: fetchMock },
      {
        maxRetries: 3,
        baseDelayMs: 1_000,
        maxRetryAfterMs: 10_000,
        deadlineMs: 3_000,
        now: () => currentTime,
        random: () => 0,
        sleep,
      },
    );

    const response = await client.fetch('https://www.goodreads.com/book/show/1');

    expect(response.status).toBe(503);
    // Attempt 0: remaining=3000 -> fetch takes 1500 (now=2500), delay=500 -> sleeps to 3000.
    // Attempt 1: remaining=1000 -> fetch takes 1500 (now=4500 >= deadlineAt=4000) -> no sleep.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seenTimeouts).toEqual([3_000, 1_000]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe('createConcurrencyLimiter', () => {
  it('enforces maximum concurrency in FIFO order and releases slots on failure', async () => {
    const limit = createConcurrencyLimiter(2);
    const startOrder: number[] = [];
    let active = 0;
    let peakActive = 0;

    const resolvers: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

    const tasks = [1, 2, 3, 4, 5].map((id) =>
      limit(async () => {
        startOrder.push(id);
        active += 1;
        peakActive = Math.max(peakActive, active);
        try {
          await new Promise<void>((resolve, reject) => {
            resolvers[id - 1] = { resolve, reject };
          });
          return id;
        } finally {
          active -= 1;
        }
      }),
    );

    await Promise.resolve();
    expect(startOrder).toEqual([1, 2]);
    expect(active).toBe(2);

    // Reject task 1 to confirm slot release on error and FIFO handoff to task 3.
    resolvers[0]?.reject(new Error('boom'));
    await expect(tasks[0]).rejects.toThrow('boom');
    await Promise.resolve();
    expect(startOrder).toEqual([1, 2, 3]);

    resolvers[1]?.resolve();
    await expect(tasks[1]).resolves.toBe(2);
    await Promise.resolve();
    expect(startOrder).toEqual([1, 2, 3, 4]);

    resolvers[2]?.resolve();
    await expect(tasks[2]).resolves.toBe(3);
    await Promise.resolve();
    expect(startOrder).toEqual([1, 2, 3, 4, 5]);

    resolvers[3]?.resolve();
    resolvers[4]?.resolve();
    await expect(tasks[3]).resolves.toBe(4);
    await expect(tasks[4]).resolves.toBe(5);
    expect(peakActive).toBe(2);
  });
});
