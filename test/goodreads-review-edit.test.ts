import { CookieJar } from 'tough-cookie';
import { describe, expect, it, vi } from 'vitest';
import type { CookieStore } from '../src/goodreads/cookie-store.js';
import {
  AccessBlockedError,
  GoodreadsError,
  NotSignedInError,
  UnexpectedPageError,
  WriteOutcomeUnknownError,
} from '../src/goodreads/errors.js';
import { GOODREADS_URL } from '../src/goodreads/goodreads-http.js';
import {
  assertEditStateMatchesLibrary,
  buildNextReadingSessions,
  createReviewActionClient,
  extractReviewActionHash,
  extractServerActionHash,
  parseReviewEditPage,
  type ReviewEditState,
} from '../src/goodreads/goodreads-review-edit.js';
import type {
  HttpClient,
  HttpRequestInit,
  HttpResponseLike,
} from '../src/goodreads/http-client.js';
import { buildBook } from './support/book.js';
import { buildReadingSession, buildReviewEditState, KCA_BOOK_ID } from './support/review-edit.js';

const EDIT_URL = `${GOODREADS_URL}/review/edit/456`;
const GRAPHQL_URL = `${GOODREADS_URL}/api/graphql`;
const CHUNK_A = `${GOODREADS_URL}/_next/static/chunks/a.js`;
const CHUNK_B = `${GOODREADS_URL}/_next/static/chunks/b.js`;
const OLD_HASH = 'a'.repeat(42);
const NEW_HASH = 'b'.repeat(42);
const LONG_REVIEW = `Café à beira-mar:\n${'luz '.repeat(400)}`;

type PageOptions = {
  props?: Record<string, unknown>;
  book?: Record<string, unknown>;
  rows?: string;
  chunks?: string[];
};

const flightPage = (stream: string, chunks: string[]): string => {
  const middle = Math.floor(stream.length / 2);
  const pushes = [stream.slice(0, middle), stream.slice(middle)].map((part) => {
    const literal = JSON.stringify(part).replaceAll('<', '\\u003c');
    return `<script>self.__next_f.push([1,${literal}])</script>`;
  });
  const scripts = chunks.map((source) => `<script src="${source}" async=""></script>`);
  return `<html><body>${scripts.join('')}<script>(self.__next_f=self.__next_f||[]).push([0])</script>${pushes.join('')}</body></html>`;
};

const editPage = ({ props = {}, book = {}, rows = '', chunks }: PageOptions = {}): string => {
  const component = {
    book: {
      id: KCA_BOOK_ID,
      legacyId: 456,
      featureFlags: { noReviews: false, noNewRatings: false, noNewTextReviews: false },
      viewerShelving: null,
      ...book,
    },
    routePath: '/review/edit/[id]',
    initialShelfName: 'read',
    initialPrivateNotes: '',
    isAlreadyOwned: false,
    initialReadingSessions: [],
    ...props,
  };
  const stream = `${rows}30:I["module",["static/chunks/a.js"],"default"]\n2b:["$","main",null,{"children":["$","$L30",null,${JSON.stringify(component)}]}]\n0:{"tree":"$L2b"}\n`;
  return flightPage(stream, chunks ?? ['/_next/static/chunks/a.js']);
};

const review = (overrides: Record<string, unknown> = {}) => ({
  id: 'review-1',
  rating: 4,
  preciseRating: 4,
  text: 'Fine.',
  userFormattedText: 'Fine.',
  spoilerStatus: false,
  ...overrides,
});

