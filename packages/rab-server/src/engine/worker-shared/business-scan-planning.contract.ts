import { SCAN_QUEUES } from './queue-registry';
import { WORKER_SCAN_INTERVAL_SETTINGS, WorkerScanIntervalKey } from '../core-modules/environment/worker-scan-intervals';

/**
 * Idle-quiet B2: next-due planning for the business scans (pure constants and pure functions — no Nest, no Redis, no
 * database). Read by the API (wake after a committed write) and by the Worker (plan the next run after each run, register
 * the fallback schedulers).
 *
 * WHAT CHANGES IS ONLY WHEN A SCAN RUNS, NEVER WHAT IT CHECKS. Every planned run is the scan's own unchanged job (same
 * name, same metadata-only payload `{ v: 1 }`, same processor, same runtime overlap guard and cross-replica scan lock,
 * same tenant binding and RLS), just added at a chosen time:
 *
 *  - FALLBACK: each planned scan keeps ONE BullMQ job scheduler (`crewflow:<queue>:<jobName>`), now ticking every
 *    WORKER_BUSINESS_SCAN_FALLBACK_SECONDS (default 1800, at least 900), aligned to that interval on the epoch so every
 *    planned scan wakes the database at the same instant instead of each on its own phase.
 *  - NEXT DUE: after a run the Worker computes, read-only, the earliest time the scan's discovery could find work and adds
 *    a delayed one-shot run for that time (if it falls before the next fallback tick).
 *  - RETRY: when the run failed, did work (a LIMIT may have cut the batch), or rows are already overdue, the next run is
 *    one existing `WORKER_<JOB>_INTERVAL_SECONDS` later — exactly the pre-B2 cadence, so a backlog drains as fast as before.
 *  - WAKE: a committed write that can bring a due time nearer (offer sent, staff accepted, assignment confirmed, clock-in,
 *    clock-out, shift cancelled, ...) adds a run of the affected scans at the end of the current
 *    `WORKER_<JOB>_INTERVAL_SECONDS` bucket — so a new due time is seen no later than the pre-B2 tick would have seen it,
 *    and a burst of writes never runs a scan more often than before.
 *
 * Fail closed: anything that cannot plan (next-due query failed, Redis refused the add) leaves the fallback tick, and a
 * failed next-due query plans a retry at the pre-B2 cadence — never "never".
 *
 * Enabled only with WORKER_SCHEDULER=bullmq, WORKER_SHIFT_SCAN_MODE=separate and WORKER_BUSINESS_SCAN_PLANNING=on
 * (default). `off` (or interval mode, or combined mode) is exactly the pre-B2 behaviour: every scan on its own
 * `WORKER_<JOB>_INTERVAL_SECONDS` tick, no planned jobs, no wake.
 */
