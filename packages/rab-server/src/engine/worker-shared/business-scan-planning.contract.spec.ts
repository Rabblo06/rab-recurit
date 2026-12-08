import { AuditAction } from '../core-modules/audit/audit.service';
import { SCAN_QUEUES } from './queue-registry';
import {
  ALIGNED_SCAN_JOB_NAMES,
  alignUp,
  BUSINESS_SCAN_WAKES,
  nextPlannedRunAt,
  PLAN_MARGIN_MS,
  PLANNED_SCAN_JOB_NAMES,
  PLANNED_SCAN_JOBS,
  plannedJobId,
  resolveBusinessScanPlanning,
  scansWokenBy,
  wakeRunAt,
} from './business-scan-planning.contract';

/**
 * Idle-quiet B2: the pure planning contract (no Nest, no Redis, no database). Only WHEN a business scan runs is decided
 * here; what it checks stays in its unchanged cycle.
 */
const env = (values: Record<string, unknown>) => ({ get: (k: string) => values[k] });
const NOW = 1_800_000_000_000;
const RETRY = 300_000; // a pre-B2 interval (WORKER_OFFER_EXPIRY_INTERVAL_SECONDS=300)
const FALLBACK = 1_800_000;

describe('business scan planning contract (idle-quiet B2)', () => {
  it('plans exactly the nine business timers, each on its existing queue with its existing interval as the retry cadence', () => {
    expect(PLANNED_SCAN_JOBS.map((j) => [j.queue, j.jobName, j.retryKey])).toEqual([
      [SCAN_QUEUES.offers, 'offer-expiry', 'WORKER_OFFER_EXPIRY_INTERVAL_SECONDS'],
      [SCAN_QUEUES.offers, 'manager-confirmation-timeout', 'WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS'],
      [SCAN_QUEUES.offers, 'replacement-staff', 'WORKER_REPLACEMENT_STAFF_INTERVAL_SECONDS'],
      [SCAN_QUEUES.shifts, 'shift-monitor', 'WORKER_SHIFT_MONITOR_INTERVAL_SECONDS'],
      [SCAN_QUEUES.shifts, 'attendance-monitor', 'WORKER_ATTENDANCE_MONITOR_INTERVAL_SECONDS'],
      [SCAN_QUEUES.shifts, 'late-clock-in', 'WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS'],
      [SCAN_QUEUES.shifts, 'shift-cancellation-followup', 'WORKER_SHIFT_CANCELLATION_FOLLOWUP_INTERVAL_SECONDS'],
      [SCAN_QUEUES.reports, 'shift-report-scheduler', 'WORKER_SHIFT_REPORT_SCHEDULER_INTERVAL_SECONDS'],
      [SCAN_QUEUES.reports, 'final-timesheet', 'WORKER_FINAL_TIMESHEET_INTERVAL_SECONDS'],
    ]);
    expect(ALIGNED_SCAN_JOB_NAMES).toEqual([...PLANNED_SCAN_JOB_NAMES, 'payroll-period-attention', 'staff-document-expiry']);
  });

  it('enabled only with bullmq + separate shift scans + planning not off; fallback default 1800 s, bounds 900–3600, fail closed', () => {
    expect(resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq' }))).toEqual({ enabled: true, fallbackSeconds: 1800 });
    expect(resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: 'on', WORKER_SHIFT_SCAN_MODE: 'separate' })).enabled).toBe(true);
    expect(resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: 'off' })).enabled).toBe(false);
    expect(resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq', WORKER_SHIFT_SCAN_MODE: 'combined' })).enabled).toBe(false);
    expect(resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'interval' })).enabled).toBe(false);
    expect(resolveBusinessScanPlanning(env({})).enabled).toBe(false);
    expect(resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_FALLBACK_SECONDS: 900 })).fallbackSeconds).toBe(900);
    expect(resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_FALLBACK_SECONDS: '3600' })).fallbackSeconds).toBe(3600);
    for (const bad of [899, 3601, 0, -1, 1800.5, 'x']) {
      expect(() => resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_FALLBACK_SECONDS: bad }))).toThrow(/WORKER_BUSINESS_SCAN_FALLBACK_SECONDS/);
    }
    for (const bad of ['yes', 'true', 'OFF', 'never']) {
      expect(() => resolveBusinessScanPlanning(env({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: bad }))).toThrow(/exactly on or off/);
    }
  });

  it('nextPlannedRunAt: a due time inside the fallback window is planned at due + margin', () => {
    const due = 47_000;
    expect(nextPlannedRunAt(NOW, { dueInMs: due, didWork: false, failed: false }, RETRY, FALLBACK)).toBe(NOW + due + PLAN_MARGIN_MS);
    expect(nextPlannedRunAt(NOW, { dueInMs: FALLBACK, didWork: false, failed: false }, RETRY, FALLBACK)).toBe(NOW + FALLBACK + PLAN_MARGIN_MS);
  });

  it('nextPlannedRunAt: nothing due, or due after the next fallback tick → nothing planned (the fallback re-plans)', () => {
    expect(nextPlannedRunAt(NOW, { dueInMs: null, didWork: false, failed: false }, RETRY, FALLBACK)).toBeNull();
    expect(nextPlannedRunAt(NOW, { dueInMs: FALLBACK + 1, didWork: false, failed: false }, RETRY, FALLBACK)).toBeNull();
  });

  it('nextPlannedRunAt: failed, unknown, did work, or overdue → the pre-B2 cadence (never "never")', () => {
    expect(nextPlannedRunAt(NOW, { dueInMs: undefined, didWork: false, failed: true }, RETRY, FALLBACK)).toBe(NOW + RETRY);
    expect(nextPlannedRunAt(NOW, { dueInMs: undefined, didWork: false, failed: false }, RETRY, FALLBACK)).toBe(NOW + RETRY);
    expect(nextPlannedRunAt(NOW, { dueInMs: null, didWork: true, failed: false }, RETRY, FALLBACK)).toBe(NOW + RETRY);
    expect(nextPlannedRunAt(NOW, { dueInMs: -5_000, didWork: false, failed: false }, RETRY, FALLBACK)).toBe(NOW + RETRY);
    expect(nextPlannedRunAt(NOW, { dueInMs: 0, didWork: false, failed: false }, RETRY, FALLBACK)).toBe(NOW + RETRY);
    // A retry never postpones a nearer due time; a due time never postpones the retry.
    expect(nextPlannedRunAt(NOW, { dueInMs: 10_000, didWork: true, failed: false }, RETRY, FALLBACK)).toBe(NOW + 10_000 + PLAN_MARGIN_MS);
    expect(nextPlannedRunAt(NOW, { dueInMs: 10 * RETRY, didWork: true, failed: false }, RETRY, FALLBACK)).toBe(NOW + RETRY);
  });

  it('alignUp / wakeRunAt: the next interval boundary strictly after now; a wake runs at the end of the pre-B2 bucket + margin', () => {
    expect(alignUp(1_000, 300)).toBe(1_200);
    expect(alignUp(1_200, 300)).toBe(1_500);
    expect(alignUp(NOW, FALLBACK) % FALLBACK).toBe(0);
    expect(alignUp(NOW, FALLBACK) - NOW).toBeLessThanOrEqual(FALLBACK);
    expect(() => alignUp(NOW, 0)).toThrow();
    const runAt = wakeRunAt(NOW + 1, RETRY);
    expect(runAt).toBe(alignUp(NOW + 1, RETRY) + PLAN_MARGIN_MS);
    // Worst case: never later than one pre-B2 interval (+ margin) after the write.
    expect(runAt - (NOW + 1)).toBeLessThanOrEqual(RETRY + PLAN_MARGIN_MS);
  });

  it('job ids are deterministic per bucket and never contain ":" (BullMQ reserves it)', () => {
    expect(plannedJobId('plan', 'offer-expiry', 42)).toBe('crewflow-plan.offer-expiry.42');
    expect(plannedJobId('wake', 'late-clock-in', 7)).toBe('crewflow-wake.late-clock-in.7');
    expect(plannedJobId('boot', 'final-timesheet', 9)).toBe('crewflow-boot.final-timesheet.9');
    for (const job of PLANNED_SCAN_JOB_NAMES) expect(plannedJobId('plan', job, 1)).not.toContain(':');
  });

  it('every wake key is a real audit action and every woken scan is a planned scan; unknown actions wake nothing', () => {
    const actions = new Set<string>(Object.values(AuditAction));
    for (const [action, jobs] of Object.entries(BUSINESS_SCAN_WAKES)) {
      expect(actions.has(action)).toBe(true);
      expect(jobs.length).toBeGreaterThan(0);
      for (const job of jobs) expect(PLANNED_SCAN_JOB_NAMES).toContain(job);
    }
    expect(scansWokenBy('auth.login')).toEqual([]);
    expect(scansWokenBy('toString')).toEqual([]);
    expect(scansWokenBy('offer.sent')).toContain('offer-expiry');
    expect(scansWokenBy('offer.accepted')).toContain('manager-confirmation-timeout');
    expect(scansWokenBy('offer.declined')).toContain('replacement-staff');
    expect(scansWokenBy('shift.cancelled')).toContain('shift-cancellation-followup');
    expect(scansWokenBy('attendance.clocked_in')).toContain('attendance-monitor');
    expect(scansWokenBy('attendance.report_finalised')).toContain('final-timesheet');
  });
});
