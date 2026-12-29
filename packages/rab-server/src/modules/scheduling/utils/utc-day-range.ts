import { BadRequestException } from '@nestjs/common';

/** A calendar day only (`YYYY-MM-DD`): a time or an offset would make the day boundary ambiguous. */
export const CALENDAR_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC of a `YYYY-MM-DD` day; a 400 for anything else, including a day that does not exist (`2026-02-30`). */
function utcMidnight(day: string, field: string): Date {
  if (!CALENDAR_DAY_PATTERN.test(day)) throw new BadRequestException(`${field} must be a date (YYYY-MM-DD).`);
  const at = new Date(`${day}T00:00:00.000Z`);
  // `Date` rolls an impossible day over (Feb 30 -> Mar 2); round-tripping the day catches it. Year 0000 is refused too:
  // JS accepts it, PostgreSQL's timestamptz does not (a 500 instead of a 400).
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day || at.getUTCFullYear() < 1) {
    throw new BadRequestException(`${field} must be a date (YYYY-MM-DD).`);
  }
  return at;
}

/**
 * BUG-006: an inclusive `[from, to]` range of UTC calendar days as the half-open instant bounds `[from, toExclusive)`
 * (`toExclusive` = the day after `to`, midnight UTC) — the same basis as `GET /offers`' `shiftDateFrom/To`. Either bound
 * may be absent. Checked here as well as in the DTO, so a direct service call (job, CLI, another service) is checked too.
 * `from` after `to` is not an error: it is an empty range, as the browser filter it replaces treated it.
 */
export function utcDayRange(from?: string, to?: string): { from?: Date; toExclusive?: Date } {
  return {
    from: from === undefined ? undefined : utcMidnight(from, 'shiftDateFrom'),
    toExclusive: to === undefined ? undefined : new Date(utcMidnight(to, 'shiftDateTo').getTime() + DAY_MS),
  };
}
