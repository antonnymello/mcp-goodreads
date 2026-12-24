import {
  type Book,
  canProveAbsence,
  findBookById,
  type Library,
  normalizeBookId,
  type PartialDate,
} from '../domain/book.js';
import {
  type CalendarDate,
  evaluateLibraryRemoval,
  evaluateReadingStatusTransition,
  type LibraryRemovalInput,
  type ReadingStatusRefusal,
  type ReadingStatusShelf,
  type TargetReadingStatus,
} from '../domain/reading-status.js';
import { createBackgroundTask, STILL_RUNNING } from './background-task.js';
import {
  GoodreadsError,
  LibraryLoadingError,
  LoginInProgressError,
  WriteOutcomeUnknownError,
} from './errors.js';
import {
  assertEditStateMatchesLibrary,
  buildNextReadingSessions,
  type PublishReviewHttpInput,
  type ReviewEditPage,
  type ReviewEditState,
  type UnshelveBookHttpInput,
} from './goodreads-review-edit.js';

export type LoginMethod = 'auto' | 'credentials' | 'browser';

export type LoginStatus = 'signed_in' | 'waiting_for_user' | 'not_completed';

export type LibraryResult =
  { status: 'ready'; library: Library } | { status: 'loading'; loadedBooks: number };

export type AddToWantToReadResult =
  | { status: 'added'; bookId: string; shelf: 'to-read' }
  | { status: 'already_on_shelf'; bookId: string; shelf: 'to-read'; title: string }
  | { status: 'already_in_library'; bookId: string; shelves: string[]; title: string }
  | { status: 'loading'; loadedBooks: number };

export type UpdateReadingStatusResult =
  | {
      status: 'updated';
      bookId: string;
      previousShelf: ReadingStatusShelf | null;
      shelf: TargetReadingStatus;
      title: string;
      startedDates: PartialDate[];
      readDates: PartialDate[];
    }
  | { status: 'unconfirmed'; bookId: string; shelf: TargetReadingStatus; message: string }
  | { status: 'already_on_shelf'; bookId: string; shelf: TargetReadingStatus; title: string }
  | (Omit<ReadingStatusRefusal, 'outcome'> & { status: 'refused'; bookId: string })
  | { status: 'loading'; loadedBooks: number };

export type PublishReviewInput = {
  bookId: string;
  reviewText: string;
  hasSpoilers: boolean;
  rating?: number | undefined;
  finishedOn?: CalendarDate | undefined;
  replaceExisting?: boolean | undefined;
};

export type PublishReviewRefusalReason =
  | 'not_in_library'
  | 'reviews_disabled'
  | 'ratings_disabled'
  | 'existing_review'
  | 'existing_rating'
  | 'existing_read_date';

export type PublishReviewResult =
  | {
      status: 'published';
      bookId: string;
      title: string;
      hasSpoilers: boolean;
      rating: number | null;
      readDates: PartialDate[];
    }
  | {
      status: 'already_published';
      bookId: string;
      title: string;
      hasSpoilers: boolean;
      rating: number | null;
    }
  | {
      status: 'partial';
      bookId: string;
      title: string;
      review: 'saved';
      rating: 'unknown' | 'failed';
      message: string;
    }
  | { status: 'unconfirmed'; bookId: string; title: string; message: string }
  | {
      status: 'refused';
      bookId: string;
      reason: PublishReviewRefusalReason;
      message: string;
      title?: string;
    }
  | { status: 'loading'; loadedBooks: number };

export type RemoveFromLibraryResult =
  | { status: 'removed'; bookId: string; title: string; previousShelves: string[] }
  | { status: 'not_in_library'; bookId: string }
  | {
      status: 'refused';
      bookId: string;
      reason: 'requires_data_loss_confirmation' | 'incomplete_library';
      message: string;
      title?: string;
      shelves?: string[];
      dataAtRisk?: string[];
    }
  | { status: 'unconfirmed'; bookId: string; title: string; message: string }
  | { status: 'loading'; loadedBooks: number };

export type AccountDependencies = {
  signIn: (method: LoginMethod) => Promise<boolean>;
  deleteSession: () => Promise<void>;
  loadLibrary: (onProgress: (loadedBooks: number) => void) => Promise<Library>;
  moveBookToShelf: (bookId: string, shelf: ReadingStatusShelf) => Promise<void>;
  readReviewEditState: (bookId: string) => Promise<ReviewEditPage>;
  submitReview: (input: PublishReviewHttpInput) => Promise<void>;
  rateBook: (kcaBookId: string, rating: number) => Promise<void>;
  unshelveBook: (input: UnshelveBookHttpInput) => Promise<void>;
  now: () => number;
  waitLimitMs: number;
  cacheLifetimeMs: number;
  /** Maximum age of the library a write may rely on; defaults to cacheLifetimeMs. */
  writeFreshnessMs?: number;
};

