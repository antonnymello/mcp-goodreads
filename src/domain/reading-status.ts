import { canProveAbsence, findBookById, type Library } from './book.js';

export const EXCLUSIVE_READING_STATUSES = ['currently-reading', 'read'] as const;

export type TargetReadingStatus = (typeof EXCLUSIVE_READING_STATUSES)[number];

export type ReadingStatusShelf = 'to-read' | TargetReadingStatus;

export type ReadingStatusRefusal = {
  outcome: 'refused';
  reason: 'already_read' | 'custom_shelf_only' | 'ambiguous_shelves' | 'incomplete_library';
  message: string;
  shelves?: string[];
  title?: string;
};

export type ReadingStatusTransition =
  | { outcome: 'allow'; previousShelf: ReadingStatusShelf | null; existingTitle: string | null }
  | { outcome: 'already_on_shelf'; shelf: TargetReadingStatus; title: string }
  | ReadingStatusRefusal;

export type LibraryRemovalInput = {
  title: string;
  shelves: string[];
  rating: number | null;
  hasReview: boolean;
  hasDates: boolean;
  hasPrivateNotes: boolean;
};

export type LibraryRemovalDecision =
  | { outcome: 'allow' }
  | {
      outcome: 'refused';
      reason: 'requires_data_loss_confirmation';
      dataAtRisk: string[];
      message: string;
    };

export type CalendarDate = { year: number; month: number; day: number };

const STATUS_SHELVES: readonly ReadingStatusShelf[] = ['to-read', ...EXCLUSIVE_READING_STATUSES];
const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const evaluateReadingStatusTransition = (
  library: Library,
  normalizedBookId: string,
  targetStatus: TargetReadingStatus,
): ReadingStatusTransition => {
  const existingBook = findBookById(library, normalizedBookId);
  if (existingBook === null) {
    if (canProveAbsence(library)) {
      return { outcome: 'allow', previousShelf: null, existingTitle: null };
    }
    return {
      outcome: 'refused',
      reason: 'incomplete_library',
      message:
        'Could not verify the full library, so refused to change this book to avoid overwriting an existing shelf.',
    };
  }

  const { title, shelves } = existingBook;
  const refuse = (
    reason: ReadingStatusRefusal['reason'],
    message: string,
  ): ReadingStatusRefusal => ({ outcome: 'refused', reason, message, shelves, title });
  const [currentShelf, ...otherStatusShelves] = STATUS_SHELVES.filter((shelf) =>
    shelves.includes(shelf),
  );

  if (otherStatusShelves.length > 0) {
    return refuse(
      'ambiguous_shelves',
      `"${title}" is on more than one reading status shelf (${shelves.join(', ')}). Refused to move it: fix its shelves on Goodreads first.`,
    );
  }
  if (currentShelf === undefined) {
    return refuse(
      'custom_shelf_only',
      `"${title}" is only on custom shelves (${shelves.join(', ')}). Refused to move it to ${targetStatus}: change it on Goodreads.`,
    );
  }
  if (currentShelf === targetStatus) {
    return { outcome: 'already_on_shelf', shelf: targetStatus, title };
  }
  if (currentShelf === 'read') {
    return refuse(
      'already_read',
      `"${title}" is already on the read shelf. Rereading is not supported, so refused to move it to ${targetStatus}.`,
    );
  }
  return { outcome: 'allow', previousShelf: currentShelf, existingTitle: title };
};

export const evaluateLibraryRemoval = (
  input: LibraryRemovalInput,
  confirmDataLoss: boolean,
): LibraryRemovalDecision => {
  const { title, shelves, rating, hasReview, hasDates, hasPrivateNotes } = input;
  const hasUnknownShelves = shelves.length === 0;
  const hasNonToReadShelf = shelves.some((shelf) => shelf !== 'to-read');
  const shelfRisk = hasUnknownShelves
    ? ['shelves (unknown)']
    : hasNonToReadShelf
      ? [`shelves (${shelves.join(', ')})`]
      : [];
  const dataAtRisk = [
    ...shelfRisk,
    ...(rating !== null ? [`rating (${rating})`] : []),
    ...(hasReview ? ['review'] : []),
    ...(hasDates ? ['reading dates'] : []),
    ...(hasPrivateNotes ? ['private notes'] : []),
  ];
  if (dataAtRisk.length === 0 || confirmDataLoss) return { outcome: 'allow' };

  return {
    outcome: 'refused',
    reason: 'requires_data_loss_confirmation',
    dataAtRisk,
    message: `Removing "${title}" would permanently delete: ${dataAtRisk.join('; ')}. Nothing was removed. Show this list to the user and get explicit confirmation before calling again with confirm_data_loss: true.`,
  };
};

export const validateCalendarDate = (
  dateString: string,
  todayLocalIso: string,
): CalendarDate | null => {
  const [, yearText, monthText, dayText] = CALENDAR_DATE_PATTERN.exec(dateString) ?? [];
  if (yearText === undefined || monthText === undefined || dayText === undefined) return null;
  if (dateString > todayLocalIso) return null;

  const [year, month, day] = [Number(yearText), Number(monthText), Number(dayText)];
  const date = new Date(Date.UTC(year, month - 1, day));
  const isRealDate =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return isRealDate ? { year, month, day } : null;
};
