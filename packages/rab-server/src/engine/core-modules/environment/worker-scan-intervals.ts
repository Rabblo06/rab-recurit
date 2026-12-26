// Phase A pa-intervals — worker scan interval settings (new file; additive).
/**
 * The polling interval of each periodic scan of the jobs process (`packages/rab-worker/src/core/scheduler/scan-jobs.ts`),
 * as validated environment settings in whole SECONDS. ONE table, read by:
 *   - `EnvironmentVariables` (environment-variables.ts): each key's default and its @Min/@Max bounds — a value outside the
 *     bounds, a non-integer or a non-number refuses to boot, like every other env key;
 *   - the Worker's scan registry: which key drives which scan, plus a defence-in-depth re-check of the same bounds.
 *
 * DEFAULTS ARE EXACTLY THE PRE-EXISTING HARD-CODED CADENCES (the constants scan-jobs.ts used to hold, themselves copied
 * from the pre-BullMQ main.ts) — leaving every key unset changes nothing. scan-jobs.spec.ts proves it against an
 * independently hand-transcribed table.
 *
 * The scan that ALREADY had a minutes setting keeps it, unchanged in name, unit, default and bounds:
 * LOGIN_HANDOFF_CLEANUP_INTERVAL_MINUTES. (Idle-quiet E: outbox retention and AI retention no longer have their own scans —
 * they are steps of the daily retention job — so OUTBOX_RETENTION_INTERVAL_MINUTES and AI_RETENTION_INTERVAL_MINUTES are
 * no longer read.)
 *
 * Idle-quiet B1 EXCEPTION to "defaults are the old cadences": the five OUTBOX dispatchers (email, push, realtime, shift
 * statement, report export) are woken by an enqueue after the producing transaction commits
 * (engine/worker-shared/dispatch-wake), so their scheduler is only a long SAFETY SWEEP: default 300 s, bounds up to 3600 s,
 * and the Worker doubles it (up to 8×) while consecutive sweeps find nothing (rab-worker core/scheduler/outbox-sweep.ts).
 * In WORKER_SCHEDULER=interval (development / test only) nothing consumes a wake, so those five keep their old short poll
 * (`OUTBOX_DISPATCH_INTERVAL_MODE_POLL_SECONDS`, engine/worker-shared/dispatch-wake/outbox-dispatch-wake.ts) whatever larger value is configured.
 *
 * BOUNDS ARE OWNER ASSUMPTIONS (Phase A hand-back), chosen so a typo cannot make a business-timing scan dangerously slow:
 *  - outbox safety sweeps (email / push / realtime / shift statement / report export, idle-quiet B1): 300 s default,
 *    up to 3600 s. Delivery latency is the wake's (about 1 s), not the sweep's; the sweep bounds only how long a row
 *    whose wake was lost (a crash between commit and enqueue, Redis down) waits.
 *  - offer expiry, manager confirmation timeout, cancellation follow-up (60 s): 10–300 s — at most 5 min of lag past an
 *    offer's / confirmation's deadline.
 *  - late clock-in, replacement staff (120 s): 30–600 s — with LATE_CLOCK_IN_GRACE_MINUTES=10 a late flag still lands
 *    before the 30-minute no-show escalation.
 *  - shift monitor (300 s): 30–600 s — the clock-in-window-open reminder window is CLOCK_IN_EARLY_MINUTES (15 by default)
 *    wide; a scan interval longer than that window could skip the reminder entirely.
 *  - attendance monitor (300 s): 30–900 s.
 *  - shift report scheduler, final timesheet (300 s): 60–900 s.
 *  - payroll period attention (1800 s): 300–7200 s.
 *  - account-invite cleanup (900 s): 60–3600 s.
 *  - daily retention, storage cleanup (86 400 s): 3600–86 400 s — housekeeping that touches retention may be made more
 *    frequent but never less frequent than today. (Idle-quiet E: the daily retention job replaced the token-cleanup scan
 *    and took over its cadence and bounds; WORKER_TOKEN_CLEANUP_INTERVAL_SECONDS is no longer read.)
 */
export interface WorkerScanIntervalSetting {
  /** The scan's BullMQ job name (`ScanJobDefinition.jobName`). */
  jobName: string;
  defaultSeconds: number;
  minSeconds: number;
  maxSeconds: number;
}

const s = (jobName: string, defaultSeconds: number, minSeconds: number, maxSeconds: number): WorkerScanIntervalSetting =>
  Object.freeze({ jobName, defaultSeconds, minSeconds, maxSeconds });

