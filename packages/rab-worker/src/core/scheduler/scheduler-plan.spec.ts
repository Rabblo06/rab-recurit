import { validate } from '@rab/server/engine/core-modules/environment/env.validation';

import { isScanJobEnabled, resolveIntervalMs, SCAN_JOBS, schedulerIdOf } from './scan-jobs';
import { buildSchedulerPlan, enabledSchedulerIds, resolveWorkerSchedulerRole, SchedulerRoleError } from './scheduler-plan';
import { dispatchIntervalOf, resolveDispatchConfig } from '../wake/dispatch-config';
import { intervalModeOutboxPollMs } from './outbox-sweep';
import { plannedScanJob } from '@rab/server/engine/worker-shared/business-scan-planning.contract';

/**
 * O3 C2 (owner decision 2026-11-05, "exactly like Twenty"): the API's start-up registration and the Worker build the scan
 * schedule from the SAME plan, so the cadences the API registers are exactly the ones the Worker used to register.
 */
const base = { REDIS_URL: 'redis://localhost:6379', APP_SECRET: 'a'.repeat(32), PG_DATABASE_URL: 'postgres://crewflow_owner:pg-secret@localhost:5432/rab' };
const envOf = (over: Record<string, string> = {}) => {
  const validated = validate({ ...base, ...over }) as unknown as Record<string, unknown>;
  return { get: (key: string) => validated[key] };
};

/** The fixed scheduler ids (`crewflow:<queue>:<jobName>`), unchanged by O3. */
const EXPECTED_IDS = [
  'crewflow:crewflow-scan-email:email-dispatch',
  'crewflow:crewflow-scan-maintenance:account-invite-cleanup',
  'crewflow:crewflow-scan-maintenance:ai-stale-turn-sweep',
  // Idle-quiet E: replaces token-cleanup, outbox-retention and ai-retention.
  'crewflow:crewflow-scan-maintenance:daily-retention',
  'crewflow:crewflow-scan-maintenance:login-handoff-cleanup',
  'crewflow:crewflow-scan-maintenance:storage-cleanup',
  'crewflow:crewflow-scan-maintenance:workspace-provisioning-health',
  'crewflow:crewflow-scan-offers:manager-confirmation-timeout',
  'crewflow:crewflow-scan-offers:offer-expiry',
  'crewflow:crewflow-scan-offers:replacement-staff',
  'crewflow:crewflow-scan-push:push-dispatch',
  'crewflow:crewflow-scan-realtime:realtime-outbox-publish',
  'crewflow:crewflow-scan-reports:final-timesheet',
  'crewflow:crewflow-scan-reports:payroll-period-attention',
  'crewflow:crewflow-scan-reports:report-export',
  'crewflow:crewflow-scan-reports:shift-report-scheduler',
  'crewflow:crewflow-scan-reports:shift-statement-dispatch',
  'crewflow:crewflow-scan-reports:staff-document-expiry',
  'crewflow:crewflow-scan-shifts:attendance-monitor',
  'crewflow:crewflow-scan-shifts:late-clock-in',
  'crewflow:crewflow-scan-shifts:shift-cancellation-followup',
  'crewflow:crewflow-scan-shifts:shift-monitor',
  'crewflow:crewflow-scan-shifts:shift-scan-combined',
];

