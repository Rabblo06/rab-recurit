import { validate } from '@rab/server/engine/core-modules/environment/env.validation';
import { WORKER_SCAN_INTERVAL_KEYS, WORKER_SCAN_INTERVAL_SETTINGS } from '@rab/server/engine/core-modules/environment/worker-scan-intervals';
import { WorkerLoopOptions, WorkerRuntime } from '../runtime/worker-runtime';
import { loopOptionsOf, registerIntervalScans } from './bullmq-scheduler';
import { isScanJobEnabled, resolveIntervalMs, SCAN_JOBS, ScanJobDefinition } from './scan-jobs';

/**
 * Phase A pa-intervals — configurable scan intervals, the push/realtime enable predicate and interval-mode registration.
 * The defaults-unchanged proof against the hand-transcribed pre-migration table lives in scan-jobs.spec.ts; this file
 * covers the new surface: the key↔scan mapping, bounds (fail closed), the predicate and exactly-once registration.
 */
const base = { DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab', REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32) };
const envOf = (overrides: Record<string, string> = {}) => {
  const validated = validate({ ...base, ...overrides }) as unknown as Record<string, unknown>;
  return { get: (k: string) => validated[k] as never };
};
const byJob = (jobName: string) => SCAN_JOBS.find((d) => d.jobName === jobName)!;

// Independently written (seconds) — NOT read from the settings table: the historical constants.
const HISTORICAL_SECONDS: Record<string, number> = {
  'account-invite-cleanup': 900, 'email-dispatch': 2, 'push-dispatch': 2, 'shift-monitor': 300, 'attendance-monitor': 300,
  'late-clock-in': 120, 'shift-cancellation-followup': 60, 'offer-expiry': 60, 'manager-confirmation-timeout': 60,
  'replacement-staff': 120, 'token-cleanup': 86_400, 'storage-cleanup': 86_400, 'shift-report-scheduler': 300,
  'final-timesheet': 300, 'shift-statement-dispatch': 5, 'payroll-period-attention': 1_800, 'realtime-outbox-publish': 2,
  'staff-document-expiry': 3_600, // Lane D: new scan (not a former constant)
  // Owner decision 29 (new scan, not a former constant): the report export cadence.
  'report-export': 15,
};
// Idle-quiet B1: the five outbox dispatchers are woken by an enqueue after commit; their interval is now the safety sweep
// (300 s by default). Their historical poll survives only in interval mode (scheduler-plan.spec.ts).
const B1_SAFETY_SWEEP_SECONDS: Record<string, number> = {
  'email-dispatch': 300, 'push-dispatch': 300, 'shift-statement-dispatch': 300, 'realtime-outbox-publish': 300, 'report-export': 300,
};

describe('Phase A scan interval settings', () => {
  it('maps the 17 former constants (plus Lane D staff-document-expiry and the decision-29 report export scan) one-to-one onto WORKER_<JOB>_INTERVAL_SECONDS keys; the 3 minutes keys are unchanged', () => {
    const secondsDefs = SCAN_JOBS.filter((d) => d.interval.kind === 'env-seconds');
    expect(secondsDefs).toHaveLength(19);
    // Phase B P8 (owner decision C): the one constant is the daily counts-only provisioning health alert. Making it an env
    // setting needs a WORKER_*_INTERVAL_SECONDS key in the environment layer (coordinator-owned; flagged, not done here).
    expect(SCAN_JOBS.filter((d) => d.interval.kind === 'constant').map((d) => [d.jobName, d.interval])).toEqual([
      ['workspace-provisioning-health', { kind: 'constant', ms: 86_400_000 }],
    ]);
    const keys = secondsDefs.map((d) => (d.interval as { key: string }).key);
    expect(new Set(keys).size).toBe(19);
    expect([...keys].sort()).toEqual([...WORKER_SCAN_INTERVAL_KEYS].sort());
    for (const def of secondsDefs) {
      const key = (def.interval as { key: keyof typeof WORKER_SCAN_INTERVAL_SETTINGS }).key;
      expect(WORKER_SCAN_INTERVAL_SETTINGS[key].jobName).toBe(def.jobName);
      expect(key).toBe(`WORKER_${def.jobName.toUpperCase().replace(/-/g, '_')}_INTERVAL_SECONDS`);
    }
    expect(SCAN_JOBS.filter((d) => d.interval.kind === 'env-minutes').map((d) => [d.jobName, d.interval])).toEqual([
      ['login-handoff-cleanup', { kind: 'env-minutes', key: 'LOGIN_HANDOFF_CLEANUP_INTERVAL_MINUTES' }],
      ['outbox-retention', { kind: 'env-minutes', key: 'OUTBOX_RETENTION_INTERVAL_MINUTES' }],
      ['ai-retention', { kind: 'env-minutes', key: 'AI_RETENTION_INTERVAL_MINUTES' }],
      ['ai-stale-turn-sweep', { kind: 'env-minutes', key: 'AI_STALE_TURN_SWEEP_INTERVAL_MINUTES' }],
    ]);
  });

  it('with NO environment set, every resolved interval equals the historical cadence (and the 3 minutes keys 15/60/60 min)', () => {
    const env = envOf();
    for (const def of SCAN_JOBS) {
      const expected =
        def.interval.kind === 'constant'
          ? 86_400_000
          : def.interval.kind === 'combined-shift-scan'
            ? 300_000 // D-Q4a: gcd of its four 300-s members (registered only in combined mode)
            : def.interval.kind === 'env-seconds'
            ? (B1_SAFETY_SWEEP_SECONDS[def.jobName] ?? HISTORICAL_SECONDS[def.jobName])! * 1000
            : { 'login-handoff-cleanup': 15, 'outbox-retention': 60, 'ai-retention': 60, 'ai-stale-turn-sweep': 5 }[def.jobName]! * 60_000;
      expect([def.jobName, resolveIntervalMs(def, env)]).toEqual([def.jobName, expected]);
    }
    // Each table default is inside its own bounds.
    for (const s of Object.values(WORKER_SCAN_INTERVAL_SETTINGS)) {
      expect(s.defaultSeconds).toBeGreaterThanOrEqual(s.minSeconds);
      expect(s.defaultSeconds).toBeLessThanOrEqual(s.maxSeconds);
    }
  });

  it('owner-assumption bounds: business-timing scans cannot be slowed past their cap; retention sweeps never slower than 24 h', () => {
    const cap = (k: keyof typeof WORKER_SCAN_INTERVAL_SETTINGS) => WORKER_SCAN_INTERVAL_SETTINGS[k].maxSeconds;
    expect(cap('WORKER_OFFER_EXPIRY_INTERVAL_SECONDS')).toBe(300);
    expect(cap('WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS')).toBe(300);
    expect(cap('WORKER_SHIFT_CANCELLATION_FOLLOWUP_INTERVAL_SECONDS')).toBe(300);
    expect(cap('WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS')).toBe(600);
    expect(cap('WORKER_REPLACEMENT_STAFF_INTERVAL_SECONDS')).toBe(600);
    expect(cap('WORKER_SHIFT_MONITOR_INTERVAL_SECONDS')).toBe(600);
    expect(cap('WORKER_TOKEN_CLEANUP_INTERVAL_SECONDS')).toBe(86_400);
    expect(cap('WORKER_STORAGE_CLEANUP_INTERVAL_SECONDS')).toBe(86_400);
  });

  it('a valid override changes only that scan (bounds inclusive)', () => {
    const env = envOf({ WORKER_OFFER_EXPIRY_INTERVAL_SECONDS: '300', WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: '1' });
    expect(resolveIntervalMs(byJob('offer-expiry'), env)).toBe(300_000);
    expect(resolveIntervalMs(byJob('email-dispatch'), env)).toBe(1_000);
    expect(resolveIntervalMs(byJob('manager-confirmation-timeout'), env)).toBe(60_000);
  });

  it('resolveIntervalMs fails closed (defence in depth) on a missing, fractional or out-of-bounds value', () => {
    const def = byJob('offer-expiry');
    for (const bad of [undefined, NaN, 1.5, 9, 301, 0, -60, '60']) {
      expect(() => resolveIntervalMs(def, { get: () => bad as never })).toThrow(/offer expiry: invalid interval \(WORKER_OFFER_EXPIRY_INTERVAL_SECONDS must be an integer 10–300\)/);
    }
  });
});

describe('Phase A enable predicate (push-dispatch ⇐ PUSH_ENABLED, realtime-outbox-publish ⇐ REALTIME_ENABLED)', () => {
  // Phase D (D3): the predicate set grew (login handoff / outbox retention / AI retention) and three daily scans opt in to
  // firstRunAfterInterval — the full Phase D expectations live in scheduler-d3.spec.ts.
  it('push and realtime carry their Phase A predicate (Phase D D3 adds three more: scheduler-d3.spec.ts)', () => {
    expect(SCAN_JOBS.filter((d) => d.enabledBy === 'PUSH_ENABLED' || d.enabledBy === 'REALTIME_ENABLED').map((d) => [d.jobName, d.enabledBy])).toEqual([
      ['push-dispatch', 'PUSH_ENABLED'],
      ['realtime-outbox-publish', 'REALTIME_ENABLED'],
    ]);
  });

  it('defaults (both switches false) disable those two (+ the Phase D switch-gated retention scans, off by default); "true" enables; anything not exactly true stays disabled', () => {
    const off = envOf();
    expect(SCAN_JOBS.filter((d) => !isScanJobEnabled(d, off)).map((d) => d.jobName)).toEqual(['push-dispatch', 'realtime-outbox-publish', 'outbox-retention', 'ai-retention', 'ai-stale-turn-sweep', 'shift-scan-combined']);
    const on = envOf({ PUSH_ENABLED: 'true', PUSH_PROVIDER: 'FAKE', REALTIME_ENABLED: 'true', OUTBOX_RETENTION_ENABLED: 'true', AI_RETENTION_MODE: 'report', AI_STALE_TURN_SWEEP: 'true' });
    // Phase D-Q4a: the combined shift scan is registered only with WORKER_SHIFT_SCAN_MODE=combined (shift-scan-combined.spec.ts).
    expect(SCAN_JOBS.filter((d) => !isScanJobEnabled(d, on)).map((d) => d.jobName)).toEqual(['shift-scan-combined']);
    for (const value of ['true', 1, 'yes', undefined, null]) {
      expect(isScanJobEnabled(byJob('push-dispatch'), { get: () => value as never })).toBe(false);
    }
    expect(isScanJobEnabled(byJob('push-dispatch'), { get: () => true })).toBe(true);
    expect(isScanJobEnabled(byJob('offer-expiry'), { get: () => false })).toBe(true);
  });
});

describe('interval-mode registration (registerIntervalScans)', () => {
  const registry = { scan: (def: ScanJobDefinition) => async () => def.jobName !== '' };
  const fakeRuntime = () => {
    const calls: WorkerLoopOptions[] = [];
    return { calls, runtime: { every: (o: WorkerLoopOptions) => void calls.push(o) } };
  };

  it('defaults: the 19 enabled scans, in registry order, once each, with their resolved intervals; push/realtime (and, Phase D, the off-by-default retention scans) absent', () => {
    const env = envOf();
    const { calls, runtime } = fakeRuntime();
    const result = registerIntervalScans(runtime, registry, SCAN_JOBS, (d) => resolveIntervalMs(d, env), (d) => isScanJobEnabled(d, env));
    const gated = ['push-dispatch', 'realtime-outbox-publish', 'outbox-retention', 'ai-retention', 'ai-stale-turn-sweep', 'shift-scan-combined'];
    expect(result.disabled).toEqual(['push-dispatch', 'realtime-outbox-publish', 'outbox-retention', 'ai-retention', 'ai-stale-turn-sweep', 'shift-scan-combined']);
    const expected = SCAN_JOBS.filter((d) => !gated.includes(d.jobName));
    expect(calls.map((c) => c.metricKey)).toEqual(expected.map((d) => d.jobName));
    expect(new Set(calls.map((c) => c.name)).size).toBe(19);
    calls.forEach((c, i) => expect(c.intervalMs).toBe(resolveIntervalMs(expected[i]!, env)));
    // Phase D (D3): only the three daily scans start one interval late.
    expect(calls.filter((c) => c.firstRunAfterInterval).map((c) => c.metricKey)).toEqual(['token-cleanup', 'storage-cleanup', 'workspace-provisioning-health']);
  });

  it('re-enabled (PUSH_ENABLED / REALTIME_ENABLED true, Phase D: retention switches on): all 24 (every scan but the combined one), in the historical order', () => {
    const env = envOf({ PUSH_ENABLED: 'true', PUSH_PROVIDER: 'FAKE', REALTIME_ENABLED: 'true', OUTBOX_RETENTION_ENABLED: 'true', AI_RETENTION_MODE: 'report', AI_STALE_TURN_SWEEP: 'true' });
    const { calls, runtime } = fakeRuntime();
    registerIntervalScans(runtime, registry, SCAN_JOBS, (d) => resolveIntervalMs(d, env), (d) => isScanJobEnabled(d, env));
    expect(calls.map((c) => c.metricKey)).toEqual(SCAN_JOBS.filter((d) => d.jobName !== 'shift-scan-combined').map((d) => d.jobName));
  });

  it('exactly once per runtime: a second registration is refused and adds no timer', () => {
    const env = envOf();
    const { calls, runtime } = fakeRuntime();
    registerIntervalScans(runtime, registry, SCAN_JOBS, (d) => resolveIntervalMs(d, env));
    const before = calls.length;
    expect(() => registerIntervalScans(runtime, registry, SCAN_JOBS, (d) => resolveIntervalMs(d, env))).toThrow(/already registered/);
    expect(calls).toHaveLength(before);
  });

  it('a duplicate scheduler id or an invalid interval is refused before ANY loop starts', () => {
    const env = envOf();
    const dup = fakeRuntime();
    expect(() => registerIntervalScans(dup.runtime, registry, [...SCAN_JOBS, SCAN_JOBS[0]!], (d) => resolveIntervalMs(d, env))).toThrow(/duplicate/);
    expect(dup.calls).toHaveLength(0);
    const bad = fakeRuntime();
    const broken = { get: (k: string) => (k === 'WORKER_STORAGE_CLEANUP_INTERVAL_SECONDS' ? 172_800 : env.get(k)) as never };
    expect(() => registerIntervalScans(bad.runtime, registry, SCAN_JOBS, (d) => resolveIntervalMs(d, broken))).toThrow(/storage cleanup: invalid interval/);
    expect(bad.calls).toHaveLength(0);
    // ...and the refused runtime was not marked registered, so a corrected boot path could still register once.
    registerIntervalScans(bad.runtime, registry, SCAN_JOBS, (d) => resolveIntervalMs(d, env));
    expect(bad.calls).toHaveLength(25); // no enable predicate given: every scan, the D-Q4a combined one, Lane D staff-document-expiry and decision 29 report-export included
  });

  it('loopOptionsOf carries firstRunAfterInterval only when the scan opts in (default shape unchanged)', () => {
    const handler = async () => true;
    expect(Object.keys(loopOptionsOf(SCAN_JOBS[0]!, handler, 1_000)).sort()).toEqual(['intervalMs', 'metricKey', 'name', 'run', 'statKeys']);
    expect(loopOptionsOf({ ...SCAN_JOBS[0]!, firstRunAfterInterval: true }, handler, 1_000).firstRunAfterInterval).toBe(true);
  });
});

describe('WorkerRuntime.every firstRunAfterInterval hook (generic, default off)', () => {
  const chain: Record<string, unknown> = {};
  for (const op of ['hset', 'hincrby', 'expire']) chain[op] = () => chain;
  chain.exec = async () => [];
  const redis = { hset: async () => 1, set: async () => 'OK', hgetall: async () => ({}), multi: () => chain } as never;
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('default: runs immediately, then every interval; opted in: first run only after one interval', async () => {
    const runtime = new WorkerRuntime(redis, { statsKey: 'phase-a:test:stats', metricsLogMs: 0 });
    const immediate = jest.fn().mockResolvedValue(false);
    const delayed = jest.fn().mockResolvedValue(false);
    runtime.every({ name: 'immediate', intervalMs: 10_000, statKeys: { lastRunAt: 'a', failures: 'aFailures' }, run: immediate });
    runtime.every({ name: 'delayed', intervalMs: 10_000, statKeys: { lastRunAt: 'b', failures: 'bFailures' }, run: delayed, firstRunAfterInterval: true });
    expect(immediate).toHaveBeenCalledTimes(1);
    expect(delayed).toHaveBeenCalledTimes(0);
    await jest.advanceTimersByTimeAsync(9_999);
    expect(delayed).toHaveBeenCalledTimes(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(delayed).toHaveBeenCalledTimes(1);
    expect(immediate).toHaveBeenCalledTimes(2);
    runtime.beginShutdown();
  });
});