export const WORKER_SCAN_INTERVAL_SETTINGS = Object.freeze({
  WORKER_ACCOUNT_INVITE_CLEANUP_INTERVAL_SECONDS: s('account-invite-cleanup', 900, 60, 3_600),
  WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: s('email-dispatch', 300, 1, 3_600),
  WORKER_PUSH_DISPATCH_INTERVAL_SECONDS: s('push-dispatch', 300, 1, 3_600),
  WORKER_SHIFT_MONITOR_INTERVAL_SECONDS: s('shift-monitor', 300, 30, 600),
  WORKER_ATTENDANCE_MONITOR_INTERVAL_SECONDS: s('attendance-monitor', 300, 30, 900),
  WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS: s('late-clock-in', 120, 30, 600),
  WORKER_SHIFT_CANCELLATION_FOLLOWUP_INTERVAL_SECONDS: s('shift-cancellation-followup', 60, 10, 300),
  WORKER_OFFER_EXPIRY_INTERVAL_SECONDS: s('offer-expiry', 60, 10, 300),
  WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS: s('manager-confirmation-timeout', 60, 10, 300),
  WORKER_REPLACEMENT_STAFF_INTERVAL_SECONDS: s('replacement-staff', 120, 30, 600),
  // Idle-quiet E: one daily retention job (token cleanup + outbox retention + AI retention), replacing the token-cleanup scan.
  WORKER_DAILY_RETENTION_INTERVAL_SECONDS: s('daily-retention', 86_400, 3_600, 86_400),
  WORKER_STORAGE_CLEANUP_INTERVAL_SECONDS: s('storage-cleanup', 86_400, 3_600, 86_400),
  WORKER_SHIFT_REPORT_SCHEDULER_INTERVAL_SECONDS: s('shift-report-scheduler', 300, 60, 900),
  WORKER_FINAL_TIMESHEET_INTERVAL_SECONDS: s('final-timesheet', 300, 60, 900),
  WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS: s('shift-statement-dispatch', 300, 1, 3_600),
  WORKER_PAYROLL_PERIOD_ATTENTION_INTERVAL_SECONDS: s('payroll-period-attention', 1_800, 300, 7_200),
  // Lane D: staff document expiry alerts (30 / 7 / 0 days; idempotent per document and threshold).
  WORKER_STAFF_DOCUMENT_EXPIRY_INTERVAL_SECONDS: s('staff-document-expiry', 3_600, 300, 86_400),
  // Owner decision 29: background report exports (build pending ones, delete files 24 h after they were ready).
  WORKER_REPORT_EXPORT_INTERVAL_SECONDS: s('report-export', 300, 5, 3_600),
  WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS: s('realtime-outbox-publish', 300, 1, 3_600),
} as const satisfies Record<string, WorkerScanIntervalSetting>);

export type WorkerScanIntervalKey = keyof typeof WORKER_SCAN_INTERVAL_SETTINGS;

/**
 * Phase D-Q4a (owner decision OD-1, 2026-11-04): the interval keys of the four 300-s scans that
 * WORKER_SHIFT_SCAN_MODE=combined folds into one workspace walk, in registration order. Late clock-in (120 s) is NOT a
 * member (extending the set needs a new owner decision; OD-2 then fixes late clock-in before no-show).
 */
export const COMBINED_SHIFT_SCAN_MEMBER_KEYS = Object.freeze([
  'WORKER_SHIFT_MONITOR_INTERVAL_SECONDS',
  'WORKER_ATTENDANCE_MONITOR_INTERVAL_SECONDS',
  'WORKER_SHIFT_REPORT_SCHEDULER_INTERVAL_SECONDS',
  'WORKER_FINAL_TIMESHEET_INTERVAL_SECONDS',
] as const satisfies readonly WorkerScanIntervalKey[]);

/** The combined scan's tick may not be shorter than this (fail closed on degenerate settings such as 301 s and 300 s). */
export const COMBINED_SHIFT_SCAN_MIN_TICK_SECONDS = 30;

/**
 * The combined scan's tick in seconds: the greatest common divisor of the members' intervals, so every member interval is
 * a whole number of ticks and no member ever runs less often than in separate mode. Throws on an empty list or a
 * non-positive / non-integer interval (fail closed); the 30-s floor is checked by the callers that know the mode.
 */
export function combinedShiftScanTickSeconds(memberSeconds: readonly number[]): number {
  if (!memberSeconds.length) throw new Error('combined shift scan: no member intervals');
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  return memberSeconds.reduce((acc, seconds) => {
    if (!Number.isInteger(seconds) || seconds <= 0) throw new Error('combined shift scan: member intervals must be positive whole seconds');
    return gcd(acc, seconds);
  }, 0);
}

export const WORKER_SCAN_INTERVAL_KEYS = Object.freeze(Object.keys(WORKER_SCAN_INTERVAL_SETTINGS) as WorkerScanIntervalKey[]);
