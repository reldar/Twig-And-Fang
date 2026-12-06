/**
 * Twig & Fang — Deterministic UTC Daily Calendar, Park Numbering & Sunday Safari Schedule
 *
 * Pure, zero-DOM module shared by server, generator scripts, and tests.
 * - Park #001 = Monday 2026-11-30 (UTC)
 * - Every UTC day gets a unique incrementing park number (`Park #001, #002, ...`).
 * - Every 2nd Sunday (`weekday === 6 && weekIndex % 2 === 0`, starting Sun 2026-12-06)
 *   is a bi-weekly "Sunday Safari" event: extra hard + double points (2x).
 */

import { formatUtcDayKey, type SpecialEventKind, type WeekdayIndex } from './types';

/** Monday 2026-11-30T00:00:00.000Z — aligns Park #001 with Monday (`weekday === 0`). */
export const DAILY_EPOCH_UTC_MS = Date.UTC(2026, 10, 30);
export const MS_PER_UTC_DAY = 86_400_000 as const;

/** Bumped whenever generation algorithm changes so persisted/bank days stay immutable. */
export const GENERATOR_VERSION = 1 as const;

export const DAY_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** Parses a `YYYY-MM-DD` UTC day key into UTC midnight milliseconds, or `null` if invalid. */
export function parseUtcDayKeyMs(dayKey: string): number | null {
  if (!DAY_KEY_REGEX.test(dayKey)) return null;
  const [yStr, mStr, dStr] = dayKey.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms);
  if (
    !Number.isFinite(ms) ||
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  return ms;
}

/** Converts a `Date` to its UTC midnight timestamp in milliseconds. */
export function utcMidnightMsFromDate(utcDate: Date): number {
  return Date.UTC(
    utcDate.getUTCFullYear(),
    utcDate.getUTCMonth(),
    utcDate.getUTCDate(),
  );
}

/** Formats a UTC `Date` as `YYYY-MM-DD`. */
export function dayKeyFromDate(utcDate: Date = new Date()): string {
  return formatUtcDayKey(utcDate);
}

/** Shifts a `YYYY-MM-DD` UTC day key by `deltaDays`. */
export function shiftDayKey(dayKey: string, deltaDays: number): string {
  const ms = parseUtcDayKeyMs(dayKey);
  if (ms === null) {
    throw new Error(`Invalid UTC dayKey: "${dayKey}"`);
  }
  return formatUtcDayKey(new Date(ms + Math.trunc(deltaDays) * MS_PER_UTC_DAY));
}

/** Zero-based UTC days elapsed since `DAILY_EPOCH_UTC_MS`. */
export function daysSinceEpochFromDayKey(dayKey: string): number {
  const ms = parseUtcDayKeyMs(dayKey);
  if (ms === null) {
    throw new Error(`Invalid UTC dayKey: "${dayKey}"`);
  }
  return Math.floor((ms - DAILY_EPOCH_UTC_MS) / MS_PER_UTC_DAY);
}

/** Unique 1-based daily park number for a UTC `dayKey` (`2026-11-30` -> `1`). */
export function parkNumberFromDayKey(dayKey: string): number {
  return daysSinceEpochFromDayKey(dayKey) + 1;
}

/** Inverse of `parkNumberFromDayKey`: maps 1-based `parkNumber` to UTC `YYYY-MM-DD`. */
export function dayKeyFromParkNumber(parkNumber: number): string {
  const n = Math.trunc(parkNumber);
  return formatUtcDayKey(new Date(DAILY_EPOCH_UTC_MS + (n - 1) * MS_PER_UTC_DAY));
}

/** Converts a UTC `dayKey` into `WeekdayIndex` (`0 = Mon .. 6 = Sun`). */
export function weekdayFromDayKey(dayKey: string): WeekdayIndex {
  const ms = parseUtcDayKeyMs(dayKey);
  if (ms === null) {
    throw new Error(`Invalid UTC dayKey: "${dayKey}"`);
  }
  return ((new Date(ms).getUTCDay() + 6) % 7) as WeekdayIndex;
}