describe('scheduler plan (O3 C2: one schedule for the API registration and the Worker)', () => {
  it('every scan keeps its fixed scheduler id; no duplicates', () => {
    const ids = SCAN_JOBS.map(schedulerIdOf);
    expect([...ids].sort()).toEqual(EXPECTED_IDS);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each([
    ['defaults', {}],
    ['event dispatch (Phase D backstop)', { WORKER_CLAIM_MODE: 'global', WORKER_DISPATCH_MODE: 'event', WORKER_DISPATCH_BACKSTOP_SECONDS: '45' }],
    ['combined shift scan (Phase D-Q4a)', { WORKER_SHIFT_SCAN_MODE: 'combined' }],
    ['push + realtime on', { PUSH_ENABLED: 'true', REALTIME_ENABLED: 'true', PUSH_PROVIDER: 'FAKE' }],
  ])('identical to the Worker formula it replaces (interval, enable switch): %s', (_label, over) => {
    const env = envOf(over as Record<string, string>);
    const plan = buildSchedulerPlan(env);
    const dispatch = resolveDispatchConfig(env);
    for (const def of SCAN_JOBS) {
      // No WORKER_SCHEDULER outside production = interval mode: the idle-quiet B1 outbox poll cap applies (no-op elsewhere).
      expect(plan.intervalOf(def)).toBe(dispatchIntervalOf(def, intervalModeOutboxPollMs(def, resolveIntervalMs(def, env as never)), dispatch));
      expect(plan.isEnabled(def)).toBe(isScanJobEnabled(def, env as never));
    }
    expect(plan.jobs).toBe(SCAN_JOBS);
  });

  it('event mode: the four dispatch scans tick at the backstop; combined mode: only the combined shift scan is enabled', () => {
    const event = buildSchedulerPlan(envOf({ WORKER_CLAIM_MODE: 'global', WORKER_DISPATCH_MODE: 'event', WORKER_DISPATCH_BACKSTOP_SECONDS: '45' }));
    expect(event.intervalOf(SCAN_JOBS.find((d) => d.jobName === 'email-dispatch')!)).toBe(45_000);
    const combined = buildSchedulerPlan(envOf({ WORKER_SHIFT_SCAN_MODE: 'combined' }));
    expect(combined.shiftScanMode).toBe('combined');
    const ids = enabledSchedulerIds(combined);
    expect(ids).toContain('crewflow:crewflow-scan-shifts:shift-scan-combined');
    expect(ids).not.toContain('crewflow:crewflow-scan-shifts:shift-monitor');
    expect(enabledSchedulerIds(buildSchedulerPlan(envOf()))).not.toContain('crewflow:crewflow-scan-shifts:shift-scan-combined');
  });

  it('idle-quiet B1: bullmq schedules the five outbox dispatchers at the 300 s safety sweep; interval mode keeps the old short poll', () => {
    const outbox = ['email-dispatch', 'push-dispatch', 'realtime-outbox-publish', 'shift-statement-dispatch', 'report-export'];
    const byJob = (name: string) => SCAN_JOBS.find((d) => d.jobName === name)!;
    const flags = { PUSH_ENABLED: 'true', REALTIME_ENABLED: 'true', PUSH_PROVIDER: 'FAKE' };
    const bullmq = buildSchedulerPlan(envOf({ ...flags, WORKER_SCHEDULER: 'bullmq' }));
    expect(outbox.map((j) => bullmq.intervalOf(byJob(j)))).toEqual([300_000, 300_000, 300_000, 300_000, 300_000]);
    // NODE_ENV=production with WORKER_SCHEDULER unset (env.validation.ts defaults it to bullmq there; stubbed past the other
    // production-only requirements, which are not under test here).
    const devEnv = envOf(flags);
    const production = buildSchedulerPlan({ get: (k) => (k === 'NODE_ENV' ? 'production' : k === 'WORKER_SCHEDULER' ? undefined : devEnv.get(k)) });
    expect(outbox.map((j) => production.intervalOf(byJob(j)))).toEqual([300_000, 300_000, 300_000, 300_000, 300_000]);
    const interval = buildSchedulerPlan(envOf({ ...flags, WORKER_SCHEDULER: 'interval' }));
    expect(outbox.map((j) => interval.intervalOf(byJob(j)))).toEqual([2_000, 2_000, 2_000, 5_000, 15_000]);
    // A configured value below the old poll is kept in interval mode; a configured sweep is used as-is under bullmq.
    expect(buildSchedulerPlan(envOf({ WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: '1' })).intervalOf(byJob('email-dispatch'))).toBe(1_000);
    expect(buildSchedulerPlan(envOf({ WORKER_SCHEDULER: 'bullmq', WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: '900' })).intervalOf(byJob('email-dispatch'))).toBe(900_000);
    // Other scans are untouched by the cap. (Idle-quiet B2 plans offer-expiry under bullmq by default, at its fallback
    // tick; compared here with B2 planning off, so only the B1 cap is under test.)
    const bullmqUnplanned = buildSchedulerPlan(envOf({ ...flags, WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: 'off' }));
    expect(interval.intervalOf(byJob('offer-expiry'))).toBe(bullmqUnplanned.intervalOf(byJob('offer-expiry')));
  });

  it('perf step 7: under bullmq with planning on, the housekeeping scans run on the maintenance window (aligned, rounded up)', () => {
    const byJob = (name: string) => SCAN_JOBS.find((d) => d.jobName === name)!;
    const plan = buildSchedulerPlan(envOf({ WORKER_SCHEDULER: 'bullmq' }));
    expect(plan.maintenanceWindowMs).toBe(1_800_000);
    expect(plan.intervalOf(byJob('account-invite-cleanup'))).toBe(1_800_000); // 900 s -> one window
    expect(plan.intervalOf(byJob('login-handoff-cleanup'))).toBe(1_800_000); // 15 min -> one window
    expect(plan.intervalOf(byJob('daily-retention'))).toBe(86_400_000);
    expect(plan.intervalOf(byJob('storage-cleanup'))).toBe(86_400_000);
    for (const name of ['account-invite-cleanup', 'login-handoff-cleanup', 'daily-retention', 'storage-cleanup', 'workspace-provisioning-health', 'email-dispatch', 'report-export']) {
      expect([name, plan.alignOf(byJob(name))]).toEqual([name, true]);
      expect(plan.intervalOf(byJob(name)) % 300_000).toBe(0);
    }
    // Business timers: unchanged by step 7 (B2's fallback tick, or their own pinned interval).
    const off = buildSchedulerPlan(envOf({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: 'off' }));
    for (const def of SCAN_JOBS.filter((d) => !['account-invite-cleanup', 'login-handoff-cleanup', 'daily-retention', 'storage-cleanup', 'workspace-provisioning-health'].includes(d.jobName))) {
      expect([def.jobName, plan.intervalOf(def)]).toEqual([def.jobName, plannedScanJob(def.jobName) ? 1_800_000 : off.intervalOf(def)]);
    }
    expect(plan.alignOf(byJob('ai-stale-turn-sweep'))).toBe(false);
    // A 900 s window: the 900 s invite clean-up keeps its own interval.
    expect(buildSchedulerPlan(envOf({ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_FALLBACK_SECONDS: '900' })).intervalOf(byJob('account-invite-cleanup'))).toBe(900_000);
  });

  it('perf step 7: planning off, interval mode or combined shift scans: no window, every cadence and alignment as before', () => {
    const byJob = (name: string) => SCAN_JOBS.find((d) => d.jobName === name)!;
    const modes: Array<Record<string, string>> = [{ WORKER_SCHEDULER: 'bullmq', WORKER_BUSINESS_SCAN_PLANNING: 'off' }, { WORKER_SCHEDULER: 'interval' }, { WORKER_SCHEDULER: 'bullmq', WORKER_SHIFT_SCAN_MODE: 'combined' }];
    for (const over of modes) {
      const plan = buildSchedulerPlan(envOf(over));
      expect(plan.maintenanceWindowMs).toBeNull();
      expect(plan.intervalOf(byJob('account-invite-cleanup'))).toBe(900_000);
      expect(plan.intervalOf(byJob('login-handoff-cleanup'))).toBe(15 * 60_000);
      for (const def of SCAN_JOBS) expect([def.jobName, plan.alignOf(def)]).toEqual([def.jobName, false]);
    }
  });

  it('prefix: crewflow:<NODE_ENV>:bull unless BULLMQ_PREFIX', () => {
    expect(buildSchedulerPlan(envOf()).prefix).toBe('crewflow:development:bull');
    expect(buildSchedulerPlan(envOf({ NODE_ENV: 'test' })).prefix).toBe('crewflow:test:bull');
    expect(buildSchedulerPlan(envOf({ BULLMQ_PREFIX: 'crewflow:qa:bull' })).prefix).toBe('crewflow:qa:bull');
  });

  it('fails closed on an invalid shift scan mode (nothing scheduled)', () => {
    const env = envOf();
    expect(() => buildSchedulerPlan({ get: (k) => (k === 'WORKER_SHIFT_SCAN_MODE' ? 'both' : env.get(k)) })).toThrow(/WORKER_SHIFT_SCAN_MODE/);
  });
});

describe('the Worker scheduler role (O3 C2)', () => {
  const role = (values: Record<string, unknown>) => resolveWorkerSchedulerRole({ get: (k) => values[k] });

  it('development/test: interval by default; bullmq registers unless DISABLE_CRON_JOBS_REGISTRATION=true', () => {
    expect(role({ NODE_ENV: 'development' })).toBe('interval');
    expect(role({ NODE_ENV: 'test', WORKER_SCHEDULER: 'interval' })).toBe('interval');
    expect(role({ NODE_ENV: 'development', WORKER_SCHEDULER: 'bullmq' })).toBe('register');
    expect(role({ NODE_ENV: 'development', WORKER_SCHEDULER: 'bullmq', DISABLE_CRON_JOBS_REGISTRATION: true })).toBe('consume');
    expect(role({ NODE_ENV: 'development', WORKER_SCHEDULER: 'bullmq', DISABLE_CRON_JOBS_REGISTRATION: 'true' })).toBe('consume');
  });

  it('production: bullmq by default; with DISABLE_CRON_JOBS_REGISTRATION=true the Worker only consumes (never registers)', () => {
    expect(role({ NODE_ENV: 'production' })).toBe('register');
    expect(role({ NODE_ENV: 'production', DISABLE_CRON_JOBS_REGISTRATION: true })).toBe('consume');
    expect(role({ NODE_ENV: 'production', WORKER_SCHEDULER: 'bullmq', DISABLE_CRON_JOBS_REGISTRATION: false })).toBe('register');
  });

  it('refuses: interval in production; interval with DISABLE_CRON_JOBS_REGISTRATION=true; invalid values', () => {
    expect(() => role({ NODE_ENV: 'production', WORKER_SCHEDULER: 'interval' })).toThrow(SchedulerRoleError);
    expect(() => role({ NODE_ENV: 'development', DISABLE_CRON_JOBS_REGISTRATION: true })).toThrow(/requires WORKER_SCHEDULER=bullmq/);
    expect(() => role({ NODE_ENV: 'development', WORKER_SCHEDULER: 'cron' })).toThrow(/WORKER_SCHEDULER must be exactly/);
    expect(() => role({ NODE_ENV: 'development', WORKER_SCHEDULER: 'bullmq', DISABLE_CRON_JOBS_REGISTRATION: 'yes' })).toThrow(/DISABLE_CRON_JOBS_REGISTRATION must be exactly/);
  });
});
