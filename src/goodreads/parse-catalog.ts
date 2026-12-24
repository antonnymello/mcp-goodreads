import type {
  CatalogBook,
  CatalogBookPage,
  CatalogReview,
  CatalogReviewSample,
  CatalogSearchResult,
} from '../domain/catalog.js';
import { UnexpectedPageError } from './errors.js';
import { GOODREADS_URL } from './goodreads-http.js';
import { findAll, findFirst, type HtmlNode, inlineText, multilineText, parseHtml } from './html.js';

type JsonRecord = Record<string, unknown>;

export const MAXIMUM_REVIEW_LENGTH = 1_500;

const NUMERIC_ID_PATTERN = /^\d+$/;
const ISBN13_PATTERN = /^\d{13}$/;
const THOUSANDS_NUMBER_PATTERN = /^\d{1,3}(?:,\d{3})+$/;
const INLINE_SPOILER_SELECTOR = 'label.spoiler, input.spoiler__control, spoiler, .spoilerContainer';
const INVISIBLE_CHARACTERS_PATTERN =
  /(?:[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]|[\u{e0100}-\u{e01ef}])/gu;
const VISIBLE_URL_PATTERN = /(?:https?:\/\/|\bwww\.)\S+/gi;
const REVIEW_TRUNCATION_BACKTRACK_RATIO = 0.8;
const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readNonEmptyString = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

const decodeHtmlString = (value: unknown): string | null => {
  const raw = readNonEmptyString(value);
  if (raw === null) return null;
  const decoded = inlineText(parseHtml(raw));
  return decoded === '' ? null : decoded;
};

const parseNumericId = (value: unknown): string | null => {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return String(value);
  }
  const text = readNonEmptyString(value);
  if (text === null || !NUMERIC_ID_PATTERN.test(text)) return null;
  return text;
};

const parseFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const text = readNonEmptyString(value);
  if (text === null) return null;
  const normalized = THOUSANDS_NUMBER_PATTERN.test(text) ? text.replaceAll(',', '') : text;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
};

const parseRating = (value: unknown): number | null => {
  const parsed = parseFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
};

const parseNonNegativeInteger = (value: unknown): number | null => {
  const parsed = parseFiniteNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
};

