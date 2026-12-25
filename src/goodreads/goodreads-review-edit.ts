import { isDeepStrictEqual } from 'node:util';
import type { CookieJar } from 'tough-cookie';
import type { Book } from '../domain/book.js';
import {
  AccessBlockedError,
  GoodreadsError,
  NotSignedInError,
  TemporarilyUnavailableError,
  UnexpectedPageError,
  WriteOutcomeUnknownError,
} from './errors.js';
import {
  createFlightResolver,
  encodeActionValue,
  type FlightResolver,
  findRecords,
  hasUnresolvedValue,
  isRecord,
  parseFlightRows,
  parseJson,
  readFlightStream,
} from './flight.js';
import {
  fetchWithWafRecovery,
  GOODREADS_URL,
  hasWafChallenge,
  isSignInPage,
  isSignInUrl,
  isTrustedGoodreadsUrl,
  openSignedInSession,
  readBodyText,
  readWriteBody,
  resolveUrl,
  type SessionOptions,
  sameOriginFetchHeaders,
  sendWriteWithWafRecovery,
} from './goodreads-http.js';
import { attribute, findAll, type HtmlNode, parseHtml } from './html.js';
import type { HttpClient, HttpResponseLike } from './http-client.js';
import { retryAfterSecondsFromResponse } from './http-resilience.js';

export type ReviewDateParts = { year: number | null; month: number | null; day: number | null };

export type ReadingSession = {
  id: string;
  bookId: string;
  state: string;
  startedDate: ReviewDateParts | null;
  endedDate: ReviewDateParts | null;
  [extraField: string]: unknown;
};

export type ReviewEditState = {
  kcaBookId: string;
  routePath: string;
  featureFlags: { noReviews: boolean; noNewRatings: boolean; noNewTextReviews: boolean };
  hasViewerShelving: boolean;
  initialShelfName: string | null;
  initialPrivateNotes: string;
  isAlreadyOwned: boolean;
  initialPostToBlog: boolean;
  initialAddToUpdateFeed: boolean;
  initialReadingSessions: ReadingSession[];
  existingReviewText: string | null;
  existingSpoilerStatus: boolean;
  existingRating: number | null;
};

export type ReviewEditPage = { state: ReviewEditState; chunkUrls: string[] };

export type PublishReviewHttpInput = ReviewEditPage & {
  bookId: string;
  reviewText: string;
  hasSpoilers: boolean;
  readingSessions: ReadingSession[];
};

export type UnshelveBookHttpInput = ReviewEditPage & { bookId: string };

export type RateBookHttpInput = { kcaBookId: string; rating: number };

export type NextReadingSessions =
  | { outcome: 'ready'; hasChanged: boolean; readingSessions: ReadingSession[] }
  | { outcome: 'refused'; reason: 'existing_read_date' };

export type ReviewActionClient = {
  readEditState: (bookId: string) => Promise<ReviewEditPage>;
  submitReview: (input: PublishReviewHttpInput) => Promise<void>;
  rateBook: (input: RateBookHttpInput) => Promise<void>;
  unshelveBook: (input: UnshelveBookHttpInput) => Promise<void>;
};

type ServerActionName = 'submitReviewFormAction' | 'unshelveBookAction';

type PageAction = {
  bookId: string;
  chunkUrls: string[];
  actionName: ServerActionName;
  body: string;
  assertAllowed?: (state: ReviewEditState) => void;
};