describe('parseReviewEditPage', () => {
  it('reads the state of a book without a review and applies the form defaults', () => {
    expect(parseReviewEditPage(editPage(), '456')).toEqual({
      state: buildReviewEditState({ hasViewerShelving: false }),
      chunkUrls: [CHUNK_A],
    });
  });

  it('recognizes a shelved book even without a review', () => {
    const html = editPage({ book: { viewerShelving: { review: null } } });

    expect(parseReviewEditPage(html, '456').state).toEqual(buildReviewEditState());
  });

  it('resolves references into rows, elements and long text rows measured in bytes', () => {
    const textRow = `2c:T${Buffer.byteLength(LONG_REVIEW).toString(16)},${LONG_REVIEW}`;
    const sessionsRow = `2d:["$","div",null,{"sessions":[{"startedDate":{"year":2026,"month":11,"day":3}}]}]\n`;
    const html = editPage({
      rows: `${textRow}${sessionsRow}`,
      book: { viewerShelving: { review: review({ userFormattedText: '$2c', text: '$2c' }) } },
      props: {
        initialPrivateNotes: '$$5 at the fair',
        initialReadingSessions: [
          buildReadingSession({
            startedDate: '$2d:props:sessions:0:startedDate' as never,
            edition: '$undefined',
          }),
        ],
      },
    });

    const { state } = parseReviewEditPage(html, '456');

    expect(state.existingReviewText).toBe(LONG_REVIEW);
    expect(state.existingRating).toBe(4);
    expect(state.initialPrivateNotes).toBe('$5 at the fair');
    expect(state.initialReadingSessions).toEqual([
      buildReadingSession({ startedDate: { year: 2026, month: 11, day: 3 } }),
    ]);
  });

  it('keeps private notes that look like a reference once unescaped', () => {
    const html = editPage({ props: { initialPrivateNotes: '$$20' } });

    expect(parseReviewEditPage(html, '456').state.initialPrivateNotes).toBe('$20');
  });

  it('lists unique sorted chunk URLs from Goodreads over HTTPS only', () => {
    const html = editPage({
      chunks: [
        '/_next/static/chunks/b.js',
        '/_next/static/chunks/a.js',
        '/_next/static/chunks/b.js',
        'https://attacker.example.test/_next/static/chunks/c.js',
        'http://www.goodreads.com/_next/static/chunks/d.js',
        '/other/e.js',
      ],
    });

    expect(parseReviewEditPage(html, '456').chunkUrls).toEqual([CHUNK_A, CHUNK_B]);
  });

  it.each<[string, PageOptions]>([
    ['another book', { book: { legacyId: 457 } }],
    ['an unexpected book id', { book: { id: 'book/1' } }],
    ['missing feature flags', { book: { featureFlags: undefined } }],
    ['unresolved viewerShelving', { book: { viewerShelving: '$99' } }],
    ['missing viewerShelving', { book: { viewerShelving: undefined } }],
    ['missing private notes', { props: { initialPrivateNotes: undefined } }],
    ['unresolved private notes', { props: { initialPrivateNotes: '$99' } }],
    ['an empty route path', { props: { routePath: '' } }],
    ['unresolved sessions', { props: { initialReadingSessions: '$99:props' } }],
    [
      'a session without id',
      { props: { initialReadingSessions: [buildReadingSession({ id: '' })] } },
    ],
    [
      'a session with an unresolved date',
      { props: { initialReadingSessions: [buildReadingSession({ endedDate: '$99' as never })] } },
    ],
    [
      'a session with an unresolved extra field',
      { props: { initialReadingSessions: [buildReadingSession({ edition: { id: '$99' } })] } },
    ],
    [
      'a circular reference',
      { rows: '2c:{"loop":"$2c:loop"}\n', props: { initialReadingSessions: '$2c:loop' } },
    ],
    [
      'an invalid spoiler status',
      { book: { viewerShelving: { review: review({ spoilerStatus: null }) } } },
    ],
    [
      'a review whose raw text is missing',
      { book: { viewerShelving: { review: review({ userFormattedText: null }) } } },
    ],
    [
      'a review whose rendered text is an unresolved reference',
      { book: { viewerShelving: { review: review({ userFormattedText: null, text: '$99' }) } } },
    ],
  ])('fails closed on %s', (_label, options) => {
    expect(() => parseReviewEditPage(editPage(options), '456')).toThrow(UnexpectedPageError);
  });

  it('fails closed on a page without the edit form', () => {
    expect(() => parseReviewEditPage('<html></html>', '456')).toThrow(UnexpectedPageError);
  });
});

describe('assertEditStateMatchesLibrary', () => {
  it.each([
    { privateNotes: 'Secret' },
    { review: 'Fine.' },
    { readDates: ['2026-01-01'] },
    { startedDates: ['2026-01-01'] },
  ])('refuses a state that lost %o', (libraryData) => {
    expect(() =>
      assertEditStateMatchesLibrary(buildReviewEditState(), buildBook(libraryData)),
    ).toThrow(UnexpectedPageError);
  });

  it('accepts a state that has everything the library shows', () => {
    const state = buildReviewEditState({
      initialPrivateNotes: 'Secret',
      existingReviewText: 'Fine.',
      initialReadingSessions: [buildReadingSession()],
    });
    const book = buildBook({ privateNotes: 'Secret', review: 'Fine.', readDates: ['2026-01-01'] });

    expect(() => assertEditStateMatchesLibrary(state, book)).not.toThrow();
  });
});

