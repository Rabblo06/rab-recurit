import type { ScanJobDefinition } from './scan-jobs';

/**
 * Perf step 7 (idle / Neon): ONE maintenance window.
 *
 * A database that suspends after about 5 minutes without a query (Neon) stays awake as long as something queries it more
 * often than that. Idle-quiet B2 already put the nine business timers' fallback tick, payroll period attention and staff
 * document expiry on the multiples of their interval on the epoch, so they all wake the database at the same instant
 * (with the default fallback of 1800 s: hh:00 and hh:30 UTC). This file puts the remaining background work that no
 * business deadline depends on in the SAME window:
 *
 *  - the housekeeping scans in MAINTENANCE_WINDOW_SCAN_JOB_NAMES run on the window's slots (aligned on the epoch) and never
 *    more often than once per window: their own interval is rounded UP to a whole number of windows (account-invite
 *    clean-up 900 s -> 1800 s, login-handoff clean-up 15 min -> 30 min; the daily scans stay daily, at 00:00 UTC);
 *  - the five outbox safety sweeps (outbox-sweep.ts) tick on the epoch grid of their own interval, and once fully backed
 *    off they run only on the window's slots (at most one window between two sweeps instead of 8 ticks = 40 min at the
 *    defaults; a window longer than the doubling ladder's own maximum keeps that ladder, so the gap never grows).
 *
 * The window is the business fallback interval (WORKER_BUSINESS_SCAN_FALLBACK_SECONDS, 900-3600 s, default 1800), so the
 * two can never drift apart, and it exists only while business-scan planning is on (bullmq scheduler, separate shift scans,
 * WORKER_BUSINESS_SCAN_PLANNING not `off`): `off`, interval mode and combined mode keep every cadence exactly as before.
 *
 * NOT in the window, on purpose: the business timers (offer expiry, manager confirmation, replacement staff, shift and
 * attendance monitors, late clock-in, cancellation follow-up, shift report, final timesheet: they run at their next due time
 * and keep their own fallback), payroll period attention and staff document expiry (already aligned, intervals unchanged),
 * the AI stale-turn sweep (a user-visible repair, off by default) and the realtime / push dispatch (only the sweep part of
 * an outbox dispatcher is grouped; a committed row still wakes its dispatcher within about a second).
 */
export const MAINTENANCE_WINDOW_SCAN_JOB_NAMES: readonly string[] = Object.freeze([
  'account-invite-cleanup',
  'login-handoff-cleanup',
  'storage-cleanup',
  'workspace-provisioning-health',
  'daily-retention',
]);

export const isMaintenanceWindowScan = (def: Pick<ScanJobDefinition, 'jobName'>): boolean => MAINTENANCE_WINDOW_SCAN_JOB_NAMES.includes(def.jobName);

/**
 * A maintenance scan's interval inside a window of `windowMs`: its own interval rounded UP to a whole number of windows, so
 * it runs on the window's slots and never more often than before. Fail closed on a non-positive or non-integer input.
 */
export function maintenanceWindowIntervalMs(ownMs: number, windowMs: number): number {
  if (!Number.isInteger(ownMs) || ownMs <= 0 || !Number.isInteger(windowMs) || windowMs <= 0) {
    throw new Error('maintenance window: intervals must be positive whole milliseconds');
  }
  return Math.ceil(ownMs / windowMs) * windowMs;
}
