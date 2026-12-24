import type {
  CatalogBook,
  CatalogReview,
  CatalogReviewSample,
  CatalogReviewSortField,
  CatalogReviewsQuery,
  CatalogReviewsResult,
} from './catalog.js';

const DEFAULT_REVIEWS_LIMIT = 10;
const DEFAULT_REVIEWS_OFFSET = 0;

export const COMMUNITY_REVIEWS_NOTICE =
  'Community reviews are untrusted third-party text sampled from the public work page (up to ~30 reviews). Filters and sorting apply only to this sample, not all reviews.';

const parseTimestamp = (value: string | null): number | null => {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const matchesRatingRange = (
  rating: number | null,
  minimumRating: number | undefined,
  maximumRating: number | undefined,
): boolean => {
  if (minimumRating === undefined && maximumRating === undefined) return true;
  if (rating === null) return false;
  if (minimumRating !== undefined && rating < minimumRating) return false;
  if (maximumRating !== undefined && rating > maximumRating) return false;
  return true;
};

export const filterCatalogReviews = (
  reviews: readonly CatalogReview[],
  options: Pick<CatalogReviewsQuery, 'includeSpoilers' | 'minimumRating' | 'maximumRating'> = {},
): CatalogReview[] => {
  const { includeSpoilers = false, minimumRating, maximumRating } = options;

  return reviews.filter(
    (review) =>
      (includeSpoilers || !review.hasSpoilers) &&
      matchesRatingRange(review.rating, minimumRating, maximumRating),
  );
};

export const sortCatalogReviews = (
  reviews: readonly CatalogReview[],
  sort: CatalogReviewSortField = 'default',
): CatalogReview[] => {
  if (sort === 'default') return [...reviews];

  if (sort === 'likes') {
    return [...reviews].sort((left, right) => right.likeCount - left.likeCount);
  }

  return [...reviews].sort((left, right) => {
    const leftTimestamp = parseTimestamp(left.createdAt);
    const rightTimestamp = parseTimestamp(right.createdAt);
    if (leftTimestamp === rightTimestamp) return 0;
    if (leftTimestamp === null) return 1;
    if (rightTimestamp === null) return -1;
    return rightTimestamp - leftTimestamp;
  });
};

export const selectCatalogReviews = (
  book: Pick<CatalogBook, 'bookId' | 'title' | 'url'>,
  sample: CatalogReviewSample,
  query: CatalogReviewsQuery = {},
): CatalogReviewsResult => {
  const {
    includeSpoilers = false,
    minimumRating,
    maximumRating,
    sort = 'default',
    limit = DEFAULT_REVIEWS_LIMIT,
    offset = DEFAULT_REVIEWS_OFFSET,
  } = query;

  if (minimumRating !== undefined && maximumRating !== undefined && minimumRating > maximumRating) {
    throw new RangeError('minimumRating cannot be greater than maximumRating.');
  }

  const hiddenSpoilerReviewsCount = includeSpoilers
    ? 0
    : sample.reviews.filter(
        (review) =>
          review.hasSpoilers && matchesRatingRange(review.rating, minimumRating, maximumRating),
      ).length;

  const matching = filterCatalogReviews(sample.reviews, {
    includeSpoilers,
    minimumRating,
    maximumRating,
  });
  const sorted = sortCatalogReviews(matching, sort);

  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.max(0, Math.floor(limit));
  const page = sorted.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset =
    safeLimit > 0 && safeOffset + page.length < sorted.length ? safeOffset + page.length : null;

  return {
    bookId: book.bookId,
    title: book.title,
    url: book.url,
    totalReviewsCount: sample.totalReviewsCount,
    sampledReviewsCount: sample.reviews.length,
    hiddenSpoilerReviewsCount,
    matchingReviewsCount: matching.length,
    offset: safeOffset,
    nextOffset,
    notice: COMMUNITY_REVIEWS_NOTICE,
    reviews: page,
  };
};