describe('buildNextReadingSessions', () => {
  const finishedOn = { year: 2026, month: 12, day: 20 };
  const older = buildReadingSession({ id: 'older', endedDate: { year: 2020, month: 1, day: 1 } });
  const newer = buildReadingSession({ id: 'newer', endedDate: { year: 2024, month: 1, day: 1 } });
  const otherEdition = buildReadingSession({ id: 'other', bookId: 'kca://book/other' });
  const next = (
    initialReadingSessions: ReviewEditState['initialReadingSessions'],
    replaceExisting = false,
  ) =>
    buildNextReadingSessions(
      buildReviewEditState({ initialReadingSessions }),
      finishedOn,
      replaceExisting,
    );

  it('keeps every session when there is no finish date', () => {
    const state = buildReviewEditState({ initialReadingSessions: [older, otherEdition] });

    expect(buildNextReadingSessions(state, undefined, true)).toEqual({
      outcome: 'ready',
      hasChanged: false,
      readingSessions: [older, otherEdition],
    });
  });

  it('finishes the open session and preserves the others', () => {
    const open = buildReadingSession({
      id: 'open',
      state: 'IN_PROGRESS',
      startedDate: { year: 2026, month: 12, day: 1 },
      endedDate: {
        year: null,
        month: null,
        day: null,
        __typename: 'ReadingSessionDate',
      } as unknown as ReviewEditState['initialReadingSessions'][number]['endedDate'],
    });

    expect(next([older, open, otherEdition])).toEqual({
      outcome: 'ready',
      hasChanged: true,
      readingSessions: [
        older,
        { ...open, state: 'COMPLETED', endedDate: finishedOn },
        otherEdition,
      ],
    });
  });

  it('adds a session when this edition has none', () => {
    expect(next([otherEdition])).toEqual({
      outcome: 'ready',
      hasChanged: true,
      readingSessions: [
        otherEdition,
        {
          id: 'placeholder-read',
          bookId: KCA_BOOK_ID,
          state: 'COMPLETED',
          startedDate: null,
          endedDate: finishedOn,
        },
      ],
    });
  });

  it('is unchanged when the latest session already ends on that date', () => {
    expect(next([older, { ...newer, endedDate: finishedOn }])).toMatchObject({ hasChanged: false });
  });

  it('rejects a finish date earlier than the session start date', () => {
    const startedLater = buildReadingSession({
      id: 'started-later',
      state: 'IN_PROGRESS',
      startedDate: { year: 2026, month: 12, day: 24 },
      endedDate: null,
    });

    expect(() => next([startedLater])).toThrow(
      new GoodreadsError('finished_on cannot be earlier than the reading start date.'),
    );
  });

  it.each([[[older, newer]], [[newer, older]]])(
    'replaces only the most recent finish date, and only when asked',
    (sessions) => {
      expect(next(sessions)).toEqual({ outcome: 'refused', reason: 'existing_read_date' });
      expect(next(sessions, true)).toEqual({
        outcome: 'ready',
        hasChanged: true,
        readingSessions: sessions.map((session) =>
          session === newer ? { ...newer, endedDate: finishedOn } : session,
        ),
      });
    },
  );
});

describe('extractReviewActionHash', () => {
  it.each([
    `x=(0,P.createServerReference)("${NEW_HASH}",P.callServer,void 0,P.findSourceMapURL,"submitReviewFormAction")`,
    `createServerReference("${NEW_HASH}", callServer, void 0, findSourceMapURL, "submitReviewFormAction")`,
    `a=(0,P.createServerReference)("${OLD_HASH}",P.c,void 0,P.f,"otherAction"),b=(0,P.createServerReference)("${NEW_HASH}",P.c,void 0,P.f,"submitReviewFormAction")`,
  ])('finds the hash of the review action only: %s', (script) => {
    expect(extractReviewActionHash(script)).toBe(NEW_HASH);
  });

  it('returns null for other actions', () => {
    expect(extractReviewActionHash(`createServerReference("${OLD_HASH}",c,"other")`)).toBeNull();
  });
});

describe('extractServerActionHash', () => {
  const script = `a=(0,P.createServerReference)("${OLD_HASH}",P.c,void 0,P.f,"submitReviewFormAction"),b=(0,P.createServerReference)("${NEW_HASH}",P.c,void 0,P.f,"unshelveBookAction")`;

  it.each([
    ['submitReviewFormAction', OLD_HASH],
    ['unshelveBookAction', NEW_HASH],
    ['unshelveBook', null],
  ])('finds the hash of %s only', (actionName, expectedHash) => {
    expect(extractServerActionHash(script, actionName)).toBe(expectedHash);
  });
});

