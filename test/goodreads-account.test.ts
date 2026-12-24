import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { Book, Library } from '../src/domain/book.js';
import {
  GoodreadsError,
  LibraryLoadingError,
  LoginInProgressError,
  UnexpectedPageError,
  WriteOutcomeUnknownError,
} from '../src/goodreads/errors.js';
import {
  type AccountDependencies,
  createGoodreadsAccount,
} from '../src/goodreads/goodreads-account.js';
import type { ReviewEditState } from '../src/goodreads/goodreads-review-edit.js';
import { buildBook, buildLibrary } from './support/book.js';
import { createDeferred } from './support/deferred.js';
import { buildReadingSession, buildReviewEditState, KCA_BOOK_ID } from './support/review-edit.js';

const WAIT_LIMIT_MS = 10;
const CACHE_LIFETIME_MS = 1_000;
const WRITE_FRESHNESS_MS = 100;

const createAccount = (overrides: Partial<AccountDependencies> = {}) => {
  const clock = { time: 0 };
  const dependencies = {
    signIn: vi.fn<AccountDependencies['signIn']>(overrides.signIn ?? (async () => true)),
    deleteSession: vi.fn<AccountDependencies['deleteSession']>(
      overrides.deleteSession ?? (async () => undefined),
    ),
    loadLibrary: vi.fn<AccountDependencies['loadLibrary']>(
      overrides.loadLibrary ?? (async () => buildLibrary()),
    ),
    moveBookToShelf: vi.fn<AccountDependencies['moveBookToShelf']>(
      overrides.moveBookToShelf ?? (async () => undefined),
    ),
    readReviewEditState: vi.fn<AccountDependencies['readReviewEditState']>(
      overrides.readReviewEditState ??
        (async () => ({ state: buildReviewEditState(), chunkUrls: [] })),
    ),
    submitReview: vi.fn<AccountDependencies['submitReview']>(
      overrides.submitReview ?? (async () => undefined),
    ),
    rateBook: vi.fn<AccountDependencies['rateBook']>(overrides.rateBook ?? (async () => undefined)),
    unshelveBook: vi.fn<AccountDependencies['unshelveBook']>(
      overrides.unshelveBook ?? (async () => undefined),
    ),
    now: () => clock.time,
    waitLimitMs: WAIT_LIMIT_MS,
    cacheLifetimeMs: CACHE_LIFETIME_MS,
    writeFreshnessMs: WRITE_FRESHNESS_MS,
  };
  return { account: createGoodreadsAccount(dependencies), dependencies, clock };
};

const createSlowLoad = () => {
  const load = createDeferred<Library>();
  const loadLibrary: AccountDependencies['loadLibrary'] = (onProgress) => {
    onProgress(42);
    return load.promise;
  };
  return { load, loadLibrary };
};

const createSlowSignIn = () => {
  const signIn = createDeferred<boolean>();
  return { signIn, ...createAccount({ signIn: () => signIn.promise }) };
};