/**
 * True on bi-weekly "Sunday Safari" event days: every 2nd Sunday starting
 * Sunday 2026-12-06 (`weekIndex = 0`), then Dec 20, Jan 3, Jan 17, etc.
 */
export function isSundaySafariDayKey(dayKey: string): boolean {
  const days = daysSinceEpochFromDayKey(dayKey);
  if (days < 0) return false;
  const weekday = weekdayFromDayKey(dayKey);
  if (weekday !== 6) return false;
  const weekIndex = Math.floor(days / 7);
  return weekIndex % 2 === 0;
}

/** Returns the scheduled special event for `dayKey`, if any. */
export function specialEventForDayKey(dayKey: string): SpecialEventKind | undefined {
  return isSundaySafariDayKey(dayKey) ? 'sunday_safari' : undefined;
}

/** Returns the points multiplier for `dayKey` (`2` on Sunday Safari, `1` otherwise). */
export function pointsMultiplierForDayKey(dayKey: string): 1 | 2 {
  return isSundaySafariDayKey(dayKey) ? 2 : 1;
}

// ---------------------------------------------------------------------------
// UTC Month Key & Monthly Standings Helpers (`YYYY-MM`)
// ---------------------------------------------------------------------------

export const MONTH_KEY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

const UTC_MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** Extracts `YYYY-MM` from a `YYYY-MM-DD` UTC day key. */
export function monthKeyFromDayKey(dayKey: string): string {
  if (!DAY_KEY_REGEX.test(dayKey)) {
    throw new Error(`Invalid UTC dayKey: "${dayKey}"`);
  }
  return dayKey.slice(0, 7);
}

/** Formats a UTC `Date` as `YYYY-MM`. */
export function monthKeyFromDate(utcDate: Date = new Date()): string {
  return monthKeyFromDayKey(formatUtcDayKey(utcDate));
}

/** Returns the previous UTC month key (`2026-01` -> `2025-12`). */
export function previousMonthKey(monthKey: string): string {
  if (!MONTH_KEY_REGEX.test(monthKey)) {
    throw new Error(`Invalid UTC monthKey: "${monthKey}"`);
  }
  const [yStr, mStr] = monthKey.split('-');
  let year = Number(yStr);
  let month = Number(mStr) - 1;
  if (month < 1) {
    month = 12;
    year -= 1;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

/** Returns the next UTC month key (`2026-12` -> `2027-01`). */
export function nextMonthKey(monthKey: string): string {
  if (!MONTH_KEY_REGEX.test(monthKey)) {
    throw new Error(`Invalid UTC monthKey: "${monthKey}"`);
  }
  const [yStr, mStr] = monthKey.split('-');
  let year = Number(yStr);
  let month = Number(mStr) + 1;
  if (month > 12) {
    month = 1;
    year += 1;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

/** Formats `2026-12` as `"December 2026"` without locale dependence. */
export function formatMonthLabel(monthKey: string): string {
  if (!MONTH_KEY_REGEX.test(monthKey)) return monthKey;
  const [yStr, mStr] = monthKey.split('-');
  const name = UTC_MONTH_NAMES[Number(mStr) - 1] ?? mStr;
  return `${name} ${yStr}`;
}

/** Formats `2026-12` as `"December"`. */
export function formatMonthName(monthKey: string): string {
  if (!MONTH_KEY_REGEX.test(monthKey)) return monthKey;
  const [, mStr] = monthKey.split('-');
  return UTC_MONTH_NAMES[Number(mStr) - 1] ?? monthKey;
}

/** Returns the first Sunday Safari `YYYY-MM-DD` date inside `monthKey`, if any. */
export function firstSundaySafariInMonth(monthKey: string): string | null {
  if (!MONTH_KEY_REGEX.test(monthKey)) return null;
  const [yStr, mStr] = monthKey.split('-');
  const year = Number(yStr);
  const monthIdx = Number(mStr) - 1;
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  for (let day = 1; day <= daysInMonth; day += 1) {
    const dayKey = `${monthKey}-${String(day).padStart(2, '0')}`;
    if (isSundaySafariDayKey(dayKey)) return dayKey;
  }
  return null;
}
