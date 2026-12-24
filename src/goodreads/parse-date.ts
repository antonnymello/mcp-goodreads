import type { PartialDate } from '../domain/book.js';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const DATE_PATTERN = /^(?:([A-Za-z]{3})[a-z]*\s+)?(?:(\d{1,2}),\s*)?(\d{1,4})$/;

export const parseGoodreadsDate = (text: string): PartialDate | null => {
  const [, monthName, day, year] = DATE_PATTERN.exec(text.trim()) ?? [];
  if (year === undefined) return null;
  const paddedYear = year.padStart(4, '0');
  if (monthName === undefined) return paddedYear;

  const monthIndex = MONTHS.indexOf(monthName.toLowerCase());
  if (monthIndex === -1) return null;
  const month = String(monthIndex + 1).padStart(2, '0');
  return day === undefined
    ? `${paddedYear}-${month}`
    : `${paddedYear}-${month}-${day.padStart(2, '0')}`;
};
