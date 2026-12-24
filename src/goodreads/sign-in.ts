import type { GoodreadsCredentials } from './env.js';
import {
  AccessBlockedError,
  MissingCredentialsError,
  UnreachableError,
  VerificationRequiredError,
  WindowClosedError,
} from './errors.js';
import type { LoginMethod } from './goodreads-account.js';

export type SignInDependencies = {
  readCredentials: () => GoodreadsCredentials | null;
  signInWithCredentials: (credentials: GoodreadsCredentials) => Promise<boolean>;
  signInWithWindow: () => Promise<boolean>;
};

const shouldFallbackToWindow = (error: unknown): boolean =>
  error instanceof AccessBlockedError || error instanceof VerificationRequiredError;

export const createSignInHandler =
  (dependencies: SignInDependencies) =>
  async (method: LoginMethod): Promise<boolean> => {
    const { readCredentials, signInWithCredentials, signInWithWindow } = dependencies;
    if (method === 'browser') return signInWithWindow();

    const credentials = readCredentials();
    if (credentials === null) {
      if (method === 'credentials') throw new MissingCredentialsError();
      return signInWithWindow();
    }

    try {
      return await signInWithCredentials(credentials);
    } catch (error) {
      if (method !== 'auto' || !shouldFallbackToWindow(error)) throw error;
      try {
        return await signInWithWindow();
      } catch (fallbackError) {
        if (
          fallbackError instanceof WindowClosedError ||
          fallbackError instanceof UnreachableError
        ) {
          throw fallbackError;
        }
        throw error;
      }
    }
  };
