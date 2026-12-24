import type { Library } from '../domain/book.js';
import { createBackgroundTask, STILL_RUNNING } from './background-task.js';
import { LibraryLoadingError, LoginInProgressError } from './errors.js';

export type LoginMethod = 'auto' | 'credentials' | 'browser';

export type LoginStatus = 'signed_in' | 'waiting_for_user' | 'not_completed';

export type LibraryResult =
  { status: 'ready'; library: Library } | { status: 'loading'; loadedBooks: number };

export type AccountDependencies = {
  signIn: (method: LoginMethod) => Promise<boolean>;
  deleteSession: () => Promise<void>;
  loadLibrary: (onProgress: (loadedBooks: number) => void) => Promise<Library>;
  now: () => number;
  waitLimitMs: number;
  cacheLifetimeMs: number;
};

export type GoodreadsAccount = {
  login: (options?: { method?: LoginMethod }) => Promise<LoginStatus>;
  logout: () => Promise<void>;
  getLibrary: (options?: { shouldRefresh?: boolean }) => Promise<LibraryResult>;
};

export const createGoodreadsAccount = (dependencies: AccountDependencies): GoodreadsAccount => {
  const { signIn, deleteSession, loadLibrary, now, waitLimitMs, cacheLifetimeMs } = dependencies;
  let cachedLibrary: { library: Library; loadedAt: number } | null = null;
  let loadedBooks = 0;
  let pendingDeletion: Promise<void> | null = null;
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

  const freshLibrary = (): Library | null => {
    if (cachedLibrary === null) return null;
    return now() - cachedLibrary.loadedAt < cacheLifetimeMs ? cachedLibrary.library : null;
  };

  // Each operation checks the others and starts without awaiting in between, or parallel calls would overlap.
  return {
    login: async ({ method = 'auto' } = {}) => {
      while (pendingDeletion !== null) await pendingDeletion;
      if (libraryTask.isRunning()) throw new LibraryLoadingError();
      libraryTask.discardOutcome();
      if (!loginTask.isRunning()) pendingLoginMethod = method;
      const isSignedIn = await loginTask.waitForOutcome();
      if (isSignedIn === STILL_RUNNING) return 'waiting_for_user';
      return isSignedIn ? 'signed_in' : 'not_completed';
    },

    logout: async () => {
      while (pendingDeletion !== null) await pendingDeletion;
      if (loginTask.isRunning()) throw new LoginInProgressError();
      if (libraryTask.isRunning()) throw new LibraryLoadingError();
      loginTask.discardOutcome();
      libraryTask.discardOutcome();
      cachedLibrary = null;
      const deletion = deleteSession();
      pendingDeletion = deletion
        .catch(() => undefined)
        .finally(() => {
          pendingDeletion = null;
        });
      await deletion;
    },

    getLibrary: async ({ shouldRefresh = false } = {}) => {
      while (pendingDeletion !== null) await pendingDeletion;
      if (loginTask.isRunning()) throw new LoginInProgressError();
      loginTask.discardOutcome();

      const hasLoadToDeliver = libraryTask.isRunning() || libraryTask.hasUndeliveredFailure();
      if (!hasLoadToDeliver) {
        libraryTask.discardOutcome();
        const library = freshLibrary();
        if (library !== null && !shouldRefresh) return { status: 'ready', library };
      }

      const result = await libraryTask.waitForOutcome();
      return result === STILL_RUNNING
        ? { status: 'loading', loadedBooks }
        : { status: 'ready', library: result };
    },
  };
};
