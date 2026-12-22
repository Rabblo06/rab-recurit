/**
 * Idle-quiet B2: business timers as BullMQ fallback schedulers + next-due delayed jobs. This file proves, without Redis or
 * Postgres:
 *  - each planned scan registers as a repeat job at the new fallback default (1800 s), aligned; off / interval / combined
 *    keep every pre-B2 interval;
 *  - next-due planning fires the scan at the due time; a re-plan on write moves it earlier;
 *  - with no near work, ZERO queries run between fallback ticks (fake timers + a query spy);
 *  - runPlannedScan never changes what the cycle does or returns, and fails closed (a retry, never "never").
 */
const queries: string[] = [];
let dueRows: Array<{ due_in_ms: number | null }> = [{ due_in_ms: null }];

jest.mock('@rab/server/engine/core-modules/tenant/business-tables', () => ({
  businessTables: () => new Proxy({}, { get: (_t, key) => (typeof key === 'string' ? `"workspace_test"."${key}"` : undefined) }),
}));
jest.mock('../database/workspace-discovery', () => ({
  // One routable workspace; the scan callback gets a manager whose every query is spied.
  discoverInWorkspaces: async (_runtime: unknown, _tenant: unknown, scan: (m: unknown) => Promise<unknown[]>) =>
    scan({
      query: async (sql: string) => {
        queries.push(sql);
        return dueRows;
      },
    }),
}));

import { validate } from '@rab/server/engine/core-modules/environment/env.validation';
import { isMaintenanceWindowScan } from './maintenance-window';
import { isOutboxDispatchScan } from './outbox-sweep';
import {
  nextPlannedRunAt,
  PLAN_MARGIN_MS,
  PLANNED_SCAN_JOB_NAMES,
  PlannedScanJobName,
  RunPlanInput,
  wakeRunAt,
} from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { runPlannedScan, ScanPlanner } from './business-scan-planning';
import { NEXT_DUE_QUERIES } from './next-due-queries';
import { resolveIntervalMs, SCAN_JOBS, schedulerIdOf } from './scan-jobs';
import { createRegisteredCadenceCheck, createScanJobProcessor, registeredPlannedCadence } from './bullmq-scheduler';
import { buildSchedulerPlan } from './scheduler-plan';

const base = { REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32), PG_DATABASE_URL: 'postgres://crewflow_owner:pg-secret@localhost:5432/rab' };
const envOf = (over: Record<string, string> = {}) => {
  const validated = validate({ ...base, ...over }) as unknown as Record<string, unknown>;
  return { get: (key: string) => validated[key] };
};
const deps = () => ({
  runtimeDataSource: {} as never,
  tenantContext: {} as never,
  environmentService: { get: (k: string) => ({ LATE_CLOCK_IN_GRACE_MINUTES: 10, CLOCK_IN_EARLY_MINUTES: 15, QR_POST_SHIFT_GRACE_MINUTES: 30, REPORT_AVAILABLE_BEFORE_MINUTES: 60 })[k] } as never,
  logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() } as never,
});

const RETRY_MS = 300_000;
const FALLBACK_MS = 1_800_000;

/**
 * A miniature of what BullMQ does with the planner's output, on jest's fake clock: the fallback scheduler (every
 * FALLBACK_MS, aligned on the epoch), plus the delayed one-shot jobs the planner and the write wake add (deduplicated by
 * id). Every run goes through runPlannedScan exactly as the processors do.
 */
function harness(jobName: PlannedScanJobName, cycleResult: () => { didWork: boolean } = () => ({ didWork: false })) {
  const runs: number[] = [];
  const pending = new Map<string, NodeJS.Timeout>();
  const planner: ScanPlanner = {
    plans: () => true,
    planAfterRun: async (_job: PlannedScanJobName, input: RunPlanInput, nowMs: number = Date.now()) => {
      const runAt = nextPlannedRunAt(nowMs, input, RETRY_MS, FALLBACK_MS);
      if (runAt === null) return null;
      schedule(`plan.${runAt}`, runAt - nowMs);
      return runAt;
    },
  } as unknown as ScanPlanner;
  const cycle = jest.fn(async () => {
    queries.push('-- the scan cycle itself');
    return cycleResult();
  });
  const run = async () => {
    runs.push(Date.now());
    await runPlannedScan(planner, deps(), jobName, cycle, (r) => r.didWork);
  };
  function schedule(id: string, delay: number) {
    if (pending.has(id)) return;
    pending.set(id, setTimeout(() => {
      pending.delete(id);
      void run();
    }, Math.max(0, delay)));
  }
  const fallback = () => {
    const next = (Math.floor(Date.now() / FALLBACK_MS) + 1) * FALLBACK_MS;
    setTimeout(() => {
      void run();
      fallback();
    }, next - Date.now());
  };
  /** The API's wake after a committed write (BusinessScanWakeService.wakeNow): end of the pre-B2 bucket + margin. */
  const wake = () => {
    const runAt = wakeRunAt(Date.now(), RETRY_MS);
    schedule(`wake.${runAt}`, runAt - Date.now());
    return runAt;
  };
  return { runs, cycle, run, fallback, wake };
}