describe('library cache', () => {
  it('reuses the library while it is fresh and loads it again after it expires', async () => {
    const { account, dependencies, clock } = createAccount();

    await account.getLibrary();
    clock.time = CACHE_LIFETIME_MS - 1;
    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(1);

    clock.time = CACHE_LIFETIME_MS;
    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('loads again when asked to refresh', async () => {
    const { account, dependencies } = createAccount();

    await account.getLibrary();
    await account.getLibrary({ shouldRefresh: true });

    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('shares a single load between concurrent calls', async () => {
    const { account, dependencies } = createAccount();

    const [first, second] = await Promise.all([account.getLibrary(), account.getLibrary()]);

    expect(first).toEqual(second);
    expect(dependencies.loadLibrary).toHaveBeenCalledOnce();
  });

  it('answers loading with the progress after the wait limit and ready once loaded', async () => {
    const { load, loadLibrary } = createSlowLoad();
    const { account, dependencies } = createAccount({ loadLibrary });
    const library = buildLibrary();

    expect(await account.getLibrary()).toEqual({ status: 'loading', loadedBooks: 42 });
    load.resolve(library);
    await load.promise;

    expect(await account.getLibrary()).toEqual({ status: 'ready', library });
    expect(dependencies.loadLibrary).toHaveBeenCalledOnce();
  });

  it('does not cache a failed load', async () => {
    const { account, dependencies } = createAccount();
    dependencies.loadLibrary.mockRejectedValueOnce(new Error('network down'));

    await expect(account.getLibrary()).rejects.toThrow('network down');

    expect(await account.getLibrary()).toMatchObject({ status: 'ready' });
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('reports once a load that failed after the caller stopped waiting, then retries', async () => {
    const { load, loadLibrary } = createSlowLoad();
    const { account, dependencies } = createAccount({ loadLibrary });

    await account.getLibrary();
    load.reject(new Error('late failure'));
    await sleep(0);

    await expect(account.getLibrary()).rejects.toThrow('late failure');
    expect(dependencies.loadLibrary).toHaveBeenCalledOnce();

    dependencies.loadLibrary.mockResolvedValueOnce(buildLibrary());
    expect(await account.getLibrary()).toMatchObject({ status: 'ready' });
  });

  it('reports a refresh that failed late instead of returning the old library', async () => {
    const { account, dependencies } = createAccount();
    await account.getLibrary();
    const { load, loadLibrary } = createSlowLoad();
    dependencies.loadLibrary.mockImplementationOnce(loadLibrary);

    expect(await account.getLibrary({ shouldRefresh: true })).toMatchObject({ status: 'loading' });
    load.reject(new Error('late failure'));
    await sleep(0);

    await expect(account.getLibrary()).rejects.toThrow('late failure');
  });

  it('refreshes again when the previous load finished between calls', async () => {
    const { load, loadLibrary } = createSlowLoad();
    const { account, dependencies } = createAccount({ loadLibrary });
    await account.getLibrary();
    load.resolve(buildLibrary());
    await sleep(0);

    await account.getLibrary({ shouldRefresh: true });

    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });
});

describe('login and logout', () => {
  it('passes auto by default and forwards explicit login methods', async () => {
    const { account, dependencies } = createAccount();

    await account.login();
    await account.login({ method: 'credentials' });
    await account.login({ method: 'browser' });

    expect(dependencies.signIn.mock.calls).toEqual([['auto'], ['credentials'], ['browser']]);
  });

  it.each([
    [true, 'signed_in'],
    [false, 'not_completed'],
  ])('maps a sign-in result of %s to %s', async (isSignedIn, expected) => {
    const { account } = createAccount({ signIn: async () => isSignedIn });

    expect(await account.login()).toBe(expected);
  });

  it('keeps one sign-in window open while waiting for the user', async () => {
    const { account, dependencies, signIn } = createSlowSignIn();

    expect(await account.login()).toBe('waiting_for_user');
    const secondLogin = account.login();
    signIn.resolve(true);

    expect(await secondLogin).toBe('signed_in');
    expect(dependencies.signIn).toHaveBeenCalledOnce();
  });

  it('refuses to read or sign out while the sign-in window is open', async () => {
    const { account, dependencies, signIn } = createSlowSignIn();
    await account.login();

    await expect(account.getLibrary()).rejects.toThrow(LoginInProgressError);
    await expect(account.logout()).rejects.toThrow(LoginInProgressError);
    expect(dependencies.deleteSession).not.toHaveBeenCalled();

    signIn.resolve(true);
    await sleep(0);
    expect(await account.getLibrary()).toMatchObject({ status: 'ready' });
  });

  it('can retry a failed sign-in', async () => {
    const { account, dependencies } = createAccount();
    dependencies.signIn.mockRejectedValueOnce(new Error('no browser'));

    await expect(account.login()).rejects.toThrow('no browser');

    expect(await account.login()).toBe('signed_in');
    expect(dependencies.signIn).toHaveBeenCalledTimes(2);
  });

  it('discards the cached library on login', async () => {
    const { account, dependencies } = createAccount();

    await account.getLibrary();
    await account.login();
    await account.getLibrary();

    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('clears the cache and deletes the session on logout', async () => {
    const { account, dependencies } = createAccount();

    await account.getLibrary();
    await account.logout();
    expect(dependencies.deleteSession).toHaveBeenCalledOnce();

    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it.each(['login', 'logout'] as const)(
    '%s refuses at once while a library load is still running',
    async (operation) => {
      const { load, loadLibrary } = createSlowLoad();
      const { account, dependencies } = createAccount({ loadLibrary });
      await account.getLibrary();

      await expect(account[operation]()).rejects.toThrow(LibraryLoadingError);
      expect(dependencies.signIn).not.toHaveBeenCalled();
      expect(dependencies.deleteSession).not.toHaveBeenCalled();

      load.resolve(buildLibrary());
      await account.getLibrary();
      await expect(account[operation]()).resolves.not.toThrow();
    },
  );

  it.each([
    [true, 'signed_in'],
    [false, 'not_completed'],
  ])(
    'reports a sign-in that ended with %s between calls without opening another window',
    async (isSignedIn, expected) => {
      const { account, dependencies, signIn } = createSlowSignIn();
      expect(await account.login()).toBe('waiting_for_user');

      signIn.resolve(isSignedIn);
      await sleep(0);

      expect(await account.login()).toBe(expected);
      expect(dependencies.signIn).toHaveBeenCalledOnce();
    },
  );

  it('waits for the session to be deleted before reading again', async () => {
    const deletion = createDeferred<void>();
    const { account, dependencies } = createAccount({ deleteSession: () => deletion.promise });

    const logout = account.logout();
    const library = account.getLibrary();
    await sleep(0);
    expect(dependencies.loadLibrary).not.toHaveBeenCalled();

    deletion.resolve();
    await logout;
    expect(await library).toMatchObject({ status: 'ready' });
  });

  it.each([
    ['login', 'getLibrary'],
    ['getLibrary', 'login'],
    ['login', 'logout'],
    ['logout', 'login'],
    ['getLibrary', 'logout'],
    ['logout', 'getLibrary'],
    ['logout', 'logout'],
  ] as const)(
    'never overlaps browser work when %s and %s are called together',
    async (...calls) => {
      const activity = { running: 0, highest: 0 };
      const track =
        <Result>(result: Result) =>
        async (): Promise<Result> => {
          activity.running += 1;
          activity.highest = Math.max(activity.highest, activity.running);
          await sleep(2);
          activity.running -= 1;
          return result;
        };
      const { account } = createAccount({
        signIn: track(true),
        deleteSession: track(undefined),
        loadLibrary: track(buildLibrary()),
      });

      await Promise.allSettled(calls.map((name) => account[name]()));

      expect(activity.highest).toBe(1);
    },
  );
});

describe('addToWantToRead', () => {
  it('adds a new book and invalidates the library cache', async () => {
    const { account, dependencies } = createAccount({
      loadLibrary: async () =>
        buildLibrary({
          books: [buildBook({ bookId: '100', title: 'Other Book', shelves: ['read'] })],
        }),
    });

    await account.getLibrary();
    const result = await account.addToWantToRead('200');

    expect(result).toEqual({ status: 'added', bookId: '200', shelf: 'to-read' });
    expect(dependencies.moveBookToShelf).toHaveBeenCalledWith('200', 'to-read');
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(1);

    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('discards the cached library when adding fails, because the write may have been applied', async () => {
    const { account, dependencies } = createAccount({
      moveBookToShelf: async () => {
        throw new Error('temporary failure');
      },
    });

    await account.getLibrary();
    await expect(account.addToWantToRead('200')).rejects.toThrow('temporary failure');

    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('returns already_on_shelf without writing or invalidating cache when already in to-read', async () => {
    const { account, dependencies } = createAccount({
      loadLibrary: async () =>
        buildLibrary({
          books: [
            buildBook({
              bookId: '200',
              title: 'Waiting on the Shelf',
              shelves: ['to-read', 'sci-fi'],
            }),
          ],
        }),
    });

    await account.getLibrary();
    const result = await account.addToWantToRead('200');

    expect(result).toEqual({
      status: 'already_on_shelf',
      bookId: '200',
      shelf: 'to-read',
      title: 'Waiting on the Shelf',
    });
    expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();

    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['read', ['read', 'favorites']],
    ['currently-reading', ['currently-reading']],
  ])(
    'returns already_in_library without writing when the book is already in %s',
    async (_label, shelves) => {
      const { account, dependencies } = createAccount({
        loadLibrary: async () =>
          buildLibrary({
            books: [buildBook({ bookId: '200', title: 'Protected Book', shelves })],
          }),
      });

      const result = await account.addToWantToRead('200');

      expect(result).toEqual({
        status: 'already_in_library',
        bookId: '200',
        shelves,
        title: 'Protected Book',
      });
      expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();
    },
  );

  it('refuses to add when the library is incomplete and the book is not found', async () => {
    const { account, dependencies } = createAccount({
      loadLibrary: async () => buildLibrary({ books: [], isComplete: false }),
    });

    await expect(account.addToWantToRead('200')).rejects.toThrow(GoodreadsError);
    expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();
  });

  it('refuses to add when a library book has no bookId', async () => {
    const { account, dependencies } = createAccount({
      loadLibrary: async () => buildLibrary({ books: [buildBook({ bookId: null })] }),
    });

    await expect(account.addToWantToRead('200')).rejects.toThrow(GoodreadsError);
    expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();
  });

  it('reloads a library that is cached but too old to rely on for a write', async () => {
    const { account, dependencies, clock } = createAccount();
    await account.getLibrary();
    clock.time = WRITE_FRESHNESS_MS;

    await account.addToWantToRead('200');

    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('returns loading while the library is still loading', async () => {
    const { load, loadLibrary } = createSlowLoad();
    const { account, dependencies } = createAccount({ loadLibrary });

    expect(await account.addToWantToRead('200')).toEqual({ status: 'loading', loadedBooks: 42 });
    expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();

    load.resolve(buildLibrary());
    await load.promise;
  });

  it('refuses while login is in progress', async () => {
    const { account, dependencies, signIn } = createSlowSignIn();
    await account.login();

    await expect(account.addToWantToRead('200')).rejects.toThrow(LoginInProgressError);
    expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();

    signIn.resolve(true);
    await sleep(0);
  });

  it('serializes concurrent addToWantToRead calls and revalidates after cache invalidation', async () => {
    const writeDeferred = createDeferred<void>();
    let hasBeenAdded = false;
    const { account, dependencies } = createAccount({
      loadLibrary: async () =>
        buildLibrary({
          books: hasBeenAdded
            ? [buildBook({ bookId: '200', title: 'Newly Shelved', shelves: ['to-read'] })]
            : [],
        }),
      moveBookToShelf: async () => {
        await writeDeferred.promise;
        hasBeenAdded = true;
      },
    });

    await account.getLibrary();
    const first = account.addToWantToRead('200');
    const second = account.addToWantToRead('200');
    await sleep(0);
    expect(dependencies.moveBookToShelf).toHaveBeenCalledTimes(1);

    writeDeferred.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual({ status: 'added', bookId: '200', shelf: 'to-read' });
    expect(secondResult).toEqual({
      status: 'already_on_shelf',
      bookId: '200',
      shelf: 'to-read',
      title: 'Newly Shelved',
    });
    expect(dependencies.moveBookToShelf).toHaveBeenCalledTimes(1);
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['addToWantToRead', 'getLibrary'],
    ['getLibrary', 'addToWantToRead'],
    ['addToWantToRead', 'login'],
    ['login', 'addToWantToRead'],
    ['addToWantToRead', 'logout'],
    ['logout', 'addToWantToRead'],
    ['addToWantToRead', 'addToWantToRead'],
  ] as const)(
    'never overlaps work when %s and %s are called together (cold and warm cache)',
    async (firstCall, secondCall) => {
      for (const shouldWarmCache of [false, true]) {
        const activity = { running: 0, highest: 0 };
        const track =
          <Result>(result: Result) =>
          async (): Promise<Result> => {
            activity.running += 1;
            activity.highest = Math.max(activity.highest, activity.running);
            await sleep(2);
            activity.running -= 1;
            return result;
          };
        const { account } = createAccount({
          signIn: track(true),
          deleteSession: track(undefined),
          loadLibrary: track(buildLibrary()),
          moveBookToShelf: track(undefined),
        });

        if (shouldWarmCache) {
          await account.getLibrary();
        }

        const invoke = (name: 'login' | 'logout' | 'getLibrary' | 'addToWantToRead') =>
          name === 'addToWantToRead'
            ? account.addToWantToRead('200')
            : name === 'getLibrary'
              ? account.getLibrary({ shouldRefresh: shouldWarmCache })
              : account[name]();

        await Promise.allSettled([invoke(firstCall), invoke(secondCall)]);

        expect(activity.highest).toBe(1);
      }
    },
  );

  it('normalizes leading zeros in bookId before checking existing shelves', async () => {
    const library = buildLibrary({
      books: [buildBook({ bookId: '456', title: 'Already Read', shelves: ['read'] })],
      isComplete: true,
    });
    const { account, dependencies } = createAccount({ loadLibrary: async () => library });

    expect(await account.addToWantToRead('0456')).toEqual({
      status: 'already_in_library',
      bookId: '456',
      shelves: ['read'],
      title: 'Already Read',
    });
    expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();
  });
});

describe('updateReadingStatus', () => {
  const createShelfAccount = (overrides: Partial<AccountDependencies> = {}) => {
    const shelf = { shelves: ['to-read'] };
    return createAccount({
      loadLibrary: async () =>
        buildLibrary({ books: [buildBook({ bookId: '200', title: 'Paper Boat', ...shelf })] }),
      moveBookToShelf: async (_bookId, target) => {
        shelf.shelves = [target];
      },
      ...overrides,
    });
  };

  it('moves the book and confirms it on the reloaded library', async () => {
    const { account, dependencies } = createShelfAccount();

    expect(await account.updateReadingStatus('0200', 'read')).toEqual({
      status: 'updated',
      bookId: '200',
      previousShelf: 'to-read',
      shelf: 'read',
      title: 'Paper Boat',
      startedDates: [],
      readDates: [],
    });
    expect(dependencies.moveBookToShelf.mock.calls).toEqual([['200', 'read']]);
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('does not write when already on the shelf or refused, and keeps the cache', async () => {
    const { account, dependencies } = createAccount({
      loadLibrary: async () => buildLibrary({ books: [buildBook({ bookId: '200' })] }),
    });

    expect(await account.updateReadingStatus('200', 'read')).toMatchObject({
      status: 'already_on_shelf',
    });
    expect(await account.updateReadingStatus('200', 'currently-reading')).toMatchObject({
      status: 'refused',
      reason: 'already_read',
    });
    expect(dependencies.moveBookToShelf).not.toHaveBeenCalled();
    expect(dependencies.loadLibrary).toHaveBeenCalledOnce();
  });

  it('reports unconfirmed when the reloaded library does not reflect the move', async () => {
    const { account, dependencies } = createShelfAccount({
      moveBookToShelf: async () => undefined,
    });

    expect(await account.updateReadingStatus('200', 'read')).toMatchObject({
      status: 'unconfirmed',
      shelf: 'read',
    });
    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(3);
  });

  it('reports unconfirmed when the reload fails or does not finish in time', async () => {
    const reloads: AccountDependencies['loadLibrary'][] = [
      async () => {
        throw new Error('network down');
      },
      () => new Promise<Library>(() => undefined),
    ];
    for (const reload of reloads) {
      const { account, dependencies } = createShelfAccount();
      await account.getLibrary();
      dependencies.loadLibrary.mockImplementationOnce(reload);

      expect(await account.updateReadingStatus('200', 'read')).toMatchObject({
        status: 'unconfirmed',
      });
    }
  });

  it('propagates an unknown outcome and reads the library again afterwards', async () => {
    const { account, dependencies } = createShelfAccount({
      moveBookToShelf: async () => {
        throw new WriteOutcomeUnknownError();
      },
    });

    await expect(account.updateReadingStatus('200', 'read')).rejects.toThrow(
      WriteOutcomeUnknownError,
    );
    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('sends one write when the same change is requested twice at once', async () => {
    const { account, dependencies } = createShelfAccount();

    const results = await Promise.all([
      account.updateReadingStatus('200', 'read'),
      account.updateReadingStatus('200', 'read'),
    ]);

    expect(results.map(({ status }) => status)).toEqual(['updated', 'already_on_shelf']);
    expect(dependencies.moveBookToShelf).toHaveBeenCalledOnce();
  });
});

describe('publishReview', () => {
  const input = { bookId: '200', reviewText: 'Quiet and bright.', hasSpoilers: false };

  const createReviewAccount = (
    state: Partial<ReviewEditState> = {},
    overrides: Partial<AccountDependencies> = {},
    book: Partial<Book> = {},
  ) =>
    createAccount({
      loadLibrary: async () =>
        buildLibrary({ books: [buildBook({ bookId: '200', title: 'Paper Boat', ...book })] }),
      readReviewEditState: async () => ({
        state: buildReviewEditState(state),
        chunkUrls: ['https://www.goodreads.com/_next/static/chunks/a.js'],
      }),
      ...overrides,
    });

  it('saves the review before the rating and confirms both on the reloaded library', async () => {
    const writes: string[] = [];
    const saved: Partial<Book> = {};
    const { account, dependencies } = createReviewAccount(
      {},
      {
        loadLibrary: async () =>
          buildLibrary({ books: [buildBook({ bookId: '200', title: 'Paper Boat', ...saved })] }),
        submitReview: async ({ reviewText }) => {
          writes.push('review');
          Object.assign(saved, { review: reviewText, readDates: ['2026-12-20'] });
        },
        rateBook: async (_kcaBookId, rating) => {
          writes.push('rating');
          Object.assign(saved, { myRating: rating });
        },
      },
    );
    const finishedOn = { year: 2026, month: 12, day: 20 };

    expect(await account.publishReview({ ...input, rating: 4, finishedOn })).toEqual({
      status: 'published',
      bookId: '200',
      title: 'Paper Boat',
      hasSpoilers: false,
      rating: 4,
      readDates: ['2026-12-20'],
    });
    expect(writes).toEqual(['review', 'rating']);
    expect(dependencies.rateBook).toHaveBeenCalledWith(KCA_BOOK_ID, 4);
    expect(dependencies.submitReview.mock.calls[0]?.[0].readingSessions).toMatchObject([
      { endedDate: finishedOn },
    ]);
  });

  it('refuses a book outside the library without reading the edit page', async () => {
    const { account, dependencies } = createAccount();

    expect(await account.publishReview(input)).toMatchObject({
      status: 'refused',
      reason: 'not_in_library',
    });
    expect(dependencies.readReviewEditState).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<ReviewEditState>, object]>([
    ['existing_review', { existingReviewText: 'Older text' }, {}],
    ['existing_review', { existingReviewText: input.reviewText, existingSpoilerStatus: true }, {}],
    ['existing_rating', { existingRating: 3.5 }, { rating: 4 }],
    [
      'existing_read_date',
      {
        initialReadingSessions: [
          buildReadingSession({ endedDate: { year: 2025, month: 1, day: 2 } }),
        ],
      },
      { finishedOn: { year: 2026, month: 1, day: 2 } },
    ],
    [
      'reviews_disabled',
      { featureFlags: { noReviews: true, noNewRatings: false, noNewTextReviews: false } },
      { replaceExisting: true },
    ],
    [
      'reviews_disabled',
      { featureFlags: { noReviews: false, noNewRatings: false, noNewTextReviews: true } },
      {},
    ],
    [
      'ratings_disabled',
      { featureFlags: { noReviews: false, noNewRatings: true, noNewTextReviews: false } },
      { rating: 4 },
    ],
  ])('refuses with %s without writing (%o)', async (reason, state, extraInput) => {
    const { account, dependencies } = createReviewAccount(state);

    expect(await account.publishReview({ ...input, ...extraInput })).toMatchObject({
      status: 'refused',
      reason,
    });
    expect(dependencies.submitReview).not.toHaveBeenCalled();
    expect(dependencies.rateBook).not.toHaveBeenCalled();
  });

  it('overwrites a different review and rating when asked to replace them', async () => {
    const { account, dependencies } = createReviewAccount({
      existingReviewText: 'Older text',
      existingRating: 2,
    });

    await account.publishReview({ ...input, rating: 4, replaceExisting: true });

    expect(dependencies.submitReview).toHaveBeenCalledOnce();
    expect(dependencies.rateBook).toHaveBeenCalledOnce();
  });

  it('sends nothing when everything is already published', async () => {
    const { account, dependencies } = createReviewAccount({
      existingReviewText: input.reviewText,
      existingRating: 4,
    });

    expect(await account.publishReview({ ...input, rating: 4 })).toEqual({
      status: 'already_published',
      bookId: '200',
      title: 'Paper Boat',
      hasSpoilers: false,
      rating: 4,
    });
    expect(dependencies.submitReview).not.toHaveBeenCalled();
    expect(dependencies.rateBook).not.toHaveBeenCalled();
  });

  it('sends only the rating when the review is unchanged and propagates its failure', async () => {
    const { account, dependencies } = createReviewAccount(
      { existingReviewText: input.reviewText },
      {
        rateBook: async () => {
          throw new WriteOutcomeUnknownError();
        },
      },
    );

    await expect(account.publishReview({ ...input, rating: 4 })).rejects.toThrow(
      WriteOutcomeUnknownError,
    );
    expect(dependencies.submitReview).not.toHaveBeenCalled();
  });

  it('does not rate when saving the review fails, and discards the cached library', async () => {
    const { account, dependencies } = createReviewAccount(
      {},
      {
        submitReview: async () => {
          throw new WriteOutcomeUnknownError();
        },
      },
    );

    await expect(account.publishReview({ ...input, rating: 4 })).rejects.toThrow(
      WriteOutcomeUnknownError,
    );
    expect(dependencies.rateBook).not.toHaveBeenCalled();
    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['unknown', new WriteOutcomeUnknownError()],
    ['failed', new GoodreadsError('Rejected.')],
  ])('reports a partial result with rating %s after the review is saved', async (rating, error) => {
    const { account } = createReviewAccount(
      {},
      {
        rateBook: async () => {
          throw error;
        },
      },
    );

    expect(await account.publishReview({ ...input, rating: 4 })).toMatchObject({
      status: 'partial',
      review: 'saved',
      rating,
    });
  });

  it('reports unconfirmed when the reloaded library lacks the review', async () => {
    const { account } = createReviewAccount();

    expect(await account.publishReview(input)).toMatchObject({ status: 'unconfirmed' });
  });

  it('refuses to write when the edit page lost private notes the library has', async () => {
    const { account, dependencies } = createReviewAccount({}, {}, { privateNotes: 'Secret' });

    await expect(account.publishReview(input)).rejects.toThrow(UnexpectedPageError);
    expect(dependencies.submitReview).not.toHaveBeenCalled();
  });
});

describe('removeFromLibrary', () => {
  const CHUNK_URLS = ['https://www.goodreads.com/_next/static/chunks/a.js'];
  const cleanState = { initialShelfName: 'to-read' };

  const createRemovalAccount = (
    book: Partial<Book> = {},
    state: Partial<ReviewEditState> = {},
    overrides: Partial<AccountDependencies> = {},
  ) => {
    const shelved = {
      books: [buildBook({ bookId: '200', title: 'Paper Boat', shelves: ['to-read'], ...book })],
    };
    return createAccount({
      loadLibrary: async () => buildLibrary(shelved),
      readReviewEditState: async () => ({
        state: buildReviewEditState({ ...cleanState, ...state }),
        chunkUrls: CHUNK_URLS,
      }),
      unshelveBook: async () => {
        shelved.books = [];
      },
      ...overrides,
    });
  };

  it('removes a clean to-read book and confirms it on the reloaded library', async () => {
    const { account, dependencies } = createRemovalAccount();

    expect(await account.removeFromLibrary('0200')).toEqual({
      status: 'removed',
      bookId: '200',
      title: 'Paper Boat',
      previousShelves: ['to-read'],
    });
    expect(dependencies.unshelveBook.mock.calls).toEqual([
      [{ bookId: '200', state: buildReviewEditState(cleanState), chunkUrls: CHUNK_URLS }],
    ]);
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it.each<[string, Partial<Book>, Partial<ReviewEditState>]>([
    ['shelves (read)', { shelves: ['read'] }, { initialShelfName: null }],
    ['shelves (to-read, read)', {}, { initialShelfName: 'read' }],
    ['shelves (to-read, did-not-finish)', { shelves: ['to-read', 'did-not-finish'] }, {}],
    ['rating (3)', { myRating: 3 }, {}],
    ['rating (4)', {}, { existingRating: 4 }],
    ['review', { review: 'Quiet.' }, {}],
    ['review', {}, { existingReviewText: 'Quiet.' }],
    ['reading dates', { startedDates: ['2026-01'] }, {}],
    ['reading dates', { readDates: ['2026-01-01'] }, {}],
    ['reading dates', {}, { initialReadingSessions: [buildReadingSession()] }],
    ['private notes', { privateNotes: 'Secret' }, {}],
    ['private notes', {}, { initialPrivateNotes: 'Secret' }],
  ])('refuses to lose %s until confirmed (library %o, page %o)', async (risk, book, state) => {
    const { account, dependencies } = createRemovalAccount(book, state);

    const refusal = await account.removeFromLibrary('200');

    expect(refusal).toMatchObject({
      status: 'refused',
      bookId: '200',
      reason: 'requires_data_loss_confirmation',
      title: 'Paper Boat',
      dataAtRisk: [risk],
      message: expect.stringContaining(risk),
    });
    expect(JSON.stringify(refusal)).not.toMatch(/Secret|Quiet/);
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();

    expect(await account.removeFromLibrary('200', { confirmDataLoss: true })).toMatchObject({
      status: 'removed',
    });
    expect(dependencies.unshelveBook).toHaveBeenCalledOnce();
  });

  it('ignores blank reviews and notes', async () => {
    const { account } = createRemovalAccount(
      { review: ' ', privateNotes: '\n' },
      { existingReviewText: '', initialPrivateNotes: ' ' },
    );

    expect(await account.removeFromLibrary('200')).toMatchObject({ status: 'removed' });
  });

  it('answers not_in_library without reading the page when the library proves it', async () => {
    const { account, dependencies } = createAccount();

    expect(await account.removeFromLibrary('200', { confirmDataLoss: true })).toEqual({
      status: 'not_in_library',
      bookId: '200',
    });
    expect(dependencies.readReviewEditState).not.toHaveBeenCalled();
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();
  });

  it('answers not_in_library and discards the cache when Goodreads already removed it', async () => {
    const { account, dependencies } = createRemovalAccount(
      { shelves: ['read'], myRating: 5 },
      { hasViewerShelving: false },
    );

    expect(await account.removeFromLibrary('200')).toEqual({
      status: 'not_in_library',
      bookId: '200',
    });
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();
    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it.each([
    buildLibrary({ isComplete: false }),
    buildLibrary({ books: [buildBook({ bookId: null })] }),
  ])('refuses a missing book when the library cannot prove its absence', async (library) => {
    const { account, dependencies } = createAccount({ loadLibrary: async () => library });

    expect(await account.removeFromLibrary('200', { confirmDataLoss: true })).toMatchObject({
      status: 'refused',
      bookId: '200',
      reason: 'incomplete_library',
    });
    expect(dependencies.readReviewEditState).not.toHaveBeenCalled();
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();
  });

  it.each<[string, AccountDependencies['loadLibrary']]>([
    [
      'still shows the book',
      async () => buildLibrary({ books: [buildBook({ bookId: '200', shelves: ['to-read'] })] }),
    ],
    ['is incomplete', async () => buildLibrary({ isComplete: false })],
    [
      'has an unidentified book',
      async () => buildLibrary({ books: [buildBook({ bookId: null })] }),
    ],
    [
      'fails to load',
      async () => {
        throw new Error('network down');
      },
    ],
  ])('reports unconfirmed when the reloaded library %s', async (_label, reload) => {
    const { account, dependencies } = createRemovalAccount();
    await account.getLibrary();
    dependencies.loadLibrary.mockImplementationOnce(reload);

    expect(await account.removeFromLibrary('200')).toEqual({
      status: 'unconfirmed',
      bookId: '200',
      title: 'Paper Boat',
      message: expect.stringContaining('Do not repeat the operation'),
    });
    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(3);
    expect(dependencies.unshelveBook).toHaveBeenCalledOnce();
  });

  it('reports unconfirmed when the reload does not finish in time', async () => {
    const { account, dependencies } = createRemovalAccount();
    await account.getLibrary();
    dependencies.loadLibrary.mockImplementationOnce(() => new Promise<Library>(() => undefined));

    expect(await account.removeFromLibrary('200')).toMatchObject({ status: 'unconfirmed' });
  });

  it.each([new WriteOutcomeUnknownError(), new GoodreadsError('Rejected.')])(
    'propagates %s once and reads the library again afterwards',
    async (error) => {
      const { account, dependencies } = createRemovalAccount(
        {},
        {},
        {
          unshelveBook: async () => {
            throw error;
          },
        },
      );

      await expect(account.removeFromLibrary('200')).rejects.toBe(error);
      expect(dependencies.unshelveBook).toHaveBeenCalledOnce();
      await account.getLibrary();
      expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
    },
  );

  it('does not write when the edit page cannot be read', async () => {
    const { account, dependencies } = createRemovalAccount(
      {},
      {},
      {
        readReviewEditState: async () => {
          throw new UnexpectedPageError();
        },
      },
    );

    await expect(account.removeFromLibrary('200', { confirmDataLoss: true })).rejects.toThrow(
      UnexpectedPageError,
    );
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();
  });

  it('reloads a cached library that is too old to rely on for a removal', async () => {
    const { account, dependencies, clock } = createRemovalAccount();
    await account.getLibrary();
    dependencies.loadLibrary.mockResolvedValueOnce(
      buildLibrary({ books: [buildBook({ bookId: '200', shelves: ['read'] })] }),
    );
    clock.time = WRITE_FRESHNESS_MS;

    expect(await account.removeFromLibrary('200')).toMatchObject({ status: 'refused' });
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();
  });

  it('returns loading while the library is still loading', async () => {
    const { load, loadLibrary } = createSlowLoad();
    const { account, dependencies } = createAccount({ loadLibrary });

    expect(await account.removeFromLibrary('200')).toEqual({ status: 'loading', loadedBooks: 42 });
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();

    load.resolve(buildLibrary());
    await load.promise;
  });

  it('refuses while login is in progress', async () => {
    const { account, dependencies, signIn } = createSlowSignIn();
    await account.login();

    await expect(account.removeFromLibrary('200')).rejects.toThrow(LoginInProgressError);
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();

    signIn.resolve(true);
    await sleep(0);
  });

  it('sends one removal when the same book is removed twice at once', async () => {
    const { account, dependencies } = createRemovalAccount();

    const results = await Promise.all([
      account.removeFromLibrary('200'),
      account.removeFromLibrary('200'),
    ]);

    expect(results.map(({ status }) => status)).toEqual(['removed', 'not_in_library']);
    expect(dependencies.unshelveBook).toHaveBeenCalledOnce();
  });

  it('waits for another write and judges the removal by its result', async () => {
    const book = { shelves: ['to-read'] };
    const { account, dependencies } = createAccount({
      loadLibrary: async () => buildLibrary({ books: [buildBook({ bookId: '200', ...book })] }),
      moveBookToShelf: async (_bookId, shelf) => {
        await sleep(1);
        book.shelves = [shelf];
      },
      readReviewEditState: async () => ({
        state: buildReviewEditState({ initialShelfName: null }),
        chunkUrls: CHUNK_URLS,
      }),
    });

    const [update, removal] = await Promise.all([
      account.updateReadingStatus('200', 'read'),
      account.removeFromLibrary('200'),
    ]);

    expect(update).toMatchObject({ status: 'updated' });
    expect(removal).toMatchObject({ status: 'refused', dataAtRisk: ['shelves (read)'] });
    expect(dependencies.unshelveBook).not.toHaveBeenCalled();
  });
});
