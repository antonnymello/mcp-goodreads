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

export type GoodreadsCatalog = {
  searchBooks: (query: string, options?: { limit?: number }) => Promise<CatalogSearchResult[]>;
  getBook: (bookId: string) => Promise<CatalogBook>;
};
