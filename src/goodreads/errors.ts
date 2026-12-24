export class GoodreadsError extends Error {
  override name = 'GoodreadsError';
}

export class NotSignedInError extends GoodreadsError {
  constructor() {
    super('Not signed in to Goodreads. Call goodreads_login and ask the user to sign in.');
  }
}

export class LoginInProgressError extends GoodreadsError {
  constructor() {
    super('A Goodreads sign-in window is still open. Ask the user to finish signing in first.');
  }
}

export class LibraryLoadingError extends GoodreadsError {
  constructor() {
    super('The library is still loading. Wait for it to finish, then try again.');
  }
}

export class AccessBlockedError extends GoodreadsError {
  constructor(details: string) {
    super(
      `Goodreads did not serve the page (${details}). Wait a few minutes before trying again. If it persists, call goodreads_login with method: "browser" to renew the session or complete verification in the browser window.`,
    );
  }
}

export class InvalidCredentialsError extends GoodreadsError {
  constructor() {
    super(
      'Goodreads rejected the email or password configured in GOODREADS_EMAIL and GOODREADS_PASSWORD. Check those values and try again.',
    );
  }
}

export class VerificationRequiredError extends GoodreadsError {
  constructor() {
    super(
      'Goodreads required additional verification (CAPTCHA or 2FA) during email/password sign-in. Call goodreads_login with method: "browser" to complete verification in the browser window.',
    );
  }
}

export class MissingCredentialsError extends GoodreadsError {
  constructor() {
    super(
      'GOODREADS_EMAIL and GOODREADS_PASSWORD are not configured in .env or the environment. Set both variables or call goodreads_login with method: "browser".',
    );
  }
}

export class UnexpectedPageError extends GoodreadsError {
  constructor() {
    super(
      'The Goodreads page did not have the expected book data. The library may be empty or Goodreads may have changed its layout. Do not present this as an empty library.',
    );
  }
}

export class WindowClosedError extends GoodreadsError {
  constructor() {
    super('The Goodreads window was closed before it finished. Leave it open and try again.');
  }
}

export class UnreachableError extends GoodreadsError {
  constructor() {
    super('Could not reach Goodreads. Check the internet connection and try again.');
  }
}

export class TemporarilyUnavailableError extends GoodreadsError {
  readonly status: number;
  readonly retryAfterSeconds: number | null;

  constructor(status: number, retryAfterSeconds: number | null = null) {
    const waitAdvice =
      retryAfterSeconds !== null && retryAfterSeconds > 0
        ? ` Retry after about ${retryAfterSeconds} seconds.`
        : ' Wait a moment and try again.';
    super(`Goodreads is temporarily unavailable (HTTP ${status}).${waitAdvice}`);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class WriteOutcomeUnknownError extends GoodreadsError {
  constructor() {
    super(
      'Goodreads did not confirm the change, and it may already have been applied. Do not repeat the operation automatically: check the library on Goodreads before trying again.',
    );
  }
}
