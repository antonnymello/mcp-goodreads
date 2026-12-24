import { describe, expect, it } from 'vitest';
import {
  evaluateLibraryRemoval,
  evaluateReadingStatusTransition,
  type LibraryRemovalInput,
  validateCalendarDate,
} from '../src/domain/reading-status.js';
import { buildBook, buildLibrary } from './support/book.js';

const libraryWith = (...shelves: string[]) =>
  buildLibrary({ books: [buildBook({ bookId: '0200', title: 'Paper Boat', shelves })] });

describe('evaluateReadingStatusTransition', () => {
  it.each([
    ['to-read', 'currently-reading'],
    ['to-read', 'read'],
    ['currently-reading', 'read'],
  ] as const)('allows %s -> %s', (previousShelf, target) => {
    expect(
      evaluateReadingStatusTransition(libraryWith(previousShelf, 'favorites'), '200', target),
    ).toEqual({ outcome: 'allow', previousShelf, existingTitle: 'Paper Boat' });
  });

  it.each(['currently-reading', 'read'] as const)('recognizes a book already on %s', (shelf) => {
    expect(evaluateReadingStatusTransition(libraryWith(shelf), '200', shelf)).toEqual({
      outcome: 'already_on_shelf',
      shelf,
      title: 'Paper Boat',
    });
  });

  it.each([
    [['read'], 'currently-reading', 'already_read'],
    [['did-not-finish'], 'read', 'custom_shelf_only'],
    [['to-read', 'read'], 'read', 'ambiguous_shelves'],
  ] as const)('refuses %j -> %s with %s', (shelves, target, reason) => {
    expect(evaluateReadingStatusTransition(libraryWith(...shelves), '200', target)).toMatchObject({
      outcome: 'refused',
      reason,
      shelves,
      title: 'Paper Boat',
    });
  });

  it('allows a missing book only when the library proves it is absent', () => {
    expect(evaluateReadingStatusTransition(libraryWith('read'), '300', 'read')).toEqual({
      outcome: 'allow',
      previousShelf: null,
      existingTitle: null,
    });
    const uncertainLibraries = [
      buildLibrary({ isComplete: false }),
      buildLibrary({ books: [buildBook({ bookId: null })] }),
    ];
    for (const library of uncertainLibraries) {
      expect(evaluateReadingStatusTransition(library, '300', 'read')).toMatchObject({
        outcome: 'refused',
        reason: 'incomplete_library',
      });
    }
  });
});

describe('validateCalendarDate', () => {
  it('accepts real dates up to today', () => {
    expect(validateCalendarDate('2024-02-29', '2026-12-24')).toEqual({
      year: 2024,
      month: 2,
      day: 29,
    });
    expect(validateCalendarDate('2026-12-24', '2026-12-24')).not.toBeNull();
  });

  it.each(['2026-02-30', '2025-02-29', '2026-13-01', '2026-00-10', '2026-12-25', '2026-1-1', ''])(
    'rejects %j',
    (dateString) => {
      expect(validateCalendarDate(dateString, '2026-12-24')).toBeNull();
    },
  );
});

describe('evaluateLibraryRemoval', () => {
  const cleanBook: LibraryRemovalInput = {
    title: 'Paper Boat',
    shelves: ['to-read'],
    rating: null,
    hasReview: false,
    hasDates: false,
    hasPrivateNotes: false,
  };

  it.each([false, true])('allows a clean to-read book with confirmation %s', (confirmDataLoss) => {
    expect(evaluateLibraryRemoval(cleanBook, confirmDataLoss)).toEqual({ outcome: 'allow' });
  });

  it.each<[Partial<LibraryRemovalInput>, string]>([
    [{ shelves: ['read'] }, 'shelves (read)'],
    [{ shelves: ['currently-reading'] }, 'shelves (currently-reading)'],
    [{ shelves: ['did-not-finish'] }, 'shelves (did-not-finish)'],
    [{ shelves: [] }, 'shelves (unknown)'],
    [{ shelves: ['to-read', 'favorites'] }, 'shelves (to-read, favorites)'],
    [{ rating: 4 }, 'rating (4)'],
    [{ hasReview: true }, 'review'],
    [{ hasDates: true }, 'reading dates'],
    [{ hasPrivateNotes: true }, 'private notes'],
  ])('requires confirmation to lose %o', (data, expectedRisk) => {
    const input = { ...cleanBook, ...data };

    expect(evaluateLibraryRemoval(input, false)).toEqual({
      outcome: 'refused',
      reason: 'requires_data_loss_confirmation',
      dataAtRisk: [expectedRisk],
      message: expect.stringContaining(expectedRisk),
    });
    expect(evaluateLibraryRemoval(input, true)).toEqual({ outcome: 'allow' });
  });

  it('lists everything at risk and how to confirm', () => {
    const decision = evaluateLibraryRemoval(
      {
        title: 'Paper Boat',
        shelves: ['read', 'favorites'],
        rating: 5,
        hasReview: true,
        hasDates: true,
        hasPrivateNotes: true,
      },
      false,
    );

    expect(decision).toMatchObject({
      dataAtRisk: [
        'shelves (read, favorites)',
        'rating (5)',
        'review',
        'reading dates',
        'private notes',
      ],
      message: expect.stringMatching(/Paper Boat.*explicit confirmation.*confirm_data_loss: true/),
    });
  });
});
