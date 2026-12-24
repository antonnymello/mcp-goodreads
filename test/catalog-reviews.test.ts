import { describe, expect, it } from 'vitest';
import type { CatalogReview, CatalogReviewSample } from '../src/domain/catalog.js';
import { COMMUNITY_REVIEWS_NOTICE, selectCatalogReviews } from '../src/domain/catalog-reviews.js';

const sampleBook = {
  bookId: '555',
  title: 'Lanterns of Glass',
  url: 'https://www.goodreads.com/book/show/555',
};

const makeReview = (overrides: Partial<CatalogReview> = {}): CatalogReview => ({
  rating: 4,
  text: 'Well-paced coastal mystery.',
  isTruncated: false,
  hasSpoilers: false,
  likeCount: 10,
  commentCount: 2,
  createdAt: '2025-05-01T12:00:00.000Z',
  isGoodreadsAuthor: false,
  ...overrides,
});

const buildSample = (): CatalogReviewSample => ({
  totalReviewsCount: 420,
  reviews: [
    makeReview({
      text: 'First in default order',
      rating: 4,
      likeCount: 20,
      createdAt: '2024-06-10T00:00:00.000Z',
    }),
    makeReview({
      text: 'Spoiler review',
      rating: 5,
      hasSpoilers: true,
      likeCount: 50,
      createdAt: '2026-01-15T00:00:00.000Z',
    }),
    makeReview({
      text: 'Unrated review',
      rating: null,
      likeCount: 35,
      createdAt: null,
    }),
    makeReview({
      text: 'Newest non-spoiler',
      rating: 2.5,
      likeCount: 20,
      createdAt: '2025-11-20T00:00:00.000Z',
    }),
    makeReview({
      text: 'Five star non-spoiler',
      rating: 5,
      likeCount: 5,
      createdAt: '2023-03-01T00:00:00.000Z',
    }),
  ],
});

describe('selectCatalogReviews', () => {
  it('hides spoilers by default and reports hiddenSpoilerReviewsCount and notice', () => {
    const sample = buildSample();
    const result = selectCatalogReviews(sampleBook, sample);

    expect(result.bookId).toBe('555');
    expect(result.title).toBe('Lanterns of Glass');
    expect(result.url).toBe('https://www.goodreads.com/book/show/555');
    expect(result.totalReviewsCount).toBe(420);
    expect(result.sampledReviewsCount).toBe(5);
    expect(result.hiddenSpoilerReviewsCount).toBe(1);
    expect(result.matchingReviewsCount).toBe(4);
    expect(result.offset).toBe(0);
    expect(result.nextOffset).toBeNull();
    expect(result.notice).toBe(COMMUNITY_REVIEWS_NOTICE);
    expect(result.reviews.map((review) => review.text)).toEqual([
      'First in default order',
      'Unrated review',
      'Newest non-spoiler',
      'Five star non-spoiler',
    ]);
  });

  it('includes spoilers when includeSpoilers is true and sets hiddenSpoilerReviewsCount to 0', () => {
    const result = selectCatalogReviews(sampleBook, buildSample(), { includeSpoilers: true });

    expect(result.hiddenSpoilerReviewsCount).toBe(0);
    expect(result.matchingReviewsCount).toBe(5);
    expect(result.reviews.some((review) => review.text === 'Spoiler review')).toBe(true);
  });

  it('filters by minimumRating and maximumRating and excludes unrated reviews', () => {
    const sample = buildSample();

    const minimumOnly = selectCatalogReviews(sampleBook, sample, { minimumRating: 4 });
    expect(minimumOnly.hiddenSpoilerReviewsCount).toBe(1);
    expect(minimumOnly.reviews.map((review) => review.text)).toEqual([
      'First in default order',
      'Five star non-spoiler',
    ]);

    const lowRange = selectCatalogReviews(sampleBook, sample, { maximumRating: 3 });
    expect(lowRange.hiddenSpoilerReviewsCount).toBe(0);
    expect(lowRange.reviews.map((review) => review.text)).toEqual(['Newest non-spoiler']);

    const range = selectCatalogReviews(sampleBook, sample, {
      includeSpoilers: true,
      minimumRating: 3,
      maximumRating: 4.5,
    });
    expect(range.reviews.map((review) => review.text)).toEqual(['First in default order']);
  });

  it('sorts by default, likes (stable) and newest (createdAt null last)', () => {
    const sample = buildSample();

    const byLikes = selectCatalogReviews(sampleBook, sample, { sort: 'likes' });
    expect(byLikes.reviews.map((review) => review.text)).toEqual([
      'Unrated review',
      'First in default order',
      'Newest non-spoiler',
      'Five star non-spoiler',
    ]);

    const byNewest = selectCatalogReviews(sampleBook, sample, { sort: 'newest' });
    expect(byNewest.reviews.map((review) => review.text)).toEqual([
      'Newest non-spoiler',
      'First in default order',
      'Five star non-spoiler',
      'Unrated review',
    ]);
  });

  it('paginates with limit, offset and nextOffset', () => {
    const sample = buildSample();

    const page1 = selectCatalogReviews(sampleBook, sample, { limit: 2, offset: 0 });
    expect(page1.reviews.map((review) => review.text)).toEqual([
      'First in default order',
      'Unrated review',
    ]);
    expect(page1.offset).toBe(0);
    expect(page1.nextOffset).toBe(2);

    const page2 = selectCatalogReviews(sampleBook, sample, { limit: 2, offset: 2 });
    expect(page2.reviews.map((review) => review.text)).toEqual([
      'Newest non-spoiler',
      'Five star non-spoiler',
    ]);
    expect(page2.nextOffset).toBeNull();

    const outOfRange = selectCatalogReviews(sampleBook, sample, { limit: 2, offset: 10 });
    expect(outOfRange.reviews).toEqual([]);
    expect(outOfRange.nextOffset).toBeNull();
  });

  it('throws RangeError when minimumRating is greater than maximumRating', () => {
    expect(() =>
      selectCatalogReviews(sampleBook, buildSample(), { minimumRating: 4.5, maximumRating: 3 }),
    ).toThrow(RangeError);
  });

  it('does not mutate the input reviews array', () => {
    const sample = buildSample();
    const originalTexts = sample.reviews.map((review) => review.text);

    selectCatalogReviews(sampleBook, sample, { sort: 'likes', includeSpoilers: true });
    selectCatalogReviews(sampleBook, sample, { sort: 'newest', includeSpoilers: true });

    expect(sample.reviews.map((review) => review.text)).toEqual(originalTexts);
  });
});