/** Lets the async run started by a fired timer (cycle → next-due query → plan) settle. */
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe('idle-quiet B2: fallback schedulers (scheduler plan)', () => {
  const planned = SCAN_JOBS.filter((d) => (PLANNED_SCAN_JOB_NAMES as readonly string[]).includes(d.jobName));

  it('bullmq + separate (production shape): each planned scan is a repeat job at the 1800 s fallback default, aligned', () => {
    const env = envOf({ WORKER_SCHEDULER: 'bullmq' });
    const plan = buildSchedulerPlan(env);
    expect(plan.planning).toEqual({ enabled: true, fallbackSeconds: 1800 });
    expect(planned.map((d) => d.jobName).sort()).toEqual([...PLANNED_SCAN_JOB_NAMES].sort());
    for (const def of planned) {
      expect(plan.intervalOf(def)).toBe(1_800_000);
      expect(plan.alignOf(def)).toBe(true);
    }
    // The two remaining business timers keep their cadence; only their phase is aligned.
    for (const name of ['payroll-period-attention', 'staff-document-expiry']) {
      const def = SCAN_JOBS.find((d) => d.jobName === name)!;
      expect(plan.intervalOf(def)).toBe(resolveIntervalMs(def, env as never));
      expect(plan.alignOf(def)).toBe(true);
    }
    // Perf step 7 (maintenance-window.ts): the housekeeping scans and the outbox safety sweeps are aligned too (they share
    // the window's slots); every other scan (the AI stale-turn sweep, the combined shift scan) is never aligned.
    for (const def of SCAN_JOBS.filter((d) => !planned.includes(d) && !['payroll-period-attention', 'staff-document-expiry'].includes(d.jobName))) {
      expect([def.jobName, plan.alignOf(def)]).toEqual([def.jobName, isMaintenanceWindowScan(def) || isOutboxDispatchScan(def)]);
    }
  });

  it('WORKER_BUSINESS_SCAN_FALLBACK_SECONDS sets the fallback (900–3600); a value outside refuses to boot', () => {
    const plan = buildSchedulerPlan(envOf({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_FALLBACK_SECONDS: '900' }));
    for (const def of planned) expect(plan.intervalOf(def)).toBe(900_000);
    expect(() => envOf({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_FALLBACK_SECONDS: '600' })).toThrow();
    expect(() => envOf({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: 'maybe' })).toThrow();
  });

  it('planning off / interval mode / combined shift scans: every pre-B2 interval, nothing aligned', () => {
    for (const over of <Array<Record<string, string>>>[
      { WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: 'off' },
      { WORKER_SCHEDULER: 'interval' },
      { WORKER_SCHEDULER: 'bullmq', WORKER_SHIFT_SCAN_MODE: 'combined' },
    ]) {
      const env = envOf(over);
      const plan = buildSchedulerPlan(env);
      expect(plan.planning.enabled).toBe(false);
      for (const def of SCAN_JOBS) {
        expect(plan.alignOf(def)).toBe(false);
        if ((PLANNED_SCAN_JOB_NAMES as readonly string[]).includes(def.jobName)) expect(plan.intervalOf(def)).toBe(resolveIntervalMs(def, env as never));
      }
    }
  });
});