const GRAPHQL_URL = `${GOODREADS_URL}/api/graphql`;
const KCA_BOOK_ID_PREFIX = 'kca://book/';
const CHUNK_PATH_PATTERN = /^\/_next\/static\/chunks\/.+\.js$/;
const ACTION_REFERENCE_PATTERN =
  /createServerReference\)?\(\s*["'`]([0-9a-f]{20,})["'`][^"'`()]*["'`]([^"'`]+)["'`]/g;
const ACTION_NOT_FOUND_HEADER = 'x-nextjs-action-not-found';
const NEW_SESSION_ID = 'placeholder-read';
const COMPLETED_STATE = 'COMPLETED';
const RATE_BOOK_MUTATION = `mutation RateBook($input: RateBookInput!) {
  rateBook(input: $input) {
    review {
      __typename
      id
      rating
      preciseRating
    }
  }
}`;

const reviewEditUrl = (bookId: string): string => `${GOODREADS_URL}/review/edit/${bookId}`;

const isBlank = (text: string | null): boolean => (text ?? '').trim() === '';

const isText = (value: unknown): value is string => typeof value === 'string';

const isFilledText = (value: unknown): value is string => isText(value) && value !== '';

const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

const isNumberOrNull = (value: unknown): value is number | null =>
  value === null || typeof value === 'number';

const expect = <Value>(value: unknown, isExpected: (value: unknown) => value is Value): Value => {
  if (!isExpected(value)) throw new UnexpectedPageError();
  return value;
};

const isDatePartsOrNull = (value: unknown): value is ReviewDateParts | null =>
  value === null ||
  (isRecord(value) &&
    isNumberOrNull(value.year) &&
    isNumberOrNull(value.month) &&
    isNumberOrNull(value.day));

const isReadingSession = (value: unknown): value is ReadingSession =>
  isRecord(value) &&
  isFilledText(value.id) &&
  isFilledText(value.bookId) &&
  isFilledText(value.state) &&
  isDatePartsOrNull(value.startedDate) &&
  isDatePartsOrNull(value.endedDate) &&
  !hasUnresolvedValue(value);

const isReadingSessions = (value: unknown): value is ReadingSession[] =>
  Array.isArray(value) && value.every(isReadingSession);

type ExistingReview = Pick<
  ReviewEditState,
  'existingReviewText' | 'existingSpoilerStatus' | 'existingRating'
>;

const NO_REVIEW: ExistingReview = {
  existingReviewText: null,
  existingSpoilerStatus: false,
  existingRating: null,
};

const parseExistingReview = (
  { resolve }: FlightResolver,
  viewerShelving: unknown,
): ExistingReview => {
  if (viewerShelving === null) return NO_REVIEW;
  const review = resolve(expect(viewerShelving, isRecord).review);
  if (review === null) return NO_REVIEW;

  const fields = expect(review, isRecord);
  const existingReviewText = expect(resolve(fields.userFormattedText), isTextOrNull);
  const renderedText = resolve(fields.text);
  if (hasUnresolvedValue(renderedText)) throw new UnexpectedPageError();
  if (isBlank(existingReviewText) && isText(renderedText) && !isBlank(renderedText)) {
    throw new UnexpectedPageError();
  }
  const ratings = [
    expect(resolve(fields.preciseRating), isNumberOrNull),
    expect(resolve(fields.rating), isNumberOrNull),
  ];
  return {
    existingReviewText,
    existingSpoilerStatus: expect(resolve(fields.spoilerStatus), isBoolean),
    existingRating: ratings.find((rating) => rating !== null && rating > 0) ?? null,
  };
};

const parseEditProps = (
  resolver: FlightResolver,
  props: Record<string, unknown>,
  normalizedBookId: string,
): ReviewEditState => {
  const { resolve, resolveDeep } = resolver;
  const book = expect(resolve(props.book), isRecord);
  const kcaBookId = expect(resolve(book.id), isText);
  const legacyId = resolve(book.legacyId);
  const isRequestedBook =
    (typeof legacyId === 'number' || isText(legacyId)) && String(legacyId) === normalizedBookId;
  if (!kcaBookId.startsWith(KCA_BOOK_ID_PREFIX) || !isRequestedBook) {
    throw new UnexpectedPageError();
  }
  const featureFlags = expect(resolve(book.featureFlags), isRecord);
  const viewerShelving = resolve(book.viewerShelving);

  return {
    kcaBookId,
    routePath: expect(resolve(props.routePath), isFilledText),
    featureFlags: {
      noReviews: expect(resolve(featureFlags.noReviews), isBoolean),
      noNewRatings: expect(resolve(featureFlags.noNewRatings), isBoolean),
      noNewTextReviews: expect(resolve(featureFlags.noNewTextReviews), isBoolean),
    },
    hasViewerShelving: viewerShelving !== null,
    initialShelfName: expect(resolve(props.initialShelfName) ?? null, isTextOrNull),
    initialPrivateNotes: expect(resolve(props.initialPrivateNotes), isText),
    isAlreadyOwned: expect(resolve(props.isAlreadyOwned), isBoolean),
    initialPostToBlog: expect(resolve(props.initialPostToBlog) ?? false, isBoolean),
    initialAddToUpdateFeed: expect(resolve(props.initialAddToUpdateFeed) ?? true, isBoolean),
    initialReadingSessions: expect(resolveDeep(props.initialReadingSessions), isReadingSessions),
    ...parseExistingReview(resolver, viewerShelving),
  };
};

const extractChunkUrls = (document: HtmlNode): string[] => {
  const chunkUrls = findAll(document, 'script[src]').flatMap((script) => {
    const url = resolveUrl(attribute(script, 'src') ?? '', GOODREADS_URL);
    const isChunk =
      url !== null && isTrustedGoodreadsUrl(url) && CHUNK_PATH_PATTERN.test(url.pathname);
    return isChunk ? [url.toString()] : [];
  });
  return [...new Set(chunkUrls)].sort();
};

const isEditProps = (record: Record<string, unknown>): boolean =>
  ['initialReadingSessions', 'book', 'routePath'].every((key) => Object.hasOwn(record, key));

export const parseReviewEditPage = (html: string, normalizedBookId: string): ReviewEditPage => {
  const document = parseHtml(html);
  const rows = parseFlightRows(readFlightStream(document));
  const resolver = createFlightResolver(rows);
  const [state, ...otherStates] = [...rows.values()]
    .flatMap((row) => (row.kind === 'model' ? findRecords(row.value, isEditProps) : []))
    .map((props) => parseEditProps(resolver, props, normalizedBookId));

  const isAmbiguous = otherStates.some((otherState) => !isDeepStrictEqual(otherState, state));
  if (state === undefined || isAmbiguous) throw new UnexpectedPageError();
  return { state, chunkUrls: extractChunkUrls(document) };
};

/** Saving resends the whole form, so data known to the library but missing here would be erased. */
export const assertEditStateMatchesLibrary = (state: ReviewEditState, libraryBook: Book): void => {
  const hasLostNotes = !isBlank(libraryBook.privateNotes) && isBlank(state.initialPrivateNotes);
  const hasLibraryDates = libraryBook.readDates.length > 0 || libraryBook.startedDates.length > 0;
  const hasLostSessions = hasLibraryDates && state.initialReadingSessions.length === 0;
  const hasLostReview = !isBlank(libraryBook.review) && isBlank(state.existingReviewText);
  if (hasLostNotes || hasLostSessions || hasLostReview) throw new UnexpectedPageError();
};

const hasStartDate = ({ startedDate }: ReadingSession): boolean =>
  startedDate !== null &&
  [startedDate.year, startedDate.month, startedDate.day].some((part) => part !== null);

const hasEndDate = ({ endedDate }: ReadingSession): boolean =>
  endedDate !== null &&
  [endedDate.year, endedDate.month, endedDate.day].some((part) => part !== null);

const dateSortKey = (date: ReviewDateParts | null): number =>
  (date?.year ?? 0) * 10_000 + (date?.month ?? 0) * 100 + (date?.day ?? 0);

const findLatestSession = (sessions: ReadingSession[]): ReadingSession | undefined =>
  [...sessions]
    .sort((first, second) => dateSortKey(first.endedDate) - dateSortKey(second.endedDate))
    .at(-1);

export const buildNextReadingSessions = (
  state: ReviewEditState,
  finishedOn: ReviewDateParts | undefined,
  replaceExisting: boolean,
): NextReadingSessions => {
  const { kcaBookId, initialReadingSessions } = state;
  const unchanged: NextReadingSessions = {
    outcome: 'ready',
    hasChanged: false,
    readingSessions: [...initialReadingSessions],
  };
  if (finishedOn === undefined) return unchanged;

  const finishSession = (target: ReadingSession): NextReadingSessions => {
    if (hasStartDate(target) && dateSortKey(finishedOn) < dateSortKey(target.startedDate)) {
      throw new GoodreadsError('finished_on cannot be earlier than the reading start date.');
    }
    return {
      outcome: 'ready',
      hasChanged: true,
      readingSessions: initialReadingSessions.map((session) =>
        session === target
          ? { ...session, state: COMPLETED_STATE, endedDate: finishedOn }
          : session,
      ),
    };
  };

  const bookSessions = initialReadingSessions.filter(({ bookId }) => bookId === kcaBookId);
  const openSession = bookSessions.filter((session) => !hasEndDate(session)).at(-1);
  if (openSession !== undefined) return finishSession(openSession);

  const latestSession = findLatestSession(bookSessions);
  if (latestSession === undefined) {
    const newSession: ReadingSession = {
      id: NEW_SESSION_ID,
      bookId: kcaBookId,
      state: COMPLETED_STATE,
      startedDate: null,
      endedDate: finishedOn,
    };
    return {
      outcome: 'ready',
      hasChanged: true,
      readingSessions: [...initialReadingSessions, newSession],
    };
  }

  if (dateSortKey(latestSession.endedDate) === dateSortKey(finishedOn)) return unchanged;
  if (!replaceExisting) return { outcome: 'refused', reason: 'existing_read_date' };
  return finishSession(latestSession);
};

export const extractServerActionHash = (script: string, actionName: string): string | null => {
  const [, actionHash] =
    [...script.matchAll(ACTION_REFERENCE_PATTERN)].find(([, , name]) => name === actionName) ?? [];
  return actionHash ?? null;
};

export const extractReviewActionHash = (script: string): string | null =>
  extractServerActionHash(script, 'submitReviewFormAction');

const discoverActionHash = async (
  client: HttpClient,
  cookieJar: CookieJar,
  chunkUrls: string[],
  actionName: ServerActionName,
): Promise<string> => {
  for (const chunkUrl of chunkUrls) {
    const response = await fetchWithWafRecovery(client, cookieJar, chunkUrl, { method: 'GET' });
    if (!response.ok) continue;
    const actionHash = extractServerActionHash(await readBodyText(response), actionName);
    if (actionHash !== null) return actionHash;
  }
  throw new UnexpectedPageError();
};

const describeUnexpectedBody = (
  body: string,
  status: number,
  fallback: GoodreadsError,
): GoodreadsError => {
  if (hasWafChallenge(body)) return new AccessBlockedError(`HTTP ${status}`);
  return isSignInPage(body) ? new NotSignedInError() : fallback;
};

const fetchReviewEditPage = async (
  client: HttpClient,
  cookieJar: CookieJar,
  bookId: string,
): Promise<ReviewEditPage> => {
  const response = await fetchWithWafRecovery(client, cookieJar, reviewEditUrl(bookId), {
    method: 'GET',
  });
  const { status } = response;
  if (status === 401 || isSignInUrl(response.url)) throw new NotSignedInError();
  if (status === 404) {
    throw new GoodreadsError(`No Goodreads book found with book_id ${bookId}.`);
  }
  if (status === 429 || status === 503) {
    throw new TemporarilyUnavailableError(status, retryAfterSecondsFromResponse(response));
  }
  if (status === 202 || !response.ok) throw new AccessBlockedError(`HTTP ${status}`);

  const html = await readBodyText(response);
  try {
    return parseReviewEditPage(html, bookId);
  } catch (error) {
    if (!(error instanceof UnexpectedPageError)) throw error;
    throw describeUnexpectedBody(html, status, error);
  }
};

const hasErrorEntries = (errors: unknown): boolean => {
  if (typeof errors === 'string') return errors !== '';
  if (typeof errors !== 'object' || errors === null) return false;
  return Object.values(errors).some((entry) => entry !== null && entry !== undefined);
};

const readField = (
  resolve: FlightResolver['resolve'],
  container: unknown,
  ...path: string[]
): unknown =>
  path.reduce<unknown>(
    (current, key) => (isRecord(current) ? resolve(current[key]) : undefined),
    container,
  );

const readActionRecords = (
  body: string,
): { resolver: FlightResolver; records: Record<string, unknown>[] } => {
  const rows = parseFlightRows(Buffer.from(body, 'utf8'));
  const resolver = createFlightResolver(rows);
  const { resolve } = resolver;
  const root = resolve('$0');
  const results =
    isRecord(root) && Object.hasOwn(root, 'a')
      ? [resolve(root.a)]
      : [...rows.keys()].map((rowId) => resolve(`$${rowId}`));
  return { resolver, records: results.filter(isRecord) };
};

const readReviewResults = (body: string): Record<string, unknown>[] => {
  const { resolver, records } = readActionRecords(body);
  const { resolve, resolveDeep } = resolver;
  return records.map(({ data, errors }) => ({
    errors: resolveDeep(errors),
    legacyId: readField(resolve, resolve(data), 'shelving', 'legacyId'),
  }));
};

const assertReviewSaved = (body: string, status: number): void => {
  const results = readReviewResults(body);
  if (results.some(({ errors }) => hasErrorEntries(errors))) {
    throw new GoodreadsError(
      'Goodreads rejected the review. Check the text, dates and book on Goodreads before trying again.',
    );
  }
  const isSaved = results.some(
    ({ errors, legacyId }) =>
      !hasUnresolvedValue(errors) && (typeof legacyId === 'number' || isFilledText(legacyId)),
  );
  if (!isSaved) throw describeUnexpectedBody(body, status, new WriteOutcomeUnknownError());
};

const assertBookUnshelved = (body: string, status: number): void => {
  const { resolver, records } = readActionRecords(body);
  const outcomes = new Set(
    records.map(({ success }) => resolver.resolve(success)).filter(isBoolean),
  );
  const [isRemoved] = outcomes;
  if (isRemoved === undefined || outcomes.size > 1) {
    throw describeUnexpectedBody(body, status, new WriteOutcomeUnknownError());
  }
  if (!isRemoved) {
    throw new GoodreadsError(
      'Goodreads rejected removing this book from your library. Check the book on Goodreads before trying again.',
    );
  }
};

const assertRemovalAllowed = ({ featureFlags }: ReviewEditState): void => {
  if (featureFlags.noNewRatings || featureFlags.noNewTextReviews) {
    throw new GoodreadsError('Goodreads temporarily restricted removing this book.');
  }
};

const assertBookRated = (body: string, status: number): void => {
  const payload = parseJson(body);
  if (!isRecord(payload)) {
    throw describeUnexpectedBody(body, status, new WriteOutcomeUnknownError());
  }
  if (hasErrorEntries(payload.errors)) {
    throw new GoodreadsError('Goodreads rejected the rating. The rating was not confirmed.');
  }
  const { data } = payload;
  const rateBook = isRecord(data) ? data.rateBook : undefined;
  if (!isRecord(rateBook) || !isRecord(rateBook.review)) throw new WriteOutcomeUnknownError();
};

const buildReviewActionBody = (input: PublishReviewHttpInput): string => {
  const { state, reviewText, hasSpoilers, readingSessions } = input;
  const form = {
    bookId: state.kcaBookId,
    reviewText,
    spoilerStatus: hasSpoilers,
    isOwnedEdition: state.isAlreadyOwned,
    privateNotes: state.initialPrivateNotes,
    postToBlog: state.initialPostToBlog,
    addToUpdateFeed: state.initialAddToUpdateFeed,
    readingSessions,
    initialReadingSessions: state.initialReadingSessions,
    hadSavedText: !isBlank(state.existingReviewText),
  };
  return JSON.stringify(encodeActionValue([form, state.routePath]));
};

const isActionNotFound = ({ headers }: HttpResponseLike): boolean =>
  (headers?.get(ACTION_NOT_FOUND_HEADER) ?? null) !== null;

export const rateBookViaGraphql = async (
  { kcaBookId, rating }: RateBookHttpInput,
  options: SessionOptions,
): Promise<void> => {
  const { client, cookieJar } = await openSignedInSession(options);
  const response = await sendWriteWithWafRecovery(client, cookieJar, GRAPHQL_URL, {
    method: 'POST',
    headers: {
      ...sameOriginFetchHeaders(`${GOODREADS_URL}/`),
      origin: GOODREADS_URL,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      operationName: 'RateBook',
      query: RATE_BOOK_MUTATION,
      variables: { input: { id: kcaBookId, rating } },
    }),
  });
  assertBookRated(await readWriteBody(response), response.status);
  await options.cookieStore.save(cookieJar);
};

export const createReviewActionClient = (options: SessionOptions): ReviewActionClient => {
  const cachedActions = new Map<ServerActionName, { fingerprint: string; actionHash: string }>();

  const findActionHash = async (
    client: HttpClient,
    cookieJar: CookieJar,
    chunkUrls: string[],
    actionName: ServerActionName,
  ): Promise<string> => {
    const fingerprint = chunkUrls.join('|');
    const cachedAction = cachedActions.get(actionName);
    if (cachedAction?.fingerprint === fingerprint) return cachedAction.actionHash;
    const actionHash = await discoverActionHash(client, cookieJar, chunkUrls, actionName);
    cachedActions.set(actionName, { fingerprint, actionHash });
    return actionHash;
  };

  const sendPageAction = async (
    client: HttpClient,
    cookieJar: CookieJar,
    { bookId, chunkUrls, actionName, body, assertAllowed }: PageAction,
  ): Promise<HttpResponseLike> => {
    const url = reviewEditUrl(bookId);
    const postAction = async (currentChunkUrls: string[]): Promise<HttpResponseLike> => {
      const actionHash = await findActionHash(client, cookieJar, currentChunkUrls, actionName);
      return sendWriteWithWafRecovery(client, cookieJar, url, {
        method: 'POST',
        headers: {
          ...sameOriginFetchHeaders(url),
          origin: GOODREADS_URL,
          accept: 'text/x-component',
          'content-type': 'text/plain;charset=UTF-8',
          'next-action': actionHash,
        },
        body,
      });
    };

    const firstResponse = await postAction(chunkUrls);
    if (!isActionNotFound(firstResponse)) return firstResponse;

    // Next.js sends this header before running anything; the old chunks only hold the old hash, so read the page again.
    cachedActions.delete(actionName);
    const currentPage = await fetchReviewEditPage(client, cookieJar, bookId);
    assertAllowed?.(currentPage.state);
    const secondResponse = await postAction(currentPage.chunkUrls);
    if (!isActionNotFound(secondResponse)) return secondResponse;

    cachedActions.delete(actionName);
    throw new UnexpectedPageError();
  };

  return {
    readEditState: async (bookId) => {
      const { client, cookieJar } = await openSignedInSession(options);
      return fetchReviewEditPage(client, cookieJar, bookId);
    },

    submitReview: async (input) => {
      const { bookId, chunkUrls } = input;
      const { client, cookieJar } = await openSignedInSession(options);
      const response = await sendPageAction(client, cookieJar, {
        bookId,
        chunkUrls,
        actionName: 'submitReviewFormAction',
        body: buildReviewActionBody(input),
      });
      assertReviewSaved(await readWriteBody(response), response.status);
      await options.cookieStore.save(cookieJar);
    },

    rateBook: (input) => rateBookViaGraphql(input, options),

    unshelveBook: async ({ bookId, state, chunkUrls }) => {
      assertRemovalAllowed(state);
      const { client, cookieJar } = await openSignedInSession(options);
      const response = await sendPageAction(client, cookieJar, {
        bookId,
        chunkUrls,
        actionName: 'unshelveBookAction',
        body: JSON.stringify(encodeActionValue([state.kcaBookId])),
        assertAllowed: assertRemovalAllowed,
      });
      assertBookUnshelved(await readWriteBody(response), response.status);
      await options.cookieStore.save(cookieJar);
    },
  };
};
