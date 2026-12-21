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
