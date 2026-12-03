import { AppError } from '../errors/app-error.js';

const LAGOS_OFFSET_MS = 3_600_000; // WAT, UTC+1 all year (no daylight saving).
const DAY_MS = 86_400_000;

/** Midnight in Lagos at the start of a `YYYY-MM-DD` day, as an instant. */
export function lagosDayStart(day: string): Date {
  return new Date(Date.parse(`${day}T00:00:00Z`) - LAGOS_OFFSET_MS);
}

/** Today's date in Lagos as `YYYY-MM-DD`. */
export function lagosToday(now = new Date()): string {
  return new Date(now.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** Start of the current calendar month in Lagos. */
export function lagosMonthStart(now = new Date()): Date {
  return lagosDayStart(`${lagosToday(now).slice(0, 7)}-01`);
}

/**
 * Inclusive Lagos calendar days → half-open instant range [gte, lt). Defaults to the last 30
 * days; ranges longer than `maxDays` are refused so reports stay bounded.
 */
export function lagosRange(
  from: string | undefined,
  to: string | undefined,
  { defaultDays = 30, maxDays = 366, now = new Date() } = {},
): { gte: Date; lt: Date; from: string; to: string } {
  const toDay = to ?? lagosToday(now);
  const fromDay =
    from ??
    new Date(lagosDayStart(toDay).getTime() - (defaultDays - 1) * DAY_MS + LAGOS_OFFSET_MS)
      .toISOString()
      .slice(0, 10);
  const gte = lagosDayStart(fromDay);
  const lt = new Date(lagosDayStart(toDay).getTime() + DAY_MS);
  if (lt <= gte) {
    throw AppError.validation([
      { path: 'to', message: 'The end date must not be before the start' },
    ]);
  }
  if ((lt.getTime() - gte.getTime()) / DAY_MS > maxDays) {
    throw AppError.validation([
      { path: 'from', message: `Choose a range of at most ${maxDays} days` },
    ]);
  }
  return { gte, lt, from: fromDay, to: toDay };
}