const response = (
  url: string,
  body = '',
  { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {},
): HttpResponseLike => ({
  status,
  ok: status >= 200 && status < 300,
  url,
  headers: new Headers(headers),
  text: async () => body,
});

const actionScript = (hash: string, actionName = 'submitReviewFormAction'): string =>
  `(0,P.createServerReference)("${hash}",P.c,void 0,P.f,"${actionName}")`;

const SAVED_BODY = `0:{"a":"$@1","f":"","b":"build"}\n1:{"data":{"shelving":{"legacyId":987}},"errors":{}}\n`;

const createHarness = async (handle: (url: string, init?: HttpRequestInit) => HttpResponseLike) => {
  const cookieJar = new CookieJar();
  await cookieJar.setCookie(
    'session_id=invented; Domain=goodreads.com; Path=/; Secure',
    GOODREADS_URL,
  );
  const store = {
    load: vi.fn(async () => cookieJar),
    save: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  } satisfies CookieStore;
  const fetchMock = vi.fn<HttpClient['fetch']>(async (url, init) => handle(url, init));
  const client = createReviewActionClient({
    cookieStore: store,
    createClient: () => ({ fetch: fetchMock }),
  });
  const requestsTo = (url: string, method: string) =>
    fetchMock.mock.calls.filter(
      ([requestUrl, init]) => requestUrl === url && (init?.method ?? 'GET') === method,
    );
  return { client, store, requestsTo };
};

const submitInput = {
  bookId: '456',
  state: buildReviewEditState({
    initialPrivateNotes: 'Secret',
    initialReadingSessions: [buildReadingSession()],
  }),
  chunkUrls: [CHUNK_A, CHUNK_B],
  reviewText: '$5 well spent',
  hasSpoilers: true,
  readingSessions: [buildReadingSession()],
};

describe('submitReview', () => {
  const answerPost = (post: (init?: HttpRequestInit) => HttpResponseLike) =>
    createHarness((url, init) => {
      if (init?.method === 'POST') return post(init);
      return response(url, url === CHUNK_B ? actionScript(NEW_HASH) : 'nothing');
    });

  it('sends the whole form with the discovered action and caches its hash', async () => {
    const { client, store, requestsTo } = await answerPost(() => response(EDIT_URL, SAVED_BODY));

    await client.submitReview(submitInput);
    await client.submitReview(submitInput);

    const posts = requestsTo(EDIT_URL, 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]?.[1]?.headers).toEqual({
      accept: 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      'next-action': NEW_HASH,
      origin: GOODREADS_URL,
      referer: EDIT_URL,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
    });
    expect(JSON.parse(String(posts[0]?.[1]?.body))).toEqual([
      {
        bookId: KCA_BOOK_ID,
        reviewText: '$$5 well spent',
        spoilerStatus: true,
        isOwnedEdition: false,
        privateNotes: 'Secret',
        postToBlog: false,
        addToUpdateFeed: true,
        readingSessions: [buildReadingSession()],
        initialReadingSessions: [buildReadingSession()],
        hadSavedText: false,
      },
      '/review/edit/[id]',
    ]);
    expect(requestsTo(CHUNK_B, 'GET')).toHaveLength(1);
    expect(store.save).toHaveBeenCalledTimes(2);
  });

  it('solves a WAF challenge on the action POST and replays the same request once', async () => {
    const wafEndpoint = 'https://abc.def.sa-east-1.token.awswaf.com/abc/def/ghi';
    const wafChallengeHtml = `<html><head><script>window.gokuProps={"key":"k","iv":"v","context":"c"};</script><script src="${wafEndpoint}/challenge.js"></script></head></html>`;
    const wafChallengeScript = `var config={'apiVersion':function(){return '20261224';},'networkBandwidthSizes':function(){return '1024,10240';}};`;
    const posts: HttpRequestInit[] = [];
    const { client, store } = await createHarness((url, init) => {
      if (url === `${wafEndpoint}/challenge.js`) return response(url, wafChallengeScript);
      if (url === `${wafEndpoint}/inputs?client=browser&v=20261224`) {
        return response(
          url,
          JSON.stringify({
            challenge: { input: 'invented-challenge', region: 'sa-east-1' },
            challenge_type: 'h7b0c470f0cfe3a80a9e26526ad185f484f6817d0832712a4a37a908786a6a67f',
            difficulty: 1,
          }),
        );
      }
      if (url === `${wafEndpoint}/verify`) {
        return response(url, JSON.stringify({ token: 'solved-token' }));
      }
      if (init?.method === 'POST') {
        posts.push(init);
        return posts.length === 1
          ? response(EDIT_URL, wafChallengeHtml, { status: 202 })
          : response(EDIT_URL, SAVED_BODY);
      }
      if (url === CHUNK_B) return response(url, actionScript(NEW_HASH));
      return response(url, 'nothing');
    });

    await client.submitReview(submitInput);

    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    expect(store.save).toHaveBeenCalledOnce();
  });

  it('fails before writing when no chunk has the action', async () => {
    const { client, requestsTo } = await createHarness((url) => response(url, 'nothing'));

    await expect(client.submitReview(submitInput)).rejects.toThrow(UnexpectedPageError);
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(0);
  });

  it('reads the page again and resends once when Next.js does not know the action', async () => {
    const { client, requestsTo } = await createHarness((url, init) => {
      if (init?.method === 'POST') {
        const isCurrent = new Headers(init.headers as Record<string, string>).get('next-action');
        return isCurrent === NEW_HASH
          ? response(url, SAVED_BODY)
          : response(url, '', { status: 404, headers: { 'x-nextjs-action-not-found': '1' } });
      }
      if (url === EDIT_URL) return response(url, editPage({ chunks: [CHUNK_B] }));
      return response(url, actionScript(url === CHUNK_B ? NEW_HASH : OLD_HASH));
    });

    await client.submitReview({ ...submitInput, chunkUrls: [CHUNK_A] });

    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(2);
    expect(requestsTo(EDIT_URL, 'GET')).toHaveLength(1);
  });

  it('gives up after the second unknown action', async () => {
    const { client, store, requestsTo } = await createHarness((url, init) => {
      if (init?.method === 'POST') {
        return response(url, '', { status: 404, headers: { 'x-nextjs-action-not-found': '1' } });
      }
      return response(url, url === EDIT_URL ? editPage() : actionScript(OLD_HASH));
    });

    await expect(client.submitReview(submitInput)).rejects.toThrow(UnexpectedPageError);
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(2);
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each<[string, () => HttpResponseLike, new (...parameters: never[]) => Error]>([
    ['HTTP 401', () => response(EDIT_URL, '', { status: 401 }), NotSignedInError],
    [
      'a sign-in redirect',
      () => response(EDIT_URL, '', { status: 303, headers: { location: '/user/sign_in' } }),
      NotSignedInError,
    ],
    [
      'another redirect',
      () => response(EDIT_URL, '', { status: 303, headers: { location: '/' } }),
      WriteOutcomeUnknownError,
    ],
    ['HTTP 202', () => response(EDIT_URL, '', { status: 202 }), WriteOutcomeUnknownError],
    ['HTTP 500', () => response(EDIT_URL, '', { status: 500 }), WriteOutcomeUnknownError],
    ['an empty body', () => response(EDIT_URL), WriteOutcomeUnknownError],
    [
      'a server error row',
      () => response(EDIT_URL, '0:{"a":"$@1"}\n1:E{"digest":"1"}\n'),
      WriteOutcomeUnknownError,
    ],
    [
      'unresolved errors',
      () => response(EDIT_URL, '0:{"a":{"data":{"shelving":{"legacyId":987}},"errors":"$9"}}\n'),
      WriteOutcomeUnknownError,
    ],
    [
      'a WAF page',
      () => response(EDIT_URL, '<script src="https://x.awswaf.com/challenge.js"></script>'),
      AccessBlockedError,
    ],
    [
      'a network failure',
      () => {
        throw new Error('timeout');
      },
      WriteOutcomeUnknownError,
    ],
  ])('does not resend or save cookies on %s', async (_label, post, expectedError) => {
    const { client, store, requestsTo } = await answerPost(post);

    await expect(client.submitReview(submitInput)).rejects.toThrow(expectedError);
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(1);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('accepts an empty Flight Map ($Q) for errors on save and rejects a non-empty one', async () => {
    const emptyMapBody =
      '0:{"a":"$@1"}\n2:[]\n1:{"errors":"$Q2","sessionsToRestore":[],"data":{"shelving":{"legacyId":987}}}\n';
    const { client: okClient, store: okStore } = await answerPost(() =>
      response(EDIT_URL, emptyMapBody),
    );
    await expect(okClient.submitReview(submitInput)).resolves.toBeUndefined();
    expect(okStore.save).toHaveBeenCalledOnce();

    const nonEmptyMapBody = `0:{"a":"$@1"}\n2:[["${KCA_BOOK_ID}","Something went wrong."]]\n1:{"errors":"$Q2","sessionsToRestore":[],"data":null}\n`;
    const { client: rejectedClient } = await answerPost(() => response(EDIT_URL, nonEmptyMapBody));
    const error = await rejectedClient.submitReview(submitInput).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GoodreadsError);
    expect(error).not.toBeInstanceOf(WriteOutcomeUnknownError);
  });

  it('reports a rejection without leaking the review or private notes', async () => {
    const errors = { [KCA_BOOK_ID]: 'Secret $5 well spent' };
    const { client } = await answerPost(() =>
      response(EDIT_URL, `0:{"a":"$@1"}\n1:${JSON.stringify({ data: null, errors })}\n`),
    );

    const error = await client.submitReview(submitInput).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GoodreadsError);
    expect(error).not.toBeInstanceOf(WriteOutcomeUnknownError);
    expect(String(error)).not.toMatch(/Secret|well spent/);
  });
});

describe('unshelveBook', () => {
  const unshelveInput = {
    bookId: '456',
    state: buildReviewEditState({
      initialPrivateNotes: 'Secret',
      existingReviewText: 'Fine.',
    }),
    chunkUrls: [CHUNK_A, CHUNK_B],
  };
  const REMOVED_BODY = '0:{"a":"$@1","f":"","b":"build"}\n1:{"success":true}\n';
  const unshelveScript = (hash: string): string => actionScript(hash, 'unshelveBookAction');
  const actionNotFound = (): HttpResponseLike =>
    response(EDIT_URL, '', { status: 404, headers: { 'x-nextjs-action-not-found': '1' } });

  const answerPost = (post: () => HttpResponseLike) =>
    createHarness((url, init) => {
      if (init?.method === 'POST') return post();
      return response(url, url === CHUNK_B ? unshelveScript(NEW_HASH) : 'nothing');
    });

  it('sends only the book id with the discovered action and caches its hash', async () => {
    const { client, store, requestsTo } = await answerPost(() => response(EDIT_URL, REMOVED_BODY));

    await client.unshelveBook(unshelveInput);
    await client.unshelveBook(unshelveInput);

    const posts = requestsTo(EDIT_URL, 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]?.[1]?.headers).toEqual({
      accept: 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      'next-action': NEW_HASH,
      origin: GOODREADS_URL,
      referer: EDIT_URL,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
    });
    expect(posts[0]?.[1]?.body).toBe(JSON.stringify([KCA_BOOK_ID]));
    expect(requestsTo(CHUNK_B, 'GET')).toHaveLength(1);
    expect(requestsTo(EDIT_URL, 'GET')).toHaveLength(0);
    expect(store.save).toHaveBeenCalledTimes(2);
  });

  it('caches each action separately', async () => {
    const postedActions: (string | null)[] = [];
    const { client, requestsTo } = await createHarness((url, init) => {
      if (init?.method !== 'POST') {
        return response(url, `${actionScript(OLD_HASH)};${unshelveScript(NEW_HASH)}`);
      }
      const action = new Headers(init.headers as Record<string, string>).get('next-action');
      postedActions.push(action);
      return response(url, action === NEW_HASH ? REMOVED_BODY : SAVED_BODY);
    });

    await client.submitReview(submitInput);
    await client.unshelveBook(unshelveInput);
    await client.submitReview(submitInput);
    await client.unshelveBook(unshelveInput);

    expect(postedActions).toEqual([OLD_HASH, NEW_HASH, OLD_HASH, NEW_HASH]);
    expect(requestsTo(CHUNK_A, 'GET')).toHaveLength(2);
  });

  it.each([
    [
      'extra rows around the result',
      '4:I["module",[],"default"]\n:HL["/style.css","style"]\n0:{"a":"$@1","f":[["$","div",null,{"children":"$L4"}]]}\n5:{"success":false}\n1:{"success":true}\n6:["$","p",null,{}]\n',
    ],
    ['text rows with line breaks', '7:T4,a\n:b0:{"a":"$@1"}\n1:{"success":true}\n'],
    ['an inline result', '0:{"a":{"success":true}}\n'],
    ['a referenced success flag', '0:{"a":"$@1"}\n1:{"success":"$2"}\n2:true\n'],
    ['a stream without the root result', '0:{"f":""}\n1:{"success":true}\n'],
  ])('accepts %s', async (_label, body) => {
    const { client, store } = await answerPost(() => response(EDIT_URL, body));

    await expect(client.unshelveBook(unshelveInput)).resolves.toBeUndefined();
    expect(store.save).toHaveBeenCalledOnce();
  });

  it('reports a rejection without leaking what Goodreads answered', async () => {
    const { client, store, requestsTo } = await answerPost(() =>
      response(EDIT_URL, '0:{"a":"$@1"}\n1:{"success":false,"error":"Secret Fine."}\n'),
    );

    const error = await client.unshelveBook(unshelveInput).catch((caught: unknown) => caught);

    expect(error).toEqual(
      new GoodreadsError(
        'Goodreads rejected removing this book from your library. Check the book on Goodreads before trying again.',
      ),
    );
    expect(error).not.toBeInstanceOf(WriteOutcomeUnknownError);
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(1);
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each([{ noNewRatings: true }, { noNewTextReviews: true }])(
    'makes no request when the book is protected by %o',
    async (flags) => {
      const { client, requestsTo } = await answerPost(() => response(EDIT_URL, REMOVED_BODY));
      const { featureFlags } = unshelveInput.state;
      const state = { ...unshelveInput.state, featureFlags: { ...featureFlags, ...flags } };

      await expect(client.unshelveBook({ ...unshelveInput, state })).rejects.toThrow(
        'Goodreads temporarily restricted removing this book.',
      );
      expect(requestsTo(CHUNK_A, 'GET')).toHaveLength(0);
      expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(0);
    },
  );

  it('fails before writing when no chunk has the action', async () => {
    const { client, requestsTo } = await createHarness((url) =>
      response(url, actionScript(OLD_HASH)),
    );

    await expect(client.unshelveBook(unshelveInput)).rejects.toThrow(UnexpectedPageError);
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(0);
  });

  it('reads the page again and resends once when Next.js does not know the action', async () => {
    const { client, store, requestsTo } = await createHarness((url, init) => {
      if (init?.method === 'POST') {
        const action = new Headers(init.headers as Record<string, string>).get('next-action');
        return action === NEW_HASH ? response(url, REMOVED_BODY) : actionNotFound();
      }
      if (url === EDIT_URL) return response(url, editPage({ chunks: [CHUNK_B] }));
      return response(url, unshelveScript(url === CHUNK_B ? NEW_HASH : OLD_HASH));
    });

    await client.unshelveBook({ ...unshelveInput, chunkUrls: [CHUNK_A] });

    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(2);
    expect(requestsTo(EDIT_URL, 'GET')).toHaveLength(1);
    expect(store.save).toHaveBeenCalledOnce();
  });

  it('gives up after the second unknown action', async () => {
    const { client, store, requestsTo } = await createHarness((url, init) => {
      if (init?.method === 'POST') return actionNotFound();
      return response(url, url === EDIT_URL ? editPage() : unshelveScript(OLD_HASH));
    });

    await expect(client.unshelveBook(unshelveInput)).rejects.toThrow(UnexpectedPageError);
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(2);
    expect(requestsTo(EDIT_URL, 'GET')).toHaveLength(1);
    expect(store.save).not.toHaveBeenCalled();
  });

  it('does not resend when the page read again shows the book is now protected', async () => {
    const featureFlags = { noReviews: false, noNewRatings: true, noNewTextReviews: false };
    const { client, requestsTo } = await createHarness((url, init) => {
      if (init?.method === 'POST') return actionNotFound();
      return response(
        url,
        url === EDIT_URL ? editPage({ book: { featureFlags } }) : unshelveScript(OLD_HASH),
      );
    });

    await expect(client.unshelveBook(unshelveInput)).rejects.toThrow('temporarily restricted');
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(1);
  });

  it.each<[string, () => HttpResponseLike, new (...parameters: never[]) => Error]>([
    ['HTTP 401', () => response(EDIT_URL, '', { status: 401 }), NotSignedInError],
    [
      'a sign-in redirect',
      () => response(EDIT_URL, '', { status: 303, headers: { location: '/user/sign_in' } }),
      NotSignedInError,
    ],
    [
      'another redirect',
      () => response(EDIT_URL, '', { status: 303, headers: { location: '/' } }),
      WriteOutcomeUnknownError,
    ],
    ['HTTP 202', () => response(EDIT_URL, '', { status: 202 }), WriteOutcomeUnknownError],
    ['HTTP 429', () => response(EDIT_URL, '', { status: 429 }), WriteOutcomeUnknownError],
    ['HTTP 500', () => response(EDIT_URL, '', { status: 500 }), WriteOutcomeUnknownError],
    ['an empty body', () => response(EDIT_URL), WriteOutcomeUnknownError],
    [
      'a server error row',
      () => response(EDIT_URL, '0:{"a":"$@1"}\n1:E{"digest":"1"}\n'),
      WriteOutcomeUnknownError,
    ],
    [
      'an unresolved result, ignoring other rows',
      () => response(EDIT_URL, '0:{"a":"$@9"}\n1:{"success":true}\n'),
      WriteOutcomeUnknownError,
    ],
    [
      'an unresolved success flag',
      () => response(EDIT_URL, '0:{"a":{"success":"$9"}}\n'),
      WriteOutcomeUnknownError,
    ],
    [
      'a success flag that is not a boolean',
      () => response(EDIT_URL, '0:{"a":{"success":"true"}}\n'),
      WriteOutcomeUnknownError,
    ],
    [
      'contradictory rows',
      () => response(EDIT_URL, '1:{"success":true}\n2:{"success":false}\n'),
      WriteOutcomeUnknownError,
    ],
    [
      'a sign-in page',
      () => response(EDIT_URL, '<a href="/ap/signin">Sign in</a>'),
      NotSignedInError,
    ],
    [
      'a WAF page',
      () => response(EDIT_URL, '<script src="https://x.awswaf.com/challenge.js"></script>'),
      AccessBlockedError,
    ],
    [
      'a timeout',
      () => {
        throw new Error('timeout Secret');
      },
      WriteOutcomeUnknownError,
    ],
    [
      'a connection lost while reading the answer',
      () => ({
        ...response(EDIT_URL),
        text: async () => {
          throw new Error('reset Secret');
        },
      }),
      WriteOutcomeUnknownError,
    ],
  ])('does not resend, save cookies or leak data on %s', async (_label, post, expectedError) => {
    const { client, store, requestsTo } = await answerPost(post);

    const error = await client.unshelveBook(unshelveInput).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(expectedError);
    expect(String(error)).not.toMatch(/Secret|Fine\./);
    expect(requestsTo(EDIT_URL, 'POST')).toHaveLength(1);
    expect(store.save).not.toHaveBeenCalled();
  });
});

describe('readEditState', () => {
  it('reads the edit page', async () => {
    const { client } = await createHarness((url) => response(url, editPage()));

    expect((await client.readEditState('456')).state.kcaBookId).toBe(KCA_BOOK_ID);
  });

  it.each<[string, HttpResponseLike, new (...parameters: never[]) => Error]>([
    ['HTTP 401', response(EDIT_URL, '', { status: 401 }), NotSignedInError],
    ['a sign-in URL', response(`${GOODREADS_URL}/user/sign_in`), NotSignedInError],
    ['a sign-in page', response(EDIT_URL, '<a href="/ap/signin">Sign in</a>'), NotSignedInError],
    ['HTTP 202', response(EDIT_URL, '', { status: 202 }), AccessBlockedError],
    ['HTTP 404', response(EDIT_URL, '', { status: 404 }), GoodreadsError],
    ['an unknown page', response(EDIT_URL, '<html></html>'), UnexpectedPageError],
  ])('explains %s', async (_label, page, expectedError) => {
    const { client } = await createHarness(() => page);

    await expect(client.readEditState('456')).rejects.toThrow(expectedError);
  });
});

describe('rateBook', () => {
  const input = { kcaBookId: KCA_BOOK_ID, rating: 4 };

  it('sends the RateBook mutation and saves cookies', async () => {
    const { client, store, requestsTo } = await createHarness((url) =>
      response(url, '{"data":{"rateBook":{"review":{"id":"review-1","rating":4}}}}'),
    );

    await client.rateBook(input);

    const [post] = requestsTo(GRAPHQL_URL, 'POST');
    expect(post?.[1]?.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      origin: GOODREADS_URL,
      referer: `${GOODREADS_URL}/`,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
    });
    expect(Object.keys(post?.[1]?.headers ?? {}).map((name) => name.toLowerCase())).not.toContain(
      'sec-fetch-user',
    );
    expect(new URL(post?.[1]?.headers?.referer ?? '').origin).toBe(post?.[1]?.headers?.origin);
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
      operationName: 'RateBook',
      query: expect.stringContaining('rateBook(input: $input)'),
      variables: { input: { id: KCA_BOOK_ID, rating: 4 } },
    });
    expect(store.save).toHaveBeenCalledOnce();
  });

  it.each<[string, () => HttpResponseLike, new (...parameters: never[]) => Error]>([
    ['HTTP 401', () => response(GRAPHQL_URL, '', { status: 401 }), NotSignedInError],
    ['HTTP 202', () => response(GRAPHQL_URL, '', { status: 202 }), WriteOutcomeUnknownError],
    ['HTTP 503', () => response(GRAPHQL_URL, '', { status: 503 }), WriteOutcomeUnknownError],
    ['invalid JSON', () => response(GRAPHQL_URL, 'oops'), WriteOutcomeUnknownError],
    [
      'a missing review',
      () => response(GRAPHQL_URL, '{"data":{"rateBook":{"review":null}}}'),
      WriteOutcomeUnknownError,
    ],
    [
      'GraphQL errors',
      () => response(GRAPHQL_URL, '{"data":null,"errors":[{"message":"no"}]}'),
      GoodreadsError,
    ],
    [
      'a network failure',
      () => {
        throw new Error('timeout');
      },
      WriteOutcomeUnknownError,
    ],
  ])('sends once and does not save cookies on %s', async (_label, answer, expectedError) => {
    const { client, store, requestsTo } = await createHarness(answer);

    await expect(client.rateBook(input)).rejects.toThrow(expectedError);
    expect(requestsTo(GRAPHQL_URL, 'POST')).toHaveLength(1);
    expect(store.save).not.toHaveBeenCalled();
  });
});