const parsePositiveInteger = (value: unknown): number | null => {
  const parsed = parseFiniteNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseEpochYear = (value: unknown): number | null => {
  const timestamp = parseFiniteNumber(value);
  if (timestamp === null) return null;
  const year = new Date(timestamp).getUTCFullYear();
  return Number.isFinite(year) ? year : null;
};

const parseEpochIsoString = (value: unknown): string | null => {
  const timestamp = parseFiniteNumber(value);
  if (timestamp === null) return null;
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

const parseIsbn13 = (value: unknown): string | null => {
  const text = readNonEmptyString(value);
  if (text === null) return null;
  const digits = text.replace(/[-\s]/g, '');
  return ISBN13_PATTERN.test(digits) ? digits : null;
};

const dedupeStrings = (values: string[]): string[] => [...new Set(values)];

const safeJsonParse = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const catalogBookUrl = (bookId: string): string => `${GOODREADS_URL}/book/show/${bookId}`;

const parseSearchResultItem = (item: unknown): CatalogSearchResult | null => {
  if (!isRecord(item)) return null;

  const bookId = parseNumericId(item.bookId);
  const title = decodeHtmlString(item.title) ?? decodeHtmlString(item.bookTitleBare);
  if (bookId === null || title === null) return null;

  const author = isRecord(item.author) ? (decodeHtmlString(item.author.name) ?? '') : '';
  const descriptionHtml = isRecord(item.description)
    ? readNonEmptyString(item.description.html)
    : null;
  const cleanedSnippet = descriptionHtml === null ? '' : inlineText(parseHtml(descriptionHtml));

  return {
    bookId,
    title,
    author,
    averageRating: parseRating(item.avgRating),
    ratingsCount: parseNonNegativeInteger(item.ratingsCount),
    pages: parsePositiveInteger(item.numPages),
    descriptionSnippet: cleanedSnippet === '' ? null : cleanedSnippet,
    url: catalogBookUrl(bookId),
  };
};

export const parseCatalogSearchResults = (payload: unknown): CatalogSearchResult[] => {
  if (!Array.isArray(payload)) {
    throw new UnexpectedPageError();
  }

  return payload.flatMap((item) => {
    const parsed = parseSearchResultItem(item);
    return parsed === null ? [] : [parsed];
  });
};

const isBookSchemaType = (schemaType: unknown): boolean => {
  if (schemaType === 'Book') return true;
  return Array.isArray(schemaType) && schemaType.includes('Book');
};

const collectJsonLdCandidates = (parsed: unknown): JsonRecord[] => {
  if (Array.isArray(parsed)) return parsed.flatMap(collectJsonLdCandidates);
  if (!isRecord(parsed)) return [];
  if (Array.isArray(parsed['@graph'])) {
    return [parsed, ...collectJsonLdCandidates(parsed['@graph'])];
  }
  return [parsed];
};

const extractBookJsonLd = (document: HtmlNode): JsonRecord | null => {
  const scripts = findAll(document, 'script[type="application/ld+json"]');
  const candidates = scripts.flatMap((script) => {
    const raw = multilineText(script).trim();
    if (raw === '') return [];
    return collectJsonLdCandidates(safeJsonParse(raw));
  });

  return candidates.find((candidate) => isBookSchemaType(candidate['@type'])) ?? null;
};

const extractApolloState = (document: HtmlNode): JsonRecord | null => {
  const script = findFirst(document, 'script#__NEXT_DATA__');
  if (script === null) return null;

  const raw = multilineText(script).trim();
  if (raw === '') return null;

  const parsed = safeJsonParse(raw);
  if (!isRecord(parsed) || !isRecord(parsed.props) || !isRecord(parsed.props.pageProps)) {
    return null;
  }

  return isRecord(parsed.props.pageProps.apolloState) ? parsed.props.pageProps.apolloState : null;
};

const resolveApolloRef = (apolloState: JsonRecord | null, value: unknown): JsonRecord | null => {
  if (!isRecord(value)) return null;
  if (typeof value.__ref === 'string') {
    const referenced = apolloState?.[value.__ref];
    return isRecord(referenced) ? referenced : null;
  }
  return value;
};

const matchesBookId = (entry: JsonRecord, bookId: string): boolean => {
  const legacyId = parseNumericId(entry.legacyId);
  return legacyId === null || legacyId === bookId;
};

const findBookFromRootQuery = (apolloState: JsonRecord, bookId: string): JsonRecord | null => {
  const rootQuery = apolloState.ROOT_QUERY;
  if (!isRecord(rootQuery)) return null;

  const legacyIdEntries = Object.entries(rootQuery).filter(([key]) =>
    key.includes('getBookByLegacyId'),
  );
  if (legacyIdEntries.length === 0) return null;

  const escapedBookId = bookId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bookIdBoundaryPattern = new RegExp(`(?<!\\d)${escapedBookId}(?!\\d)`);
  for (const [key, value] of legacyIdEntries) {
    const resolved = resolveApolloRef(apolloState, value);
    if (resolved === null || !matchesBookId(resolved, bookId)) continue;
    if (bookIdBoundaryPattern.test(key) || parseNumericId(resolved.legacyId) === bookId) {
      return resolved;
    }
  }

  if (legacyIdEntries.length === 1) {
    const [, onlyValue] = legacyIdEntries[0] ?? [];
    const resolved = resolveApolloRef(apolloState, onlyValue);
    return resolved !== null && matchesBookId(resolved, bookId) ? resolved : null;
  }

  return null;
};

const findApolloBook = (apolloState: JsonRecord | null, bookId: string): JsonRecord | null => {
  if (apolloState === null) return null;

  const fromRootQuery = findBookFromRootQuery(apolloState, bookId);
  if (fromRootQuery !== null) return fromRootQuery;

  const bookEntries = Object.entries(apolloState).flatMap(([key, value]) =>
    key.startsWith('Book:') && isRecord(value) ? [value] : [],
  );

  const byLegacyId = bookEntries.find((entry) => parseNumericId(entry.legacyId) === bookId);
  if (byLegacyId !== undefined) return byLegacyId;

  return (
    bookEntries.find(
      (entry) =>
        matchesBookId(entry, bookId) &&
        (entry.description !== undefined || entry.details !== undefined),
    ) ?? null
  );
};

const findApolloWork = (
  apolloState: JsonRecord | null,
  book: JsonRecord | null,
): JsonRecord | null => {
  if (apolloState === null || book === null) return null;

  const linkedWork = resolveApolloRef(apolloState, book?.work);
  if (linkedWork !== null) return linkedWork;

  const workEntries = Object.entries(apolloState).flatMap(([key, value]) =>
    key.startsWith('Work:') && isRecord(value) ? [value] : [],
  );

  return (
    workEntries.find((entry) => entry.details !== undefined || entry.stats !== undefined) ?? null
  );
};

const extractJsonLdAuthors = (jsonLd: JsonRecord | null): string[] => {
  if (jsonLd === null || jsonLd.author === undefined) return [];
  const rawAuthors = Array.isArray(jsonLd.author) ? jsonLd.author : [jsonLd.author];

  const names = rawAuthors.flatMap((entry) => {
    if (typeof entry === 'string') {
      const name = decodeHtmlString(entry);
      return name === null ? [] : [name];
    }
    if (isRecord(entry)) {
      const name = decodeHtmlString(entry.name);
      return name === null ? [] : [name];
    }
    return [];
  });

  return dedupeStrings(names);
};

const readContributorEdgeName = (
  apolloState: JsonRecord | null,
  edge: unknown,
  requireAuthorRole: boolean,
): string | null => {
  if (!isRecord(edge)) return null;
  if (requireAuthorRole) {
    const role = readNonEmptyString(edge.role);
    if (role !== null && role.toLowerCase() !== 'author') return null;
  }
  const node = resolveApolloRef(apolloState, edge.node);
  return decodeHtmlString(node?.name);
};

const extractApolloAuthors = (
  apolloState: JsonRecord | null,
  book: JsonRecord | null,
): string[] => {
  if (book === null) return [];

  const primaryName = readContributorEdgeName(apolloState, book.primaryContributorEdge, false);
  const secondaryEdges = Array.isArray(book.secondaryContributorEdges)
    ? book.secondaryContributorEdges
    : [];
  const secondaryNames = secondaryEdges.flatMap((edge) => {
    const name = readContributorEdgeName(apolloState, edge, true);
    return name === null ? [] : [name];
  });

  return dedupeStrings(primaryName === null ? secondaryNames : [primaryName, ...secondaryNames]);
};

const extractDescription = (book: JsonRecord | null, jsonLd: JsonRecord | null): string | null => {
  const rawDescription =
    readNonEmptyString(book?.description) ?? readNonEmptyString(jsonLd?.description);
  if (rawDescription === null) return null;

  const cleaned = multilineText(parseHtml(rawDescription)).trim();
  return cleaned === '' ? null : cleaned;
};

const extractGenres = (apolloState: JsonRecord | null, book: JsonRecord | null): string[] => {
  if (!Array.isArray(book?.bookGenres)) return [];

  const names = book.bookGenres.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const genre = resolveApolloRef(apolloState, entry.genre);
    const name = readNonEmptyString(genre?.name);
    return name === null ? [] : [name];
  });

  return dedupeStrings(names);
};