describe('idle-quiet B2: next-due planning on a fake clock', () => {
  beforeEach(() => {
    queries.length = 0;
    dueRows = [{ due_in_ms: null }];
    jest.useFakeTimers({ now: 1_800_000_000_000 + 1_000 });
  });
  afterEach(() => jest.useRealTimers());

  it('no near work: ZERO queries between fallback ticks; each tick runs the cycle and one next-due query', async () => {
    const h = harness('offer-expiry');
    h.fallback();
    const firstTick = (Math.floor(Date.now() / FALLBACK_MS) + 1) * FALLBACK_MS - Date.now();
    await jest.advanceTimersByTimeAsync(firstTick);
    await settle();
    expect(h.runs).toHaveLength(1);
    expect(queries).toHaveLength(2); // the cycle + its next-due query
    const after = queries.length;
    await jest.advanceTimersByTimeAsync(FALLBACK_MS - 1);
    await settle();
    expect(queries).toHaveLength(after); // nothing at all between the ticks
    await jest.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.runs).toHaveLength(2);
    expect(queries).toHaveLength(after + 2);
  });

  it('next-due planning fires the scan at the due time (+ margin), not before', async () => {
    const h = harness('late-clock-in');
    dueRows = [{ due_in_ms: 47_000 }, { due_in_ms: null }, { due_in_ms: 600_000 }];
    await h.run(); // e.g. the boot run after registration
    dueRows = [{ due_in_ms: null }];
    expect(h.runs).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(47_000 + PLAN_MARGIN_MS - 1);
    await settle();
    expect(h.runs).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.runs).toHaveLength(2);
    expect(h.runs[1]! - h.runs[0]!).toBe(47_000 + PLAN_MARGIN_MS);
    // Nothing near after that run: no further plan; the next run is the fallback tick.
    const count = queries.length;
    await jest.advanceTimersByTimeAsync(FALLBACK_MS - 1);
    await settle();
    expect(queries).toHaveLength(count);
  });

  it('a re-plan on write moves the next run EARLIER than the plan it beats (never later than the pre-B2 tick)', async () => {
    const h = harness('offer-expiry');
    dueRows = [{ due_in_ms: 25 * 60_000 }];
    await h.run();
    const plannedAt = h.runs[0]! + 25 * 60_000 + PLAN_MARGIN_MS;
    await jest.advanceTimersByTimeAsync(10_000);
    const writeAt = Date.now();
    const wokenAt = h.wake(); // an offer sent with a shorter expiry
    expect(wokenAt).toBeLessThan(plannedAt);
    expect(wokenAt - writeAt).toBeLessThanOrEqual(RETRY_MS + PLAN_MARGIN_MS);
    await jest.advanceTimersByTimeAsync(wokenAt - Date.now());
    await settle();
    expect(h.runs).toHaveLength(2);
    expect(h.runs[1]).toBe(wokenAt);
  });

  it('a run that did work, failed or found overdue rows retries at the pre-B2 interval (a backlog drains as before)', async () => {
    let didWork = true;
    const h = harness('offer-expiry', () => ({ didWork }));
    await h.run(); // did work (a LIMIT may have cut the batch) → retry one pre-B2 interval later
    didWork = false;
    dueRows = [{ due_in_ms: -3_000 }]; // overdue (a failure left a row) → retry again
    await jest.advanceTimersByTimeAsync(RETRY_MS);
    await settle();
    expect(h.runs).toHaveLength(2);
    dueRows = [{ due_in_ms: null }]; // drained
    await jest.advanceTimersByTimeAsync(RETRY_MS);
    await settle();
    expect(h.runs).toHaveLength(3);
    expect(h.runs.map((t) => t - h.runs[0]!)).toEqual([0, RETRY_MS, 2 * RETRY_MS]);
    const count = queries.length;
    await jest.advanceTimersByTimeAsync(5 * RETRY_MS);
    await settle();
    expect(h.runs).toHaveLength(3); // quiet until the fallback tick
    expect(queries).toHaveLength(count);
  });
});

