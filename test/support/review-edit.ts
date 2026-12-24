import type { ReadingSession, ReviewEditState } from '../../src/goodreads/goodreads-review-edit.js';

export const KCA_BOOK_ID = 'kca://book/amzn1.gr.book.v1.invented';

export const buildReadingSession = (overrides: Partial<ReadingSession> = {}): ReadingSession => ({
  id: 'session-1',
  bookId: KCA_BOOK_ID,
  state: 'COMPLETED',
  startedDate: null,
  endedDate: null,
  ...overrides,
});

export const buildReviewEditState = (
  overrides: Partial<ReviewEditState> = {},
): ReviewEditState => ({
  kcaBookId: KCA_BOOK_ID,
  routePath: '/review/edit/[id]',
  featureFlags: { noReviews: false, noNewRatings: false, noNewTextReviews: false },
  hasViewerShelving: true,
  initialShelfName: 'read',
  initialPrivateNotes: '',
  isAlreadyOwned: false,
  initialPostToBlog: false,
  initialAddToUpdateFeed: true,
  initialReadingSessions: [],
  existingReviewText: null,
  existingSpoilerStatus: false,
  existingRating: null,
  ...overrides,
});
