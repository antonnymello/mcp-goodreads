export type CatalogSearchResult = {
  bookId: string;
  title: string;
  author: string;
  averageRating: number | null;
  ratingsCount: number | null;
  pages: number | null;
  descriptionSnippet: string | null;
  url: string;
};

export type CatalogBook = {
  bookId: string;
  title: string;
  authors: string[];
  description: string | null;
  averageRating: number | null;
  ratingsCount: number | null;
  reviewsCount: number | null;
  pages: number | null;
  publishedYear: number | null;
  firstPublishedYear: number | null;
  publisher: string | null;
  language: string | null;
  format: string | null;
  isbn13: string | null;
  genres: string[];
  series: string[];
  awards: string[];
  url: string;
};

export const CATALOG_REVIEW_SORT_FIELDS = ['default', 'likes', 'newest'] as const;
export type CatalogReviewSortField = (typeof CATALOG_REVIEW_SORT_FIELDS)[number];

export type CatalogReview = {
  rating: number | null;
  text: string;
  isTruncated: boolean;
  hasSpoilers: boolean;
  likeCount: number;
  commentCount: number;
  createdAt: string | null;
  isGoodreadsAuthor: boolean;
};

export type CatalogReviewSample = {
  totalReviewsCount: number | null;
  reviews: CatalogReview[];
};

export type CatalogBookPage = {
  book: CatalogBook;
  reviewSample: CatalogReviewSample | null;
};

export type CatalogReviewsQuery = {
  includeSpoilers?: boolean;
  minimumRating?: number;
  maximumRating?: number;
  sort?: CatalogReviewSortField;
  limit?: number;
  offset?: number;
};

export type CatalogReviewsResult = {
  bookId: string;
  title: string;
  url: string;
  totalReviewsCount: number | null;
  sampledReviewsCount: number;
  hiddenSpoilerReviewsCount: number;
  matchingReviewsCount: number;
  offset: number;
  nextOffset: number | null;
  notice: string;
  reviews: CatalogReview[];
};

export type GoodreadsCatalog = {
  searchBooks: (query: string, options?: { limit?: number }) => Promise<CatalogSearchResult[]>;
  getBook: (bookId: string) => Promise<CatalogBook>;
  getBookReviews: (bookId: string, query?: CatalogReviewsQuery) => Promise<CatalogReviewsResult>;
};
