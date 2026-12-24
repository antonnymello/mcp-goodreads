import type { RequestInit } from 'impit';
import type { HttpClient, HttpResponseLike } from './goodreads-http.js';

const RETRYABLE_STATUSES = new Set([429, 503]);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RETRY_AFTER_JITTER_MAX_MS = 250;
const POSITIVE_INTEGER_PATTERN = /^\d+$/;
const HTTP_DATE_PREFIX_PATTERN = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)/i;
const HTTP_DATE_TIME_PATTERN = /\b\d{2}:\d{2}:\d{2}\b/;

export type RetryPolicy = {
  maxRetries: number;
  baseDelayMs: number;
  maxRetryAfterMs: number;
  requestTimeoutMs?: number;
  deadlineMs?: number;
  deadlineAt?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
};

export const parseRetryAfterMs = (
  headerValue: string | null | undefined,
  nowMs: number,
): number | null => {
  if (headerValue === null || headerValue === undefined) return null;
  const trimmed = headerValue.trim();
  if (trimmed === '') return null;

  if (POSITIVE_INTEGER_PATTERN.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * 1_000 : null;
  }

  // RFC 9110 HTTP-dates always begin with a weekday and carry HH:MM:SS; guards V8 Date.parse quirks like "foo 1".
  if (!HTTP_DATE_PREFIX_PATTERN.test(trimmed) || !HTTP_DATE_TIME_PATTERN.test(trimmed)) {
    return null;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return null;
  return Math.max(0, parsedMs - nowMs);
};

export const retryAfterSecondsFromResponse = (
  response: HttpResponseLike,
  nowMs: number = Date.now(),
): number | null => {
  const retryAfterMs = parseRetryAfterMs(response.headers?.get('retry-after'), nowMs);
  if (retryAfterMs === null) return null;
  return Math.ceil(retryAfterMs / 1_000);
};

const defaultSleep = (milliseconds: number, signal?: AbortSignal): Promise<void> => {
  if (signal === undefined) {
    return new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    });
  }

  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'),
    );
  }

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);

    signal.addEventListener('abort', onAbort, { once: true });
  });
};

const resolveRequestInit = (
  init: RequestInit | undefined,
  policy: RetryPolicy,
  effectiveDeadlineAt: number | undefined,
  now: () => number,
): RequestInit | undefined => {
  if (effectiveDeadlineAt === undefined) {
    if (policy.requestTimeoutMs !== undefined && init?.timeout === undefined) {
      return { ...init, timeout: policy.requestTimeoutMs };
    }
    return init;
  }

  const remainingMs = effectiveDeadlineAt - now();
  if (remainingMs <= 0) {
    throw new Error('Request deadline exceeded');
  }

  const defaultTimeout = policy.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const baseTimeout =
    typeof init?.timeout === 'number' ? Math.min(init.timeout, defaultTimeout) : defaultTimeout;
  const timeout = Math.min(baseTimeout, remainingMs);

  return { ...init, timeout };
};

const computeRetryDelayMs = (
  response: HttpResponseLike,
  attempt: number,
  policy: RetryPolicy,
  nowMs: number,
  random: () => number,
): number | null => {
  const retryAfterMs = parseRetryAfterMs(response.headers?.get('retry-after'), nowMs);
  if (retryAfterMs !== null) {
    if (retryAfterMs > policy.maxRetryAfterMs) return null;
    return retryAfterMs + Math.floor(random() * RETRY_AFTER_JITTER_MAX_MS);
  }

  const jitterMultiplier = 0.5 + random() * 0.5;
  return Math.round(policy.baseDelayMs * 2 ** attempt * jitterMultiplier);
};

export const withRetry = (client: HttpClient, policy: RetryPolicy): HttpClient => {
  const { maxRetries, now = Date.now, random = Math.random, sleep: customSleep } = policy;

  return {
    fetch: async (url, init) => {
      const effectiveDeadlineAt =
        policy.deadlineAt ??
        (policy.deadlineMs === undefined ? undefined : now() + policy.deadlineMs);

      const method = (init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') {
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
        }
        const requestInit = resolveRequestInit(init, policy, effectiveDeadlineAt, now);
        return client.fetch(url, requestInit);
      }

      const maximumAttempts = Math.max(0, Math.floor(maxRetries));

      for (let attempt = 0; attempt <= maximumAttempts; attempt += 1) {
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
        }

        const requestInit = resolveRequestInit(init, policy, effectiveDeadlineAt, now);
        const response = await client.fetch(url, requestInit);

        if (!RETRYABLE_STATUSES.has(response.status) || attempt === maximumAttempts) {
          return response;
        }

        const currentTime = now();
        const delayMs = computeRetryDelayMs(response, attempt, policy, currentTime, random);
        if (delayMs === null) return response;
        if (effectiveDeadlineAt !== undefined && currentTime + delayMs >= effectiveDeadlineAt) {
          return response;
        }
        if (init?.signal?.aborted) return response;

        if (customSleep !== undefined) {
          await customSleep(delayMs);
        } else {
          await defaultSleep(delayMs, init?.signal);
        }

        if (init?.signal?.aborted) return response;
        if (effectiveDeadlineAt !== undefined && effectiveDeadlineAt - now() <= 0) {
          return response;
        }
      }

      throw new Error('Retry loop exited unexpectedly');
    },
  };
};

export const createConcurrencyLimiter = (
  maximumConcurrent: number,
): (<Result>(run: () => Promise<Result>) => Promise<Result>) => {
  if (!Number.isInteger(maximumConcurrent) || maximumConcurrent < 1) {
    throw new RangeError('maximumConcurrent must be a positive integer.');
  }

  let activeCount = 0;
  const waitingQueue: Array<() => void> = [];

  const acquireSlot = async (): Promise<void> => {
    if (activeCount < maximumConcurrent) {
      activeCount += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waitingQueue.push(resolve);
    });
  };

  const releaseSlot = (): void => {
    const nextResolver = waitingQueue.shift();
    if (nextResolver !== undefined) {
      nextResolver();
      return;
    }
    activeCount -= 1;
  };

  return async <Result>(run: () => Promise<Result>): Promise<Result> => {
    await acquireSlot();
    try {
      return await run();
    } finally {
      releaseSlot();
    }
  };
};