const extractSeries = (apolloState: JsonRecord | null, book: JsonRecord | null): string[] => {
  if (!Array.isArray(book?.bookSeries)) return [];

  const labels = book.bookSeries.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const seriesRecord = resolveApolloRef(apolloState, entry.series);
    const title = readNonEmptyString(seriesRecord?.title);
    if (title === null) return [];

    const rawPosition =
      typeof entry.userPosition === 'number' && Number.isFinite(entry.userPosition)
        ? String(entry.userPosition)
        : readNonEmptyString(entry.userPosition);

    if (rawPosition === null) return [title];
    const positionLabel = rawPosition.startsWith('#') ? rawPosition : `#${rawPosition}`;
    return [`${title} ${positionLabel}`];
  });

  return dedupeStrings(labels);
};

const formatApolloAward = (entry: unknown): string | null => {
  if (!isRecord(entry)) return null;
  const name = decodeHtmlString(entry.name);
  if (name === null) return null;

  const category = decodeHtmlString(entry.category);
  const year = parseEpochYear(entry.awardedAt);
  const designation = readNonEmptyString(entry.designation)?.toUpperCase();
  const isNominee = designation === 'NOMINEE';
  const base = category === null ? name : `${name} ${category}`;
  const withYear = year === null ? base : `${base} (${year})`;
  return isNominee ? `${withYear} (nominee)` : withYear;
};

