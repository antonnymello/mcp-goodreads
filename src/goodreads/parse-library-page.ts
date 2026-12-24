import type { Book, PartialDate, Shelf } from '../domain/book.js';
import { UnexpectedPageError } from './errors.js';
import {
  attribute,
  findAll,
  findFirst,
  type HtmlElement,
  type HtmlNode,
  inlineText,
  multilineText,
  parseHtml,
} from './html.js';
import { parseGoodreadsDate } from './parse-date.js';

export type LibraryPage = { books: Book[]; shelves: Shelf[]; totalBooks: number | null };

const REQUIRED_FIELDS = [
  'title',
  'author',
  'shelves',
  'rating',
  'review',
  'num_pages',
  'date_read',
  'date_added',
];

const parseNumber = (text: string): number | null => {
  const [digits] = /\d[\d,]*(?:\.\d+)?/.exec(text) ?? [];
  return digits === undefined ? null : Number(digits.replaceAll(',', ''));
};

const matchGroup = (text: string | null, pattern: RegExp): string | null =>
  pattern.exec(text ?? '')?.[1] ?? null;

const findInField = (row: HtmlNode, field: string, selector = '') =>
  findAll(row, `td.field.${field} .value ${selector}`.trim());

const fieldText = (row: HtmlNode, field: string): string =>
  inlineText(findInField(row, field)[0] ?? null);

const parseDates = (row: HtmlNode, field: string, selector: string): PartialDate[] =>
  findInField(row, field, selector).flatMap(
    (element) => parseGoodreadsDate(inlineText(element)) ?? [],
  );

// Goodreads renders a shortened text followed by the full one, so the last span is the complete text.
const parseLongText = (row: HtmlNode, field: string): string | null => {
  const fullText = findInField(row, field, 'span[id^="freeText"]').at(-1) ?? null;
  const text = multilineText(fullText).trim();
  return text === '' ? null : text;
};

const parseShelfName = (link: HtmlElement): string | null =>
  new URL(attribute(link, 'href') ?? '', 'https://www.goodreads.com').searchParams.get('shelf');

const parseRating = (row: HtmlNode): number => {
  const [stars = null] = findInField(row, 'rating', '.stars');
  return Number(attribute(stars, 'data-rating') ?? Number.NaN);
};

const parseBook = (row: HtmlElement): Book => {
  const reviewId = matchGroup(attribute(row, 'id'), /^review_(\d+)$/);
  const hasRequiredFields = REQUIRED_FIELDS.every((field) => findInField(row, field).length > 0);
  const myRating = parseRating(row);
  const shelves = findInField(row, 'shelves', 'a.shelfLink').flatMap(
    (link) => parseShelfName(link) ?? [],
  );
  if (reviewId === null || !hasRequiredFields || Number.isNaN(myRating) || shelves.length === 0) {
    throw new UnexpectedPageError();
  }

  const [titleLink = null] = findInField(row, 'title', 'a');
  const [authorLink = null] = findInField(row, 'author', 'a');
  const publishedDate = parseGoodreadsDate(fieldText(row, 'date_pub'));
  const isbn13 = fieldText(row, 'isbn13');

  return {
    reviewId,
    bookId: matchGroup(attribute(titleLink, 'href'), /\/book\/show\/(\d+)/),
    title: inlineText(titleLink),
    author: inlineText(authorLink),
    isbn13: isbn13 === '' ? null : isbn13,
    pages: parseNumber(fieldText(row, 'num_pages')),
    publishedYear: publishedDate === null ? null : Number(publishedDate.slice(0, 4)),
    averageRating: parseNumber(fieldText(row, 'avg_rating')),
    myRating: myRating > 0 ? myRating : null,
    shelves,
    review: parseLongText(row, 'review'),
    privateNotes: parseLongText(row, 'notes'),
    readCount: parseNumber(fieldText(row, 'read_count')),
    startedDates: parseDates(row, 'date_started', '.date_started_value'),
    readDates: parseDates(row, 'date_read', '.date_read_value'),
    addedDate: parseGoodreadsDate(fieldText(row, 'date_added')),
  };
};

const parseShelf = (link: HtmlElement): Shelf[] => {
  const name = parseShelfName(link);
  if (name === null) return [];
  const bookCount = matchGroup(inlineText(link), /\(([\d,]+)\)$/);
  return [{ name, bookCount: bookCount === null ? null : parseNumber(bookCount) }];
};

export const parseLibraryPage = (html: string): LibraryPage => {
  const document = parseHtml(html);
  const pageTitle = inlineText(findFirst(document, 'title'));
  const totalBooks = matchGroup(pageTitle, /\(([\d,]+) books?\)$/);
  return {
    books: findAll(document, 'tr.bookalike').map(parseBook),
    shelves: findAll(document, '#paginatedShelfList .userShelf a:not(.multiLink)').flatMap(
      parseShelf,
    ),
    totalBooks: totalBooks === null ? null : parseNumber(totalBooks),
  };
};