describe('runPlannedScan: only WHEN changes, never WHAT', () => {
  beforeEach(() => {
    queries.length = 0;
    dueRows = [{ due_in_ms: null }];
  });

  it('planning off (no planner or disabled): exactly the cycle — no next-due query, no plan', async () => {
    const result = { expired: 3 };
    const cycle = jest.fn(async () => result);
    expect(await runPlannedScan(undefined, deps(), 'offer-expiry', cycle, () => true)).toBe(result);
    const planner = { plans: () => false, planAfterRun: jest.fn() } as unknown as ScanPlanner;
    expect(await runPlannedScan(planner, deps(), 'offer-expiry', cycle, () => true)).toBe(result);
    expect(cycle).toHaveBeenCalledTimes(2);
    expect(queries).toHaveLength(0);
    expect((planner.planAfterRun as jest.Mock)).not.toHaveBeenCalled();
  });

  it('returns the cycle result unchanged and reports did-work and the next due time', async () => {
    const planAfterRun = jest.fn(async () => null);
    const planner = { plans: () => true, planAfterRun } as unknown as ScanPlanner;
    const result = { expired: 2 };
    dueRows = [{ due_in_ms: 9_000 }, { due_in_ms: 4_000 }];
    expect(await runPlannedScan(planner, deps(), 'offer-expiry', async () => result, (r) => r.expired > 0)).toBe(result);
    expect(planAfterRun).toHaveBeenCalledWith('offer-expiry', { dueInMs: 4_000, didWork: true, failed: false });
  });

  it('a failing cycle plans a retry and the error propagates unchanged (the scan is still recorded as failed)', async () => {
    const planAfterRun = jest.fn(async () => null);
    const planner = { plans: () => true, planAfterRun } as unknown as ScanPlanner;
    const boom = new Error('db down');
    await expect(runPlannedScan(planner, deps(), 'late-clock-in', async () => Promise.reject(boom), () => false)).rejects.toBe(boom);
    expect(planAfterRun).toHaveBeenCalledWith('late-clock-in', { dueInMs: undefined, didWork: false, failed: true });
    expect(queries).toHaveLength(0);
  });

  it('a failing next-due query is logged and planned as unknown (retry at the pre-B2 interval: fail closed, never "never")', async () => {
    const planAfterRun = jest.fn(async () => null);
    const planner = { plans: () => true, planAfterRun } as unknown as ScanPlanner;
    const d = deps();
    dueRows = null as never; // the spied query "fails" (iteration over null throws inside nextDueInMs)
    await runPlannedScan(planner, d, 'attendance-monitor', async () => ({ flagged: 0 }), () => false);
    expect((d.logger as unknown as { warn: jest.Mock }).warn).toHaveBeenCalledWith(expect.stringMatching(/next-due query failed/));
    expect(planAfterRun).toHaveBeenCalledWith('attendance-monitor', { dueInMs: undefined, didWork: false, failed: false });
  });

  it('review F3: a non-finite due time is a failure, not "nothing due" — logged and planned as a retry', async () => {
    const planAfterRun = jest.fn(async () => null);
    const planner = { plans: () => true, planAfterRun } as unknown as ScanPlanner;
    const d = deps();
    dueRows = [{ due_in_ms: 4_000 }, { due_in_ms: 'NaN' as never }];
    await runPlannedScan(planner, d, 'offer-expiry', async () => ({ expired: 0 }), () => false);
    expect((d.logger as unknown as { warn: jest.Mock }).warn).toHaveBeenCalledWith(expect.stringMatching(/next-due query failed/));
    expect(planAfterRun).toHaveBeenCalledWith('offer-expiry', { dueInMs: undefined, didWork: false, failed: false });
  });

  it('event-driven scans run no next-due query (null: woken by the writes that feed them)', async () => {
    const planAfterRun = jest.fn(async () => null);
    const planner = { plans: () => true, planAfterRun } as unknown as ScanPlanner;
    for (const job of ['replacement-staff', 'shift-cancellation-followup', 'final-timesheet'] as const) {
      expect(NEXT_DUE_QUERIES[job]).toBeNull();
      await runPlannedScan(planner, deps(), job, async () => ({ n: 0 }), () => false);
      expect(planAfterRun).toHaveBeenLastCalledWith(job, { dueInMs: null, didWork: false, failed: false });
    }
    expect(queries).toHaveLength(0);
  });
});