const extractAwards = (workDetails: JsonRecord | null, jsonLd: JsonRecord | null): string[] => {
  if (Array.isArray(workDetails?.awardsWon)) {
    const apolloAwards = workDetails.awardsWon.flatMap((entry) => {
      const formatted = formatApolloAward(entry);
      return formatted === null ? [] : [formatted];
    });
    if (apolloAwards.length > 0) return dedupeStrings(apolloAwards);
  }

  const rawJsonLdAwards = jsonLd?.awards;
  if (typeof rawJsonLdAwards === 'string') {
    const parsedAwards = rawJsonLdAwards
      .split(',')
      .map((award) => decodeHtmlString(award))
      .filter((award): award is string => award !== null);
    return dedupeStrings(parsedAwards);
  }
  if (Array.isArray(rawJsonLdAwards)) {
    const parsedAwards = rawJsonLdAwards.flatMap((award) => {
      const text = decodeHtmlString(award);
      return text === null ? [] : [text];
    });
    return dedupeStrings(parsedAwards);
  }

  return [];
};

const sanitizeReviewText = (document: HtmlNode): string | null => {
  const cleaned = multilineText(document)
    .replace(INVISIBLE_CHARACTERS_PATTERN, '')
    .replace(VISIBLE_URL_PATTERN, '[link removed]')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned === '' ? null : cleaned;
};

const truncateReviewText = (text: string): { text: string; isTruncated: boolean } => {
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
  if (graphemes.length <= MAXIMUM_REVIEW_LENGTH) {
    return { text, isTruncated: false };
  }

  const sliced = graphemes.slice(0, MAXIMUM_REVIEW_LENGTH);
  const minimumBreakIndex = Math.floor(MAXIMUM_REVIEW_LENGTH * REVIEW_TRUNCATION_BACKTRACK_RATIO);
  let breakIndex = -1;

  for (let index = sliced.length - 1; index > minimumBreakIndex; index -= 1) {
    const grapheme = sliced[index];
    if (grapheme !== undefined && /^\s+$/.test(grapheme)) {
      breakIndex = index;
      break;
    }
  }

  const finalGraphemes = breakIndex > minimumBreakIndex ? sliced.slice(0, breakIndex) : sliced;
  return {
    text: `${finalGraphemes.join('').trimEnd()}…`,
    isTruncated: true,
  };
};