export type GoodreadsAccount = {
  login: (options?: { method?: LoginMethod }) => Promise<LoginStatus>;
  logout: () => Promise<void>;
  getLibrary: (options?: { shouldRefresh?: boolean }) => Promise<LibraryResult>;
  addToWantToRead: (bookId: string) => Promise<AddToWantToReadResult>;
  updateReadingStatus: (
    bookId: string,
    status: TargetReadingStatus,
  ) => Promise<UpdateReadingStatusResult>;
  publishReview: (input: PublishReviewInput) => Promise<PublishReviewResult>;
  removeFromLibrary: (
    bookId: string,
    options?: { confirmDataLoss?: boolean },
  ) => Promise<RemoveFromLibraryResult>;
};

const UNCONFIRMED_MESSAGE =
  'Goodreads accepted the change, but the library does not show it yet. Do not repeat the operation: read the library again with refresh to check it.';

const UNCONFIRMED_REMOVAL_MESSAGE =
  'Goodreads accepted the removal, but the library could not confirm it yet. Do not repeat the operation: check the book on Goodreads or read the library again with refresh.';

const comparableText = (text: string | null): string =>
  (text ?? '').replaceAll('\r\n', '\n').trim();

const toIsoDate = ({ year, month, day }: CalendarDate): PartialDate =>
  `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

type ReviewPlan =
  | { outcome: 'refused'; reason: PublishReviewRefusalReason; message: string }
  | {
      outcome: 'ready';
      shouldSubmitReview: boolean;
      ratingToSave: number | null;
      readingSessions: ReviewEditState['initialReadingSessions'];
    };

const planReview = (state: ReviewEditState, input: PublishReviewInput): ReviewPlan => {
  const { reviewText, hasSpoilers, rating, finishedOn, replaceExisting = false } = input;
  const { featureFlags, existingReviewText, existingSpoilerStatus, existingRating } = state;
  const refuse = (reason: PublishReviewRefusalReason, message: string): ReviewPlan => ({
    outcome: 'refused',
    reason,
    message,
  });

  if (featureFlags.noReviews || featureFlags.noNewTextReviews) {
    return refuse('reviews_disabled', 'Goodreads is not accepting reviews for this book.');
  }
  if (rating !== undefined && featureFlags.noNewRatings) {
    return refuse('ratings_disabled', 'Goodreads is not accepting ratings for this book.');
  }

  const existingText = comparableText(existingReviewText);
  const hasReviewChanged =
    existingText !== comparableText(reviewText) || existingSpoilerStatus !== hasSpoilers;
  if (existingText !== '' && hasReviewChanged && !replaceExisting) {
    return refuse(
      'existing_review',
      'This book already has a different review. Show the user the current one and ask before calling again with replace_existing.',
    );
  }

  const hasRatingChanged = rating !== undefined && rating !== existingRating;
  if (existingRating !== null && hasRatingChanged && !replaceExisting) {
    return refuse(
      'existing_rating',
      `This book is already rated ${existingRating}. Ask the user before calling again with replace_existing.`,
    );
  }

  const nextSessions = buildNextReadingSessions(state, finishedOn, replaceExisting);
  if (nextSessions.outcome === 'refused') {
    return refuse(
      nextSessions.reason,
      'This book already has a different finish date. Ask the user before calling again with replace_existing.',
    );
  }

  return {
    outcome: 'ready',
    shouldSubmitReview: hasReviewChanged || nextSessions.hasChanged,
    ratingToSave: hasRatingChanged ? rating : null,
    readingSessions: nextSessions.readingSessions,
  };
};

const isReviewConfirmed = (book: Book, { rating, finishedOn }: PublishReviewInput): boolean =>
  book.review !== null &&
  (rating === undefined || book.myRating === rating) &&
  (finishedOn === undefined || book.readDates.includes(toIsoDate(finishedOn)));

/** Either source may miss data the other one has, so anything found in one of them counts as at risk. */
const describeRemoval = (book: Book, state: ReviewEditState): LibraryRemovalInput => {
  const { title, shelves, myRating, review, privateNotes, startedDates, readDates } = book;
  const { initialShelfName, existingRating, existingReviewText } = state;
  const hasText = (text: string | null): boolean => comparableText(text) !== '';
  const rscShelf = initialShelfName === null ? '' : initialShelfName.trim();
  return {
    title,
    shelves: [...new Set([...shelves, ...(rscShelf === '' ? [] : [rscShelf])])],
    rating: myRating ?? existingRating,
    hasReview: hasText(review) || hasText(existingReviewText),
    hasDates:
      startedDates.length > 0 || readDates.length > 0 || state.initialReadingSessions.length > 0,
    hasPrivateNotes: hasText(privateNotes) || hasText(state.initialPrivateNotes),
  };
};

const describeRatingFailure = (
  error: unknown,
): Pick<Extract<PublishReviewResult, { status: 'partial' }>, 'rating' | 'message'> => {
  const details = error instanceof GoodreadsError ? ` ${error.message}` : '';
  return error instanceof WriteOutcomeUnknownError
    ? {
        rating: 'unknown',
        message: `The review was saved, but the rating may not have been.${details}`,
      }
    : { rating: 'failed', message: `The review was saved, but the rating was not.${details}` };
};

export const createGoodreadsAccount = (dependencies: AccountDependencies): GoodreadsAccount => {
  const {
    signIn,
    deleteSession,
    loadLibrary,
    moveBookToShelf,
    readReviewEditState,
    submitReview,
    rateBook,
    unshelveBook,
    now,
    waitLimitMs,
    cacheLifetimeMs,
    writeFreshnessMs = cacheLifetimeMs,
  } = dependencies;
  let cachedLibrary: { library: Library; loadedAt: number } | null = null;
  let loadedBooks = 0;
  let pendingDeletion: Promise<void> | null = null;
  let pendingWrite: Promise<void> | null = null;
  let pendingLoginMethod: LoginMethod = 'auto';

  const loginTask = createBackgroundTask(async () => {
    cachedLibrary = null;
    return signIn(pendingLoginMethod);
  }, waitLimitMs);

  const libraryTask = createBackgroundTask(async () => {
    loadedBooks = 0;
    const library = await loadLibrary((count) => {
      loadedBooks = count;
    });
    cachedLibrary = { library, loadedAt: now() };
    return library;
  }, waitLimitMs);

  const freshLibrary = (maximumAgeMs: number): Library | null => {
    if (cachedLibrary === null) return null;
    return now() - cachedLibrary.loadedAt < maximumAgeMs ? cachedLibrary.library : null;
  };

  const remainingWaitMs = (startedAt: number): number =>
    Math.max(0, waitLimitMs - (now() - startedAt));

  const runExclusiveWrite = async <Result>(
    startedAt: number,
    operation: (library: Library) => Promise<Result>,
  ): Promise<Result | { status: 'loading'; loadedBooks: number }> => {
    while (true) {
      while (pendingDeletion !== null || pendingWrite !== null) {
        await (pendingDeletion ?? pendingWrite);
      }
      if (loginTask.isRunning()) throw new LoginInProgressError();
      loginTask.discardOutcome();

      let library: Library | null = null;
      const hasLoadToDeliver = libraryTask.isRunning() || libraryTask.hasUndeliveredFailure();
      if (!hasLoadToDeliver) {
        libraryTask.discardOutcome();
        library = freshLibrary(writeFreshnessMs);
      }

      if (library === null) {
        const result = await libraryTask.waitForOutcome(remainingWaitMs(startedAt));
        if (result === STILL_RUNNING) return { status: 'loading', loadedBooks };
        if (
          pendingDeletion !== null ||
          pendingWrite !== null ||
          loginTask.isRunning() ||
          libraryTask.isRunning() ||
          cachedLibrary === null
        ) {
          continue;
        }
        library = result;
      }

      const verifiedLibrary = library;
      const writeOperation = (async () => {
        try {
          return await operation(verifiedLibrary);
        } finally {
          pendingWrite = null;
        }
      })();
      pendingWrite = writeOperation.then(
        () => undefined,
        () => undefined,
      );
      return writeOperation;
    }
  };

  // A failed request may still have been applied, so the cached library is stale either way.
  const sendWrite = async (send: () => Promise<void>): Promise<void> => {
    try {
      await send();
    } finally {
      cachedLibrary = null;
    }
  };

  const reloadConfirmedLibrary = async (
    startedAt: number,
    isConfirmed: (library: Library) => boolean,
  ): Promise<Library | null> => {
    try {
      libraryTask.discardOutcome();
      const library = await libraryTask.waitForOutcome(remainingWaitMs(startedAt));
      if (library === STILL_RUNNING) return null;
      if (isConfirmed(library)) return library;
      cachedLibrary = null;
      return null;
    } catch {
      return null;
    }
  };

  const reloadConfirmedBook = async (
    startedAt: number,
    bookId: string,
    isConfirmed: (book: Book) => boolean,
  ): Promise<Book | null> => {
    const library = await reloadConfirmedLibrary(startedAt, (reloaded) => {
      const book = findBookById(reloaded, bookId);
      return book !== null && isConfirmed(book);
    });
    return library === null ? null : findBookById(library, bookId);
  };

  // Each operation checks the others and starts without awaiting in between, or parallel calls would overlap.
  return {
    login: async ({ method = 'auto' } = {}) => {
      while (pendingDeletion !== null || pendingWrite !== null) {
        await (pendingDeletion ?? pendingWrite);
      }
      if (libraryTask.isRunning()) throw new LibraryLoadingError();
      libraryTask.discardOutcome();
      if (!loginTask.isRunning()) pendingLoginMethod = method;
      const isSignedIn = await loginTask.waitForOutcome();
      if (isSignedIn === STILL_RUNNING) return 'waiting_for_user';
      return isSignedIn ? 'signed_in' : 'not_completed';
    },

    logout: async () => {
      while (pendingDeletion !== null || pendingWrite !== null) {
        await (pendingDeletion ?? pendingWrite);
      }
      if (loginTask.isRunning()) throw new LoginInProgressError();
      if (libraryTask.isRunning()) throw new LibraryLoadingError();
      loginTask.discardOutcome();
      libraryTask.discardOutcome();
      cachedLibrary = null;
      const deletion = (async () => {
        try {
          await deleteSession();
        } finally {
          pendingDeletion = null;
        }
      })();
      pendingDeletion = deletion.catch(() => undefined);
      await deletion;
    },

    getLibrary: async ({ shouldRefresh = false } = {}) => {
      while (pendingDeletion !== null || pendingWrite !== null) {
        await (pendingDeletion ?? pendingWrite);
      }
      if (loginTask.isRunning()) throw new LoginInProgressError();
      loginTask.discardOutcome();

      const hasLoadToDeliver = libraryTask.isRunning() || libraryTask.hasUndeliveredFailure();
      if (!hasLoadToDeliver) {
        libraryTask.discardOutcome();
        const library = freshLibrary(cacheLifetimeMs);
        if (library !== null && !shouldRefresh) return { status: 'ready', library };
      }

      const result = await libraryTask.waitForOutcome();
      return result === STILL_RUNNING
        ? { status: 'loading', loadedBooks }
        : { status: 'ready', library: result };
    },

    addToWantToRead: async (rawBookId) => {
      const bookId = normalizeBookId(rawBookId);
      return runExclusiveWrite<AddToWantToReadResult>(now(), async (library) => {
        const existingBook = findBookById(library, bookId);
        if (existingBook !== null) {
          const { title, shelves } = existingBook;
          return shelves.includes('to-read')
            ? { status: 'already_on_shelf', bookId, shelf: 'to-read', title }
            : { status: 'already_in_library', bookId, shelves, title };
        }
        if (!canProveAbsence(library)) {
          throw new GoodreadsError(
            'Could not verify your full library, so refused to add this book to to-read to avoid overwriting an existing shelf.',
          );
        }

        await sendWrite(() => moveBookToShelf(bookId, 'to-read'));
        return { status: 'added', bookId, shelf: 'to-read' };
      });
    },

    updateReadingStatus: async (rawBookId, status) => {
      const bookId = normalizeBookId(rawBookId);
      const startedAt = now();
      return runExclusiveWrite<UpdateReadingStatusResult>(startedAt, async (library) => {
        const transition = evaluateReadingStatusTransition(library, bookId, status);
        if (transition.outcome === 'refused') {
          const { outcome: _outcome, ...refusal } = transition;
          return { status: 'refused', bookId, ...refusal };
        }
        if (transition.outcome === 'already_on_shelf') {
          const { shelf, title } = transition;
          return { status: 'already_on_shelf', bookId, shelf, title };
        }

        await sendWrite(() => moveBookToShelf(bookId, status));
        const book = await reloadConfirmedBook(startedAt, bookId, ({ shelves }) =>
          shelves.includes(status),
        );
        if (book === null) {
          return { status: 'unconfirmed', bookId, shelf: status, message: UNCONFIRMED_MESSAGE };
        }
        const { title, startedDates, readDates } = book;
        const { previousShelf } = transition;
        return {
          status: 'updated',
          bookId,
          previousShelf,
          shelf: status,
          title,
          startedDates,
          readDates,
        };
      });
    },

    publishReview: async (input) => {
      const bookId = normalizeBookId(input.bookId);
      const { reviewText, hasSpoilers } = input;
      const startedAt = now();
      return runExclusiveWrite<PublishReviewResult>(startedAt, async (library) => {
        const existingBook = findBookById(library, bookId);
        if (existingBook === null) {
          return {
            status: 'refused',
            bookId,
            reason: 'not_in_library',
            message: canProveAbsence(library)
              ? 'This book is not in the library. Add it to a shelf before publishing a review.'
              : 'Could not find this book, and the library could not be fully verified. Check it on Goodreads before publishing a review.',
          };
        }

        const { title } = existingBook;
        const { state, chunkUrls } = await readReviewEditState(bookId);
        assertEditStateMatchesLibrary(state, existingBook);
        const plan = planReview(state, input);
        if (plan.outcome === 'refused') {
          const { reason, message } = plan;
          return { status: 'refused', bookId, title, reason, message };
        }

        const { shouldSubmitReview, ratingToSave, readingSessions } = plan;
        if (!shouldSubmitReview && ratingToSave === null) {
          const { existingRating } = state;
          return {
            status: 'already_published',
            bookId,
            title,
            hasSpoilers,
            rating: existingRating,
          };
        }

        if (shouldSubmitReview) {
          await sendWrite(() =>
            submitReview({ bookId, state, chunkUrls, reviewText, hasSpoilers, readingSessions }),
          );
        }
        if (ratingToSave !== null) {
          try {
            await sendWrite(() => rateBook(state.kcaBookId, ratingToSave));
          } catch (error) {
            if (!shouldSubmitReview) throw error;
            const failure = describeRatingFailure(error);
            return { status: 'partial', bookId, title, review: 'saved', ...failure };
          }
        }

        const book = await reloadConfirmedBook(startedAt, bookId, (reloadedBook) =>
          isReviewConfirmed(reloadedBook, input),
        );
        if (book === null) {
          return { status: 'unconfirmed', bookId, title, message: UNCONFIRMED_MESSAGE };
        }
        const { myRating, readDates } = book;
        return { status: 'published', bookId, title, hasSpoilers, rating: myRating, readDates };
      });
    },

    removeFromLibrary: async (rawBookId, { confirmDataLoss = false } = {}) => {
      const bookId = normalizeBookId(rawBookId);
      const startedAt = now();
      return runExclusiveWrite<RemoveFromLibraryResult>(startedAt, async (library) => {
        const existingBook = findBookById(library, bookId);
        if (existingBook === null) {
          if (canProveAbsence(library)) return { status: 'not_in_library', bookId };
          return {
            status: 'refused',
            bookId,
            reason: 'incomplete_library',
            message:
              'Could not find this book, and the library could not be fully verified. Nothing was removed: check the book on Goodreads.',
          };
        }

        const { state, chunkUrls } = await readReviewEditState(bookId);
        if (!state.hasViewerShelving) {
          cachedLibrary = null;
          return { status: 'not_in_library', bookId };
        }

        const removal = describeRemoval(existingBook, state);
        const { title, shelves } = removal;
        const decision = evaluateLibraryRemoval(removal, confirmDataLoss);
        if (decision.outcome === 'refused') {
          const { reason, message, dataAtRisk } = decision;
          return { status: 'refused', bookId, reason, message, title, shelves, dataAtRisk };
        }

        await sendWrite(() => unshelveBook({ bookId, state, chunkUrls }));
        const reloadedLibrary = await reloadConfirmedLibrary(
          startedAt,
          (reloaded) => canProveAbsence(reloaded) && findBookById(reloaded, bookId) === null,
        );
        if (reloadedLibrary === null) {
          return { status: 'unconfirmed', bookId, title, message: UNCONFIRMED_REMOVAL_MESSAGE };
        }
        return { status: 'removed', bookId, title, previousShelves: shelves };
      });
    },
  };
};