describe('next-due SQL pins (read only, the scan\'s own predicate, database clock)', () => {
  const settings = { lateClockInGraceMinutes: 10, clockInEarlyMinutes: 15, clockOutGraceMinutes: 30, reportAvailableBeforeMinutes: 60 };
  const captured = async (job: PlannedScanJobName) => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    await NEXT_DUE_QUERIES[job]!({ query: async (sql: string, params?: unknown[]) => (calls.push({ sql, params }), []) } as never, settings);
    return calls;
  };

  it('every query is ONE read-only SELECT of due_in_ms measured against clock_timestamp(), on the bound workspace tables', async () => {
    for (const job of PLANNED_SCAN_JOB_NAMES) {
      if (NEXT_DUE_QUERIES[job] === null) continue;
      const calls = await captured(job);
      expect(calls).toHaveLength(1);
      const sql = calls[0]!.sql;
      expect(sql.trim()).toMatch(/^SELECT EXTRACT\(EPOCH FROM \(min\(/);
      expect(sql).toContain('clock_timestamp()');
      expect(sql).toContain('AS due_in_ms');
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR UPDATE|set_config|SET LOCAL)\b/i);
      expect(sql).toContain('"workspace_test".');
    }
  });

  it('values are bound parameters, never interpolated (the settings and policy constants)', async () => {
    expect((await captured('offer-expiry'))[0]!.sql).toContain(`WHERE status = 'pending'`);
    expect((await captured('late-clock-in'))[0]!.params).toEqual([10, 24]); // grace, LATE_CLOCK_IN_WINDOW_HOURS (owner 2026-12-18)
    expect((await captured('attendance-monitor'))[0]!.params).toEqual([30]);
    expect((await captured('shift-report-scheduler'))[0]!.params).toEqual([60]);
    const monitor = (await captured('shift-monitor'))[0]!;
    expect(monitor.params![0]).toEqual(expect.arrayContaining([24 * 3600, 2 * 3600, 30 * 60, 15 * 60]));
    expect(monitor.params![1]).toEqual(expect.arrayContaining(['shift-reminder-24h', 'shift-reminder-2h', 'shift-reminder-30m', 'clock-in-window-open']));
    // SW-3: the ledger keys are columns of fenced derived tables (OFFSET 0), so the worker_event probe stays an index lookup.
    expect(monitor.sql).toContain(`w.slug || ':' || sa.id::text AS event_key`);
    expect(monitor.sql).toContain(`'no-show:' || sa.id::text AS event_key`);
    expect(monitor.sql).toContain('we.event_key = r.event_key');
    expect(monitor.sql).toContain('we.event_key = n.event_key');
    expect(monitor.sql.match(/OFFSET 0/g)).toHaveLength(2);
    const late = (await captured('late-clock-in'))[0]!.sql;
    expect(late).toContain(`'late-clock-in:' || sa.id::text AS event_key`);
    expect(late).toContain('we.event_key = d.event_key');
    expect(late).toContain('OFFSET 0');
  });
});

