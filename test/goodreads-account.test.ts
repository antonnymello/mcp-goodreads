import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { Library } from '../src/domain/book.js';
import {
  GoodreadsError,
  LibraryLoadingError,
  LoginInProgressError,
} from '../src/goodreads/errors.js';
import {
  type AccountDependencies,
  createGoodreadsAccount,
} from '../src/goodreads/goodreads-account.js';
import { buildBook, buildLibrary } from './support/book.js';
import { createDeferred } from './support/deferred.js';

const WAIT_LIMIT_MS = 10;
const CACHE_LIFETIME_MS = 1_000;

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
    addBookToWantToRead: vi.fn<AccountDependencies['addBookToWantToRead']>(
      overrides.addBookToWantToRead ?? (async () => undefined),
    ),
    now: () => clock.time,
    waitLimitMs: WAIT_LIMIT_MS,
    cacheLifetimeMs: CACHE_LIFETIME_MS,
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
    expect(dependencies.addBookToWantToRead).toHaveBeenCalledWith('200');
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(1);

    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(2);
  });

  it('keeps the cached library when adding fails', async () => {
    const { account, dependencies } = createAccount({
      addBookToWantToRead: async () => {
        throw new Error('temporary failure');
      },
    });

    await account.getLibrary();
    await expect(account.addToWantToRead('200')).rejects.toThrow('temporary failure');

    await account.getLibrary();
    expect(dependencies.loadLibrary).toHaveBeenCalledTimes(1);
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
    expect(dependencies.addBookToWantToRead).not.toHaveBeenCalled();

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
      expect(dependencies.addBookToWantToRead).not.toHaveBeenCalled();
    },
  );

  it('refuses to add when the library is incomplete and the book is not found', async () => {
    const { account, dependencies } = createAccount({
      loadLibrary: async () => buildLibrary({ books: [], isComplete: false }),
    });

    await expect(account.addToWantToRead('200')).rejects.toThrow(GoodreadsError);
    expect(dependencies.addBookToWantToRead).not.toHaveBeenCalled();
  });

  it('returns loading while the library is still loading', async () => {
    const { load, loadLibrary } = createSlowLoad();
    const { account, dependencies } = createAccount({ loadLibrary });

    expect(await account.addToWantToRead('200')).toEqual({ status: 'loading', loadedBooks: 42 });
    expect(dependencies.addBookToWantToRead).not.toHaveBeenCalled();

    load.resolve(buildLibrary());
    await load.promise;
  });

  it('refuses while login is in progress', async () => {
    const { account, dependencies, signIn } = createSlowSignIn();
    await account.login();

    await expect(account.addToWantToRead('200')).rejects.toThrow(LoginInProgressError);
    expect(dependencies.addBookToWantToRead).not.toHaveBeenCalled();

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
      addBookToWantToRead: async () => {
        await writeDeferred.promise;
        hasBeenAdded = true;
      },
    });

    await account.getLibrary();
    const first = account.addToWantToRead('200');
    const second = account.addToWantToRead('200');
    await sleep(0);
    expect(dependencies.addBookToWantToRead).toHaveBeenCalledTimes(1);

    writeDeferred.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual({ status: 'added', bookId: '200', shelf: 'to-read' });
    expect(secondResult).toEqual({
      status: 'already_on_shelf',
      bookId: '200',
      shelf: 'to-read',
      title: 'Newly Shelved',
    });
    expect(dependencies.addBookToWantToRead).toHaveBeenCalledTimes(1);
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
          addBookToWantToRead: track(undefined),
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
    expect(dependencies.addBookToWantToRead).not.toHaveBeenCalled();
  });
});
