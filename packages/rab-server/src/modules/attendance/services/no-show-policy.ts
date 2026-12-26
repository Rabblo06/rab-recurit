/**
 * Missing attendance is NOT a confirmed no-show (owner rule 2026-10-21).
 *
 * - The shift monitor (`rab-worker` shift-monitor.job.ts) flags a still-confirmed seat with no Check In and no attendance
 *   row as a PROVISIONAL no-show this long after the staff member's scheduled start (until BUG-004 it did so by writing
 *   `shift_assignment.status = 'no_show'` with `attendance_reviewed_at IS NULL`). It never confirms or finalises anything.
 * - BUG-004 (owner decision W4 (a), 2026-12-19): the Worker's mark is a FLAG only — the completed `no-show:<assignment>`
 *   worker_event, the manager's notification and the `shift_assignment.no_show` audit row. The seat stays `confirmed`, so
 *   an otherwise eligible late arrival can still check in and clock in; that attendance is marked late for the manager's
 *   review (`isLateArrival`). Seats already `no_show` (manager-confirmed, reopened, or flagged before this change) keep
 *   the old meaning below.
 * - A manager CONFIRMS the no-show with the explicit attendance-review action on that seat (`attendance_reviewed_at`
 *   set). The same threshold is the earliest a manager may confirm one, so a staff member running a few minutes late
 *   can never be confirmed absent before the system itself would have flagged them.
 * - Until confirmed (and before the report is finalised) a manager may record verified attendance instead, which
 *   supersedes the provisional mark (`no_show → completed`, `AttendanceService.recordAttendance`).
 */
export const NO_SHOW_GRACE_MINUTES = 30;

/**
 * Owner decision 2026-12-18 (backend speed sweep SW-3, item 4b): the shift monitor's provisional no-show scan looks back at
 * most this many days after the SHIFT ends (`s.ends_at`). A never-started past shift can stay open / offered / partially
 * filled / fully filled / confirmed for ever, so without a bound the scan re-read every such seat on every tick. A still
 * confirmed, never checked-in seat on a shift that ended longer ago than this is never flagged by the Worker; the
 * `shift:no-show-backlog` command lists those seats, read-only, for a manager's manual review (run once at roll-out).
 */
export const NO_SHOW_SCAN_WINDOW_DAYS = 7;

/**
 * BUG-004: arrival evidence (Check In, else the clock-in) at or after the no-show threshold — the moment the Worker flags a
 * provisional no-show — is late attendance for the manager's review. Fails closed only towards review: an unreadable time
 * is not "late" (nothing to mark), a missing arrival is not an arrival.
 */
export function isLateArrival(scheduledStart: Date, arrivedAt: Date | string | null | undefined): boolean {
  if (!arrivedAt) return false;
  const arrived = new Date(arrivedAt).getTime();
  const threshold = scheduledStart.getTime() + NO_SHOW_GRACE_MINUTES * 60_000;
  return Number.isFinite(arrived) && Number.isFinite(threshold) && arrived >= threshold;
}

/** Audit metadata for a staff Check In / Clock In: `{ lateArrival, noShowGraceMinutes }` only when the arrival is late. */
export function lateArrivalMetadata(scheduledStart: Date, arrivedAt: Date | string | null | undefined): Record<string, unknown> {
  return isLateArrival(scheduledStart, arrivedAt) ? { lateArrival: true, noShowGraceMinutes: NO_SHOW_GRACE_MINUTES } : {};
}

const SQL_ALIAS = /^[a-z][a-z0-9_]*$/;
/** A `businessTables(manager)` name: `core.attendance` or `"ws_<hex>".attendance` style, never input. */
const SQL_TABLE = /^("?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?$/;

/**
 * BUG-008: the Worker's provisional no-show flag key for one seat, as a column of a FENCED derived table (`OFFSET 0`), or
 * NULL when the seat cannot carry a live flag. A seat carries one only while it is still what the Worker flags: `confirmed`,
 * no Check In, no attendance row (`shift-monitor.job.ts`, no-show branch). A Check In or any attendance row resolves it.
 * Select it INSIDE the fenced derived table and compare it with `provisionalNoShowSql` OUTSIDE: the non-leakproof
 * `'no-show:' || id::text` then stays out of the worker_event qual, so under worker_event's RLS the probe is a leakproof
 * `text = text` on worker_event_event_key_key (the §85.5a pattern) instead of hashing the organisation's whole ledger.
 * `sa` is a trusted alias from source code; `attendanceTable` is `businessTables(manager).attendance`.
 */
export function noShowFlagKeySql(sa: string, attendanceTable: string): string {
  if (!SQL_ALIAS.test(sa)) throw new Error('Invalid SQL alias');
  if (!SQL_TABLE.test(attendanceTable)) throw new Error('Invalid SQL table');
  // sql-injection-reviewed: a regex-checked alias and a regex-checked businessTables() name; no value reaches the text.
  return `CASE WHEN ${sa}.status = 'confirmed' AND ${sa}.checked_in_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM ${attendanceTable} nsa WHERE nsa.shift_assignment_id = ${sa}.id)
               THEN 'no-show:' || ${sa}.id::text END`;
}

/**
 * BUG-008: THE "provisional no-show" predicate for counts and lists, on the columns of a fenced derived table `n` that
 * exposes `status`, `attendance_reviewed_at`, `organisation_id` and `no_show_key` (`noShowFlagKeySql`). Provisional is
 * EITHER
 *  - a seat already `no_show` without a manager review (flagged before BUG-004, or a confirmed no-show the manager
 *    reopened) — unchanged, or
 *  - since BUG-004, a seat the Worker FLAGGED: its `no-show:<seat>` worker_event completed (a cancelled event is a flag the
 *    Worker withdrew) while the seat is still unresolved (`no_show_key` not NULL).
 * A manager-confirmed no-show is not provisional (`status = 'no_show'` with a review). The organisation equality repeats,
 * in the query, what worker_event's RLS already enforces (layer 3 under layer 4).
 */
export function provisionalNoShowSql(n: string): string {
  if (!SQL_ALIAS.test(n)) throw new Error('Invalid SQL alias');
  // sql-injection-reviewed: a regex-checked alias; no value reaches the text.
  return `((${n}.status = 'no_show' AND ${n}.attendance_reviewed_at IS NULL)
            OR (${n}.no_show_key IS NOT NULL
                AND EXISTS (SELECT 1 FROM core.worker_event we
                             WHERE we.event_key = ${n}.no_show_key AND we.status = 'completed' AND we.organisation_id = ${n}.organisation_id)))`;
}
