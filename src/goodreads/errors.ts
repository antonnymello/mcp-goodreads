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
      `Goodreads did not serve the page (${details}). Wait a few minutes before trying again. If it persists, call goodreads_login so the user can complete any verification in the window.`,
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
