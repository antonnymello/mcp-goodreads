import type { Library } from '../domain/book.js';
import { createBackgroundTask, STILL_RUNNING } from './background-task.js';
import { GoodreadsError, LibraryLoadingError, LoginInProgressError } from './errors.js';

export type LoginMethod = 'auto' | 'credentials' | 'browser';

export type LoginStatus = 'signed_in' | 'waiting_for_user' | 'not_completed';

export type LibraryResult =
  { status: 'ready'; library: Library } | { status: 'loading'; loadedBooks: number };

export type AddToWantToReadResult =
  | { status: 'added'; bookId: string; shelf: 'to-read' }
  | { status: 'already_on_shelf'; bookId: string; shelf: 'to-read'; title: string }
  | { status: 'already_in_library'; bookId: string; shelves: string[]; title: string }
  | { status: 'loading'; loadedBooks: number };

export type AccountDependencies = {
  signIn: (method: LoginMethod) => Promise<boolean>;
  deleteSession: () => Promise<void>;
  loadLibrary: (onProgress: (loadedBooks: number) => void) => Promise<Library>;
  addBookToWantToRead: (bookId: string) => Promise<void>;
  now: () => number;
  waitLimitMs: number;
  cacheLifetimeMs: number;
};

export type GoodreadsAccount = {
  login: (options?: { method?: LoginMethod }) => Promise<LoginStatus>;
  logout: () => Promise<void>;
  getLibrary: (options?: { shouldRefresh?: boolean }) => Promise<LibraryResult>;
  addToWantToRead: (bookId: string) => Promise<AddToWantToReadResult>;
};

const normalizeBookId = (bookId: string): string => bookId.replace(/^0+(?=\d)/, '');

export const createGoodreadsAccount = (dependencies: AccountDependencies): GoodreadsAccount => {
  const {
    signIn,
    deleteSession,
    loadLibrary,
    addBookToWantToRead,
    now,
    waitLimitMs,
    cacheLifetimeMs,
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

  const freshLibrary = (): Library | null => {
    if (cachedLibrary === null) return null;
    return now() - cachedLibrary.loadedAt < cacheLifetimeMs ? cachedLibrary.library : null;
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
        const library = freshLibrary();
        if (library !== null && !shouldRefresh) return { status: 'ready', library };
      }

      const result = await libraryTask.waitForOutcome();
      return result === STILL_RUNNING
        ? { status: 'loading', loadedBooks }
        : { status: 'ready', library: result };
    },

    addToWantToRead: async (rawBookId) => {
      const bookId = normalizeBookId(rawBookId);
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
          library = freshLibrary();
        }

        if (library === null) {
          const result = await libraryTask.waitForOutcome();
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

        const existingBook = library.books.find(
          (book) => book.bookId !== null && normalizeBookId(book.bookId) === bookId,
        );
        if (existingBook !== undefined) {
          if (existingBook.shelves.includes('to-read')) {
            return {
              status: 'already_on_shelf',
              bookId,
              shelf: 'to-read',
              title: existingBook.title,
            };
          }
          return {
            status: 'already_in_library',
            bookId,
            shelves: existingBook.shelves,
            title: existingBook.title,
          };
        }

        if (!library.isComplete) {
          throw new GoodreadsError(
            'Could not verify your full library (isComplete is false), so refused to add this book to to-read to avoid overwriting an existing shelf.',
          );
        }

        const writeOperation = (async () => {
          try {
            await addBookToWantToRead(bookId);
            cachedLibrary = null;
          } finally {
            pendingWrite = null;
          }
        })();
        pendingWrite = writeOperation.catch(() => undefined);
        await writeOperation;
        return { status: 'added', bookId, shelf: 'to-read' };
      }
    },
  };
};