const matchesWorkIdentifier = (key: string, identifier: string): boolean => {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_/-])${escaped}(?![A-Za-z0-9_/-])`).test(key);
};

const collectWorkIdentifiers = (book: JsonRecord | null, work: JsonRecord | null): string[] => {
  const identifiers: string[] = [];

  if (isRecord(book?.work) && typeof book.work.__ref === 'string') {
    const workRef = book.work.__ref.trim();
    if (workRef !== '') {
      identifiers.push(workRef);
      const stripped = workRef.replace(/^Work:/, '');
      if (stripped !== '' && stripped !== workRef) identifiers.push(stripped);
    }
  }

  const workId = readNonEmptyString(work?.id);
  if (workId !== null) identifiers.push(workId);

  const legacyWorkId = parseNumericId(work?.legacyId);
  if (legacyWorkId !== null) identifiers.push(legacyWorkId);

  return dedupeStrings(identifiers);
};

const findReviewsConnection = (
  apolloState: JsonRecord | null,
  book: JsonRecord | null,
  work: JsonRecord | null,
): JsonRecord | null => {
  if (apolloState === null || !isRecord(apolloState.ROOT_QUERY)) return null;

  const candidates = Object.entries(apolloState.ROOT_QUERY).flatMap(([key, value]) => {
    if (!key.startsWith('getReviews')) return [];
    const resolved = resolveApolloRef(apolloState, value);
    if (resolved === null || !Array.isArray(resolved.edges)) return [];
    return [{ key, connection: resolved }];
  });

  if (candidates.length === 0) return null;

  const workIdentifiers = collectWorkIdentifiers(book, work);
  if (workIdentifiers.length > 0) {
    const matchingWork = candidates.find(({ key }) =>
      workIdentifiers.some((identifier) => matchesWorkIdentifier(key, identifier)),
    );
    if (matchingWork !== undefined) return matchingWork.connection;
  }

  const exactMatch = candidates.find(({ key }) => key === 'getReviews');
  if (exactMatch !== undefined) return exactMatch.connection;

  if (candidates.length === 1) {
    const singleCandidate = candidates[0];
    if (
      singleCandidate !== undefined &&
      (workIdentifiers.length === 0 || !singleCandidate.key.includes('kca://work/'))
    ) {
      return singleCandidate.connection;
    }
  }

  return null;
};

const parseCatalogReviewEdge = (apolloState: JsonRecord, edge: unknown): CatalogReview | null => {
  if (!isRecord(edge)) return null;

  const review = resolveApolloRef(apolloState, edge.node);
  if (review === null) return null;

  const rawHtml = readNonEmptyString(review.text);
  if (rawHtml === null) return null;

  const reviewDocument = parseHtml(rawHtml);
  const cleanedText = sanitizeReviewText(reviewDocument);
  if (cleanedText === null) return null;

  const hasInlineSpoiler = findFirst(reviewDocument, INLINE_SPOILER_SELECTOR) !== null;
  const hasSpoilers = review.spoilerStatus === true || hasInlineSpoiler;
  const { text, isTruncated } = truncateReviewText(cleanedText);
  const creator = resolveApolloRef(apolloState, review.creator);

  return {
    rating: parseRating(review.preciseRating) ?? parseRating(review.rating),
    text,
    isTruncated,
    hasSpoilers,
    likeCount: parseNonNegativeInteger(review.likeCount) ?? 0,
    commentCount: parseNonNegativeInteger(review.commentCount) ?? 0,
    createdAt: parseEpochIsoString(review.createdAt),
    isGoodreadsAuthor: creator?.isAuthor === true,
  };
};

const extractReviewSample = (
  apolloState: JsonRecord | null,
  book: JsonRecord | null,
  work: JsonRecord | null,
): CatalogReviewSample | null => {
  if (apolloState === null) return null;

  const connection = findReviewsConnection(apolloState, book, work);
  if (connection === null || !Array.isArray(connection.edges)) return null;

  const reviews = connection.edges.flatMap((edge) => {
    const parsed = parseCatalogReviewEdge(apolloState, edge);
    return parsed === null ? [] : [parsed];
  });

  return {
    totalReviewsCount: parseNonNegativeInteger(connection.totalCount),
    reviews,
  };
};

export const parseCatalogBookPageWithReviews = (html: string, bookId: string): CatalogBookPage => {
  const document = parseHtml(html);
  const jsonLd = extractBookJsonLd(document);
  const apolloState = extractApolloState(document);
  const book = findApolloBook(apolloState, bookId);
  const work = findApolloWork(apolloState, book);

  const title =
    decodeHtmlString(book?.titleComplete) ??
    decodeHtmlString(book?.title) ??
    decodeHtmlString(jsonLd?.name);

  if (title === null) {
    throw new UnexpectedPageError();
  }

  const bookDetails = isRecord(book?.details) ? book.details : null;
  const workStats = isRecord(work?.stats) ? work.stats : null;
  const workDetails = isRecord(work?.details) ? work.details : null;
  const aggregateRating = isRecord(jsonLd?.aggregateRating) ? jsonLd.aggregateRating : null;

  const apolloAuthors = extractApolloAuthors(apolloState, book);
  const authors = apolloAuthors.length > 0 ? apolloAuthors : extractJsonLdAuthors(jsonLd);

  const languageRecord = isRecord(bookDetails?.language) ? bookDetails.language : null;
  const isbn13 =
    parseIsbn13(bookDetails?.isbn13) ?? parseIsbn13(jsonLd?.isbn) ?? parseIsbn13(bookDetails?.isbn);

  return {
    book: {
      bookId,
      title,
      authors,
      description: extractDescription(book, jsonLd),
      averageRating:
        parseRating(workStats?.averageRating) ?? parseRating(aggregateRating?.ratingValue),
      ratingsCount:
        parseNonNegativeInteger(workStats?.ratingsCount) ??
        parseNonNegativeInteger(aggregateRating?.ratingCount),
      reviewsCount:
        parseNonNegativeInteger(workStats?.textReviewsCount) ??
        parseNonNegativeInteger(aggregateRating?.reviewCount),
      pages:
        parsePositiveInteger(bookDetails?.numPages) ?? parsePositiveInteger(jsonLd?.numberOfPages),
      publishedYear: parseEpochYear(bookDetails?.publicationTime),
      firstPublishedYear: parseEpochYear(workDetails?.publicationTime),
      publisher: decodeHtmlString(bookDetails?.publisher),
      language: decodeHtmlString(languageRecord?.name) ?? decodeHtmlString(jsonLd?.inLanguage),
      format: decodeHtmlString(bookDetails?.format) ?? decodeHtmlString(jsonLd?.bookFormat),
      isbn13,
      genres: extractGenres(apolloState, book),
      series: extractSeries(apolloState, book),
      awards: extractAwards(workDetails, jsonLd),
      url: catalogBookUrl(bookId),
    },
    reviewSample: extractReviewSample(apolloState, book, work),
  };
};

export const parseCatalogBookPage = (html: string, bookId: string): CatalogBook =>
  parseCatalogBookPageWithReviews(html, bookId).book;