describe('review F1/F2: the Worker scheduler side of planning', () => {
  const def = (jobName: string) => SCAN_JOBS.find((d) => d.jobName === jobName)!;
  const fakeAdopter = (planned: readonly PlannedScanJobName[] = [], disagreements: string[] = []) => ({
    plans: jest.fn((jobName: PlannedScanJobName) => planned.includes(jobName)),
    planAfterRun: jest.fn(async () => 1),
    adoptRegisteredCadence: jest.fn(() => ({ planned: [...planned], disagreements })),
  });

  it('F1: the registered every of each ENABLED planned scheduler reaches the planner, by planned job name', () => {
    const everyMs = { [schedulerIdOf(def('offer-expiry'))]: 1_800_000, [schedulerIdOf(def('late-clock-in'))]: 300_000, [schedulerIdOf(def('payroll-period-attention'))]: 1_800_000 };
    const registered = registeredPlannedCadence(SCAN_JOBS, (d) => d.jobName !== 'late-clock-in', everyMs);
    expect([...registered]).toEqual([['offer-expiry', 1_800_000]]); // not planned → ignored; disabled here → ignored
  });

  it('F1: registered every=1800000 with the Worker switch off → the real planner is enabled at boot (or the boot fails)', () => {
    const logger = { error: jest.fn(), log: jest.fn() };
    const adopter = fakeAdopter(['offer-expiry'], ['offer-expiry: registered every 1800000 ms > its interval 300000 ms but planning is off here (planning it anyway)']);
    const check = createRegisteredCadenceCheck(SCAN_JOBS, () => true, () => adopter as never, logger);
    check({ [schedulerIdOf(def('offer-expiry'))]: 1_800_000 }, true);
    expect(adopter.adoptRegisteredCadence).toHaveBeenCalledWith(new Map([['offer-expiry', 1_800_000]]));
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]![0]).toMatch(/DISAGREES with the registered schedulers.*planning is off here/);
    check({ [schedulerIdOf(def('offer-expiry'))]: 1_800_000 }, false); // same disagreement: logged once per change
    expect(logger.error).toHaveBeenCalledTimes(1);
    adopter.adoptRegisteredCadence.mockReturnValue({ planned: ['offer-expiry'], disagreements: [] });
    check({}, false);
    expect(logger.log).toHaveBeenCalledWith(expect.stringMatching(/now agrees/));

    // A planner that must plan and cannot: the boot fails; a later pass only logs (the fallback tick keeps running).
    const broken = { ...fakeAdopter(), adoptRegisteredCadence: jest.fn(() => { throw new Error('WORKER_OFFER_EXPIRY_INTERVAL_SECONDS must be a positive integer'); }) };
    const failing = createRegisteredCadenceCheck(SCAN_JOBS, () => true, () => broken as never, logger);
    expect(() => failing({ [schedulerIdOf(def('offer-expiry'))]: 1_800_000 }, true)).toThrow(/cannot plan the scans/);
    expect(() => failing({ [schedulerIdOf(def('offer-expiry'))]: 1_800_000 }, false)).not.toThrow();
    expect(logger.error).toHaveBeenLastCalledWith(expect.stringMatching(/run only at the registered fallback tick/));
  });

  it('F1 follow-up: NO planner in this Worker while a planned scheduler is registered slower than any pre-B2 interval → boot refused, later passes log', () => {
    const logger = { error: jest.fn(), log: jest.fn() };
    const check = createRegisteredCadenceCheck(SCAN_JOBS, () => true, () => null, logger);
    const slow = { [schedulerIdOf(def('offer-expiry'))]: 1_800_000 };
    expect(() => check(slow, true)).toThrow(/no planner in this Worker.*offer-expiry \(every 1800000 ms\)/);
    expect(() => check(slow, false)).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/no planner in this Worker/));
    // Registered at a pre-B2 cadence (or nothing listed): nothing to plan, nothing refused.
    expect(() => check({ [schedulerIdOf(def('offer-expiry'))]: 60_000 }, true)).not.toThrow();
    expect(() => check({}, true)).not.toThrow();
  });

  describe('F2: a skipped run of a planned scan is re-planned once at its pre-B2 interval', () => {
    const setup = (jobName: string, outcome: string, planner: ReturnType<typeof fakeAdopter> | null) => {
      const d = def(jobName);
      return createScanJobProcessor({
        defs: new Map([[d.jobName, d]]),
        isEnabled: () => true,
        registry: { scan: () => async () => undefined },
        intervalOf: () => 1_800_000,
        runtime: { runOnce: jest.fn(async () => outcome) } as never,
        lock: (_id, work) => work().then((value) => ({ acquired: true as const, value })),
        recordOutcome: () => undefined,
        planner: () => planner,
      });
    };

    it.each(['skipped-running', 'skipped-locked'])('%s → one retry add (planAfterRun with an unknown due time)', async (outcome) => {
      const planner = fakeAdopter(['offer-expiry']);
      await expect(setup('offer-expiry', outcome, planner)({ name: 'offer-expiry' } as never)).resolves.toEqual({ outcome });
      expect(planner.planAfterRun).toHaveBeenCalledTimes(1);
      expect(planner.planAfterRun).toHaveBeenCalledWith('offer-expiry', { dueInMs: undefined, didWork: false, failed: false });
    });

    it('no retry for other outcomes, scans that are not planned here, non-planned scans, or no planner', async () => {
      const planner = fakeAdopter(['offer-expiry']);
      for (const outcome of ['succeeded', 'idle', 'skipped-shutdown']) await setup('offer-expiry', outcome, planner)({ name: 'offer-expiry' } as never);
      await setup('late-clock-in', 'skipped-running', planner)({ name: 'late-clock-in' } as never); // planning off for it
      await setup('payroll-period-attention', 'skipped-running', planner)({ name: 'payroll-period-attention' } as never);
      await setup('offer-expiry', 'skipped-running', null)({ name: 'offer-expiry' } as never);
      expect(planner.planAfterRun).not.toHaveBeenCalled();
    });

    it('a planner failure never changes the outcome (the fallback tick covers)', async () => {
      const planner = fakeAdopter(['offer-expiry']);
      planner.planAfterRun.mockRejectedValue(new Error('READONLY'));
      await expect(setup('offer-expiry', 'skipped-locked', planner)({ name: 'offer-expiry' } as never)).resolves.toEqual({ outcome: 'skipped-locked' });
    });
  });
});
