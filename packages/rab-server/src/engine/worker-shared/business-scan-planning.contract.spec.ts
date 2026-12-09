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
  registeredCadenceDecision,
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

describe('review F1: registeredCadenceDecision (the registered scheduler is the truth)', () => {
  it('no registered scheduler: this process\'s own switches', () => {
    expect(registeredCadenceDecision('offer-expiry', undefined, 300_000, false, 1_800_000)).toEqual({ plans: false, fallbackMs: 1_800_000, disagreement: null });
    expect(registeredCadenceDecision('offer-expiry', undefined, 300_000, true, 1_800_000)).toEqual({ plans: true, fallbackMs: 1_800_000, disagreement: null });
  });
  it('registered tick slower than the pre-B2 interval: planned, against the slower tick', () => {
    expect(registeredCadenceDecision('offer-expiry', 1_800_000, 300_000, false, 1_800_000)).toMatchObject({ plans: true, fallbackMs: 1_800_000, disagreement: expect.stringMatching(/planning is off here/) });
    expect(registeredCadenceDecision('offer-expiry', 1_800_000, 300_000, true, 1_800_000)).toEqual({ plans: true, fallbackMs: 1_800_000, disagreement: null });
    expect(registeredCadenceDecision('offer-expiry', 3_600_000, 300_000, true, 1_800_000)).toMatchObject({ plans: true, fallbackMs: 3_600_000, disagreement: expect.any(String) });
    expect(registeredCadenceDecision('offer-expiry', 900_000, 300_000, true, 1_800_000)).toMatchObject({ plans: true, fallbackMs: 1_800_000, disagreement: expect.any(String) });
  });
  it('registered tick at (or faster than) the pre-B2 interval: own switch decides', () => {
    expect(registeredCadenceDecision('offer-expiry', 300_000, 300_000, false, 1_800_000)).toEqual({ plans: false, fallbackMs: 1_800_000, disagreement: null });
    expect(registeredCadenceDecision('offer-expiry', 300_000, 300_000, true, 1_800_000)).toMatchObject({ plans: true, disagreement: expect.stringMatching(/planning is on here/) });
  });
});

describe('review F3: every wake-triggering service path records a MAPPED audit action', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  const srcRoot = path.resolve(__dirname, '../..');
  const read = (file: string) => fs.readFileSync(path.join(srcRoot, file), 'utf8');
  const valueOf = AuditAction as unknown as Record<string, string>;
  /** The services whose committed writes can bring a planned scan's due time nearer (the API's wake sources). */
  const WAKE_SOURCES = [
    'modules/offer/services/offer.service.ts',
    'modules/offer/services/apply-offer-confirmation.ts',
    'modules/offer/services/replacement-request.service.ts',
    'modules/offer/services/withdraw-unconfirmed-offer.ts',
    'modules/scheduling/services/scheduling.service.ts',
    'modules/attendance/services/attendance.service.ts',
    'modules/attendance/services/shift-report.service.ts',
  ];
  /**
   * Actions those services record that deliberately wake nothing: none of them can make a planned scan's discovery
   * non-empty EARLIER (they only remove work, or change nothing a scan reads). A new action recorded there must be added to
   * BUSINESS_SCAN_WAKES or here, with its reason — never silently left out (it would wait up to the fallback tick).
   */
  const NOT_WAKING: Record<string, string> = {
    OFFER_AVAILABILITY_CONFLICT_ACKNOWLEDGED: 'acknowledgement only; the offer is unchanged',
    REPLACEMENT_REQUEST_CANCELLED_AT_APPROVAL: 'no offer is sent',
    REPLACEMENT_REQUEST_REJECTED: 'no offer is sent',
    JOB_ROLE_CREATED: 'no scan reads job roles',
    JOB_ROLE_ARCHIVED: 'no scan reads job roles',
    JOB_ROLE_RESTORED: 'no scan reads job roles',
    SHIFT_ARCHIVED: 'removes work only',
    SHIFT_REQUEST_SUBMITTED: 'a request changes nothing a scan reads until it is approved (shift.request_approved wakes)',
    SHIFT_REQUEST_AVAILABILITY_CONFLICT_ACKNOWLEDGED: 'acknowledgement only',
    SHIFT_REQUEST_DECLINED: 'removes work only',
  };

  it.each(WAKE_SOURCES)('%s: every audit action it records is mapped to the scans it feeds, or listed as not waking', (file) => {
    const recorded = [...new Set([...read(file).matchAll(/AuditAction\.([A-Z0-9_]+)/g)].map((m) => m[1]!))];
    expect(recorded.length).toBeGreaterThan(0);
    const unaccounted = recorded.filter((name) => scansWokenBy(valueOf[name]!).length === 0 && !(name in NOT_WAKING));
    expect(unaccounted).toEqual([]);
  });

  it('every mapped wake action is recorded by at least one production source (no dead mapping), and is a real audit action', () => {
    const sources = [
      ...WAKE_SOURCES,
      '../../rab-worker/src/queues/rab-offers/offer-expiry.job.ts',
      '../../rab-worker/src/queues/rab-shifts/shift-cancellation-followup.job.ts',
      '../../rab-worker/src/queues/rab-shifts/shift-monitor.job.ts',
    ].map(read).join('\n');
    const nameOf = new Map(Object.entries(valueOf).map(([name, value]) => [value, name]));
    for (const action of Object.keys(BUSINESS_SCAN_WAKES)) {
      const name = nameOf.get(action);
      expect({ action, name: name ?? null }).toEqual({ action, name: expect.any(String) });
      expect({ action, recorded: new RegExp(`AuditAction[.]${name}(?![A-Z0-9_])`).test(sources) }).toEqual({ action, recorded: true });
    }
  });

  it('NOT_WAKING names real audit actions that are really unmapped', () => {
    for (const name of Object.keys(NOT_WAKING)) {
      expect(valueOf[name]).toEqual(expect.any(String));
      expect(scansWokenBy(valueOf[name]!)).toEqual([]);
    }
  });
});
