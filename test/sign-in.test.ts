import { describe, expect, it, vi } from 'vitest';
import {
  AccessBlockedError,
  GoodreadsError,
  InvalidCredentialsError,
  MissingCredentialsError,
  UnreachableError,
  VerificationRequiredError,
  WindowClosedError,
} from '../src/goodreads/errors.js';
import { createSignInHandler, type SignInDependencies } from '../src/goodreads/sign-in.js';

const CREDENTIALS = {
  email: 'reader@example.test',
  password: 'invented-password',
};

const createHandler = (overrides: Partial<SignInDependencies> = {}) => {
  const dependencies: SignInDependencies = {
    readCredentials: vi.fn(overrides.readCredentials ?? (() => CREDENTIALS)),
    signInWithCredentials: vi.fn(overrides.signInWithCredentials ?? (async () => true)),
    signInWithWindow: vi.fn(overrides.signInWithWindow ?? (async () => true)),
  };
  return { signIn: createSignInHandler(dependencies), dependencies };
};

describe('createSignInHandler', () => {
  it('uses the browser window directly when method is browser', async () => {
    const { signIn, dependencies } = createHandler();

    expect(await signIn('browser')).toBe(true);
    expect(dependencies.signInWithWindow).toHaveBeenCalledOnce();
    expect(dependencies.readCredentials).not.toHaveBeenCalled();
    expect(dependencies.signInWithCredentials).not.toHaveBeenCalled();
  });

  it('uses HTTP credentials in auto mode when configured and does not open the browser', async () => {
    const { signIn, dependencies } = createHandler();

    expect(await signIn('auto')).toBe(true);
    expect(dependencies.signInWithCredentials).toHaveBeenCalledWith(CREDENTIALS);
    expect(dependencies.signInWithWindow).not.toHaveBeenCalled();
  });

  it('opens the browser window in auto mode when no credentials are configured', async () => {
    const { signIn, dependencies } = createHandler({ readCredentials: () => null });

    expect(await signIn('auto')).toBe(true);
    expect(dependencies.signInWithWindow).toHaveBeenCalledOnce();
    expect(dependencies.signInWithCredentials).not.toHaveBeenCalled();
  });

  it('throws MissingCredentialsError when method is credentials and none are configured', async () => {
    const { signIn, dependencies } = createHandler({ readCredentials: () => null });

    await expect(signIn('credentials')).rejects.toThrow(MissingCredentialsError);
    expect(dependencies.signInWithWindow).not.toHaveBeenCalled();
  });

  it.each([
    ['AccessBlockedError', new AccessBlockedError('HTTP 202')],
    ['VerificationRequiredError', new VerificationRequiredError()],
  ])('falls back to the browser window in auto mode on %s', async (_name, httpError) => {
    const { signIn, dependencies } = createHandler({
      signInWithCredentials: async () => {
        throw httpError;
      },
    });

    expect(await signIn('auto')).toBe(true);
    expect(dependencies.signInWithCredentials).toHaveBeenCalledOnce();
    expect(dependencies.signInWithWindow).toHaveBeenCalledOnce();
  });

  it('rethrows the original HTTP error when auto fallback cannot open a browser', async () => {
    const httpError = new AccessBlockedError('HTTP 202');
    const { signIn, dependencies } = createHandler({
      signInWithCredentials: async () => {
        throw httpError;
      },
      signInWithWindow: async () => {
        throw new GoodreadsError('No supported browser found.');
      },
    });

    await expect(signIn('auto')).rejects.toBe(httpError);
    expect(dependencies.signInWithWindow).toHaveBeenCalledOnce();
  });

  it.each([
    ['WindowClosedError', new WindowClosedError()],
    ['UnreachableError', new UnreachableError()],
  ])('propagates %s from the browser window during auto fallback', async (_name, windowError) => {
    const { signIn } = createHandler({
      signInWithCredentials: async () => {
        throw new AccessBlockedError('HTTP 202');
      },
      signInWithWindow: async () => {
        throw windowError;
      },
    });

    await expect(signIn('auto')).rejects.toBe(windowError);
  });

  it.each([
    ['AccessBlockedError', new AccessBlockedError('HTTP 202')],
    ['VerificationRequiredError', new VerificationRequiredError()],
  ])(
    'does not fall back to the browser when method is explicitly credentials on %s',
    async (_name, httpError) => {
      const { signIn, dependencies } = createHandler({
        signInWithCredentials: async () => {
          throw httpError;
        },
      });

      await expect(signIn('credentials')).rejects.toBe(httpError);
      expect(dependencies.signInWithWindow).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['InvalidCredentialsError', new InvalidCredentialsError()],
    ['UnreachableError', new UnreachableError()],
  ])('does not fall back to the browser in auto mode on %s', async (_name, httpError) => {
    const { signIn, dependencies } = createHandler({
      signInWithCredentials: async () => {
        throw httpError;
      },
    });

    await expect(signIn('auto')).rejects.toBe(httpError);
    expect(dependencies.signInWithWindow).not.toHaveBeenCalled();
  });
});