export const PLANNED_SCAN_JOBS = Object.freeze([
  { queue: SCAN_QUEUES.offers, jobName: 'offer-expiry', retryKey: 'WORKER_OFFER_EXPIRY_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.offers, jobName: 'manager-confirmation-timeout', retryKey: 'WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.offers, jobName: 'replacement-staff', retryKey: 'WORKER_REPLACEMENT_STAFF_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.shifts, jobName: 'shift-monitor', retryKey: 'WORKER_SHIFT_MONITOR_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.shifts, jobName: 'attendance-monitor', retryKey: 'WORKER_ATTENDANCE_MONITOR_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.shifts, jobName: 'late-clock-in', retryKey: 'WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.shifts, jobName: 'shift-cancellation-followup', retryKey: 'WORKER_SHIFT_CANCELLATION_FOLLOWUP_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.reports, jobName: 'shift-report-scheduler', retryKey: 'WORKER_SHIFT_REPORT_SCHEDULER_INTERVAL_SECONDS' },
  { queue: SCAN_QUEUES.reports, jobName: 'final-timesheet', retryKey: 'WORKER_FINAL_TIMESHEET_INTERVAL_SECONDS' },
] as const satisfies ReadonlyArray<{ queue: string; jobName: string; retryKey: WorkerScanIntervalKey }>);

export type PlannedScanJob = (typeof PLANNED_SCAN_JOBS)[number];
export type PlannedScanJobName = PlannedScanJob['jobName'];
export type PlannedScanQueue = PlannedScanJob['queue'];

export const PLANNED_SCAN_JOB_NAMES: readonly PlannedScanJobName[] = Object.freeze(PLANNED_SCAN_JOBS.map((j) => j.jobName));

export function plannedScanJob(jobName: string): PlannedScanJob | undefined {
  return PLANNED_SCAN_JOBS.find((j) => j.jobName === jobName);
}

/**
 * Scans whose scheduler is aligned to its interval on the epoch while planning is on: the planned scans (at the fallback
 * interval) plus the two remaining business timers that keep a fixed cadence — payroll period attention (1800 s, a
 * once-per-ended-period notice) and staff document expiry (3600 s). Both are whole multiples of 900 s, so with the default
 * settings they fire on the same instants as the fallback ticks instead of waking the database separately. Their intervals
 * and rules are unchanged; only their phase moves once.
 */
export const ALIGNED_SCAN_JOB_NAMES: readonly string[] = Object.freeze([...PLANNED_SCAN_JOB_NAMES, 'payroll-period-attention', 'staff-document-expiry']);

export const BUSINESS_SCAN_FALLBACK_DEFAULT_SECONDS = 1800;
export const BUSINESS_SCAN_FALLBACK_MIN_SECONDS = 900;
export const BUSINESS_SCAN_FALLBACK_MAX_SECONDS = 3600;
/** Planned runs are added this long AFTER the computed due time, so a strict `< now()` predicate is already true. */
export const PLAN_MARGIN_MS = 2_000;
/** Due times are bucketed to this granularity for the planned job's id, so several runs planning the same time add ONE job. */
export const PLAN_BUCKET_MS = 5_000;

export interface BusinessScanPlanningSettings {
  enabled: boolean;
  fallbackSeconds: number;
}

/**
 * The ONE reading of the planning switches, identical in the API (registration, wake) and the Worker (scheduler plan,
 * processors). Fail closed on a malformed fallback (the validator refuses it at boot; this is defence in depth).
 */
export function resolveBusinessScanPlanning(env: { get(key: string): unknown }): BusinessScanPlanningSettings {
  const raw = env.get('WORKER_BUSINESS_SCAN_FALLBACK_SECONDS');
  const fallbackSeconds = raw === undefined || raw === null || raw === '' ? BUSINESS_SCAN_FALLBACK_DEFAULT_SECONDS : Number(raw);
  if (!Number.isInteger(fallbackSeconds) || fallbackSeconds < BUSINESS_SCAN_FALLBACK_MIN_SECONDS || fallbackSeconds > BUSINESS_SCAN_FALLBACK_MAX_SECONDS) {
    throw new Error(
      `WORKER_BUSINESS_SCAN_FALLBACK_SECONDS must be an integer ${BUSINESS_SCAN_FALLBACK_MIN_SECONDS}–${BUSINESS_SCAN_FALLBACK_MAX_SECONDS}`,
    );
  }
  const switchValue = env.get('WORKER_BUSINESS_SCAN_PLANNING');
  if (switchValue !== undefined && switchValue !== null && switchValue !== '' && switchValue !== 'on' && switchValue !== 'off') {
    throw new Error('WORKER_BUSINESS_SCAN_PLANNING must be exactly on or off');
  }
  const enabled = env.get('WORKER_SCHEDULER') === 'bullmq' && env.get('WORKER_SHIFT_SCAN_MODE') !== 'combined' && switchValue !== 'off';
  return { enabled, fallbackSeconds };
}

/** The next multiple of `everyMs` strictly after `nowMs` (epoch alignment of a scheduler's first run). */
export function alignUp(nowMs: number, everyMs: number): number {
  if (!Number.isInteger(everyMs) || everyMs <= 0) throw new Error('alignUp: interval must be a positive integer');
  return (Math.floor(nowMs / everyMs) + 1) * everyMs;
}

/** BullMQ job id of a planned (`plan`) or write-triggered (`wake`) run. No `:` (BullMQ reserves it for repeat jobs). */
export function plannedJobId(kind: 'plan' | 'wake' | 'boot', jobName: PlannedScanJobName, bucket: number): string {
  return `crewflow-${kind}.${jobName}.${bucket}`;
}

/**
 * Nest injection token of the planner (BusinessScanWakeModule binds it to BusinessScanWakeService). The Worker's processors
 * inject this token, never the service class, so they depend only on this contract (the worker import surface).
 */
export const BUSINESS_SCAN_PLANNER = 'CREWFLOW_BUSINESS_SCAN_PLANNER';

/** What a processor needs from the planner: whether runs of a scan are planned here, and "plan my next run from this outcome". */
export interface BusinessScanPlanner {
  /**
   * True when runs of `jobName` are planned by this process: its own switches (resolveBusinessScanPlanning), or — Worker —
   * the fallback cadence registered in Redis (adoptRegisteredCadence: the registered scheduler is the truth).
   */
  plans(jobName: PlannedScanJobName): boolean;
  planAfterRun(jobName: PlannedScanJobName, input: RunPlanInput, nowMs?: number): Promise<number | null>;
}

/**
 * The Worker's scheduler side of the planner. After every scheduler listing (boot, and each verify/reconcile pass) the
 * Worker hands it the REGISTERED `every` (ms) of each enabled planned scan's scheduler; a registered cadence slower than
 * the scan's own WORKER_<JOB>_INTERVAL_SECONDS means somebody (the API that registered it) planned the scan, so this
 * process plans it too, whatever its own switch says. Throws when it must plan and cannot (the caller fails the boot).
 */
export interface BusinessScanCadenceAdopter extends BusinessScanPlanner {
  adoptRegisteredCadence(registeredEveryMs: ReadonlyMap<PlannedScanJobName, number>): RegisteredCadenceReport;
}

export interface RegisteredCadenceReport {
  /** Planned scans this process now plans. */
  planned: PlannedScanJobName[];
  /** Human-readable disagreements between this process's switches and the registered schedulers (logged as an ERROR). */
  disagreements: string[];
}

export interface RegisteredCadenceDecision {
  plans: boolean;
  /** The fallback the planner assumes for this scan: the registered tick when it is slower than this process's own. */
  fallbackMs: number;
  disagreement: string | null;
}

/**
 * The registered-cadence rule (pure), per planned scan (review F1):
 *  - no registered scheduler known → this process's own switches (a missing scheduler is reported by verify);
 *  - registered `every` > the scan's pre-B2 interval → the scan only ticks at that `every`, so it IS planned here:
 *    fallback = the slower of the registered tick and this process's own fallback; a disagreement when this process's
 *    switch is off or its fallback differs;
 *  - registered `every` ≤ the pre-B2 interval → the tick alone keeps the pre-B2 cadence: this process's own switch
 *    decides (planning on here is then harmless extra runs, reported as a disagreement).
 */
export function registeredCadenceDecision(
  jobName: PlannedScanJobName,
  registeredEveryMs: number | undefined,
  retryMs: number,
  ownPlanning: boolean,
  ownFallbackMs: number,
): RegisteredCadenceDecision {
  if (registeredEveryMs === undefined) return { plans: ownPlanning, fallbackMs: ownFallbackMs, disagreement: null };
  if (registeredEveryMs > retryMs) {
    if (!ownPlanning) {
      return {
        plans: true,
        fallbackMs: registeredEveryMs,
        disagreement: `${jobName}: registered every ${registeredEveryMs} ms > its interval ${retryMs} ms but planning is off here (planning it anyway)`,
      };
    }
    return {
      plans: true,
      fallbackMs: Math.max(ownFallbackMs, registeredEveryMs),
      disagreement: registeredEveryMs === ownFallbackMs ? null : `${jobName}: registered every ${registeredEveryMs} ms != this process's fallback ${ownFallbackMs} ms`,
    };
  }
  return {
    plans: ownPlanning,
    fallbackMs: ownFallbackMs,
    disagreement: ownPlanning ? `${jobName}: registered every ${registeredEveryMs} ms is its pre-B2 interval but planning is on here` : null,
  };
}

/**
 * The longest pre-B2 interval `jobName` may be configured to (its WORKER_<JOB>_INTERVAL_SECONDS upper bound), in ms. A
 * registered scheduler slower than this can only be a planning fallback tick: somebody must plan that scan (review F1).
 */
export function maxPreB2IntervalMs(jobName: PlannedScanJobName): number {
  const job = plannedScanJob(jobName);
  if (!job) throw new Error(`${jobName} is not a planned scan`);
  return WORKER_SCAN_INTERVAL_SETTINGS[job.retryKey].maxSeconds * 1000;
}

let processCadenceAdopter: BusinessScanCadenceAdopter | null = null;

/** The planner of this process (BusinessScanWakeService registers itself), read by the Worker's BullMQ scheduler. */
export function registerBusinessScanCadenceAdopter(adopter: BusinessScanCadenceAdopter): void {
  processCadenceAdopter = adopter;
}

export function unregisterBusinessScanCadenceAdopter(adopter: BusinessScanCadenceAdopter): void {
  if (processCadenceAdopter === adopter) processCadenceAdopter = null;
}

export function currentBusinessScanCadenceAdopter(): BusinessScanCadenceAdopter | null {
  return processCadenceAdopter;
}

/** Outcome of one run, as the processor reports it to the planner. */
export interface RunPlanInput {
  /** ms from now until the earliest due time the next-due query found (≤ 0: rows already overdue); null: nothing due; undefined: unknown (query failed). */
  dueInMs: number | null | undefined;
  /** The run handled at least one row (a LIMIT may have cut the batch). */
  didWork: boolean;
  /** The run threw. */
  failed: boolean;
}

/**
 * The planning rule (pure). Returns the epoch ms of the next planned run, or null when the fallback tick covers it.
 *   - failed, did work, unknown or already overdue → one retry interval from now (the pre-B2 cadence);
 *   - a due time within one fallback interval → that time + PLAN_MARGIN_MS;
 *   - nothing due, or due after the next fallback tick → null (the fallback tick re-plans).
 * The retry wins when it is earlier than the due time.
 */
export function nextPlannedRunAt(nowMs: number, input: RunPlanInput, retryMs: number, fallbackMs: number): number | null {
  const retryAt = nowMs + retryMs;
  if (input.failed || input.didWork || input.dueInMs === undefined || (input.dueInMs !== null && input.dueInMs <= 0)) {
    if (input.dueInMs !== null && input.dueInMs !== undefined && input.dueInMs > 0) return Math.min(retryAt, nowMs + input.dueInMs + PLAN_MARGIN_MS);
    return retryAt;
  }
  if (input.dueInMs === null || input.dueInMs > fallbackMs) return null;
  return nowMs + input.dueInMs + PLAN_MARGIN_MS;
}

/** End of the `windowMs` bucket containing `nowMs`, plus the margin (a write committed inside the bucket precedes the run). */
export function wakeRunAt(nowMs: number, windowMs: number): number {
  return alignUp(nowMs, windowMs) + PLAN_MARGIN_MS;
}

/**
 * Committed writes that can make a planned scan's discovery non-empty earlier than its last plan assumed, by audit action
 * (every such write records one in the same transaction). Generous on purpose: an extra wake costs one workspace walk and
 * is bounded by the scan's pre-B2 interval; a missing one costs up to one fallback interval. Worker-originated actions
 * appear only where they feed ANOTHER scan (an expiry feeds replacement staff, a provisional no-show feeds the final
 * timesheet); a scan's own outcomes never wake itself.
 */
const SHIFT_STAFFING = ['shift-monitor', 'late-clock-in', 'shift-report-scheduler', 'final-timesheet', 'replacement-staff'] as const;
const CLOCK_IN = ['attendance-monitor', 'late-clock-in', 'final-timesheet', 'shift-report-scheduler'] as const;
const CLOCK_OUT = ['shift-monitor', 'attendance-monitor', 'final-timesheet', 'shift-report-scheduler'] as const;

export const BUSINESS_SCAN_WAKES: Readonly<Record<string, readonly PlannedScanJobName[]>> = Object.freeze({
  // Offers
  'offer.sent': ['offer-expiry', 'shift-report-scheduler'],
  'offer.accepted': ['manager-confirmation-timeout', 'shift-report-scheduler'],
  'offer.confirmed': [...SHIFT_STAFFING],
  'offer.declined': ['replacement-staff', 'shift-report-scheduler'],
  'offer.expired': ['replacement-staff', 'shift-report-scheduler'],
  'offer.withdrawn': [...SHIFT_STAFFING],
  'offer.rejected': [...SHIFT_STAFFING],
  'offer.expired_by_worker': ['replacement-staff', 'shift-report-scheduler'],
  'offer.withdrawn_by_worker': ['replacement-staff', 'shift-report-scheduler', 'final-timesheet'],
  'offer.rejected_by_worker': ['replacement-staff', 'shift-report-scheduler', 'final-timesheet'],
  // A replacement approval sends the chosen staff member a fresh offer (a new expiry, a roster change).
  'replacement_request.approved': ['offer-expiry', 'shift-report-scheduler'],
  // Shifts
  'shift.created': ['shift-report-scheduler'],
  'shift.published': ['shift-report-scheduler', 'replacement-staff'],
  'shift.restored': ['shift-report-scheduler', 'replacement-staff'],
  'shift.draft_updated': ['shift-report-scheduler'],
  'shift.headcount_increased': ['shift-report-scheduler', 'replacement-staff'],
  'shift.qr_rotated': ['shift-report-scheduler'],
  'shift.request_approved': [...SHIFT_STAFFING],
  'shift.request_staff_added': [...SHIFT_STAFFING],
  'shift.request_staff_removed': [...SHIFT_STAFFING],
  'shift.cancelled': ['shift-cancellation-followup', 'shift-report-scheduler'],
  'shift_assignment.no_show': ['final-timesheet'],
  'shift_assignment.cancelled_by_worker': ['replacement-staff', 'shift-report-scheduler', 'final-timesheet'],
  // Attendance
  'attendance.clocked_in': [...CLOCK_IN],
  'attendance.checked_in': [...CLOCK_IN],
  'attendance.clocked_in_on_behalf': [...CLOCK_IN],
  'attendance.clocked_out': [...CLOCK_OUT],
  'attendance.clocked_out_on_behalf': [...CLOCK_OUT],
  'attendance.auto_clocked_out_geofence': [...CLOCK_OUT],
  'attendance.manager_recorded': [...CLOCK_OUT, 'late-clock-in'],
  'attendance.corrected': [...CLOCK_OUT],
  'attendance.reviewed': ['final-timesheet'],
  'attendance.no_show_confirmed': ['final-timesheet'],
  'attendance.no_show_reopened': ['final-timesheet', 'shift-monitor'],
  'attendance.report_finalised': ['final-timesheet'],
});

export function scansWokenBy(action: string): readonly PlannedScanJobName[] {
  return Object.prototype.hasOwnProperty.call(BUSINESS_SCAN_WAKES, action) ? BUSINESS_SCAN_WAKES[action]! : [];
}
