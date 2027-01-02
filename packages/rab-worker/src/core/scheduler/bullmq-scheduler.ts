import type { ClientConfig } from 'pg';
import { Logger } from '@nestjs/common';
import { DelayedError, Job, MetricsTime, UnrecoverableError, Worker } from 'bullmq';
import * as os from 'node:os';
import type Redis from 'ioredis';

import { maskRedisSecrets } from '@rab/server/engine/worker-shared/redis-connection-profiles';
import { createFairDispatchRecorder } from '@rab/server/engine/worker-shared/fair-queue';
import { WORKER_SCHEDULER_STATUS_KEY } from '@rab/server/engine/worker-shared/heartbeat.constants';
import {
  BusinessScanCadenceAdopter,
  BusinessScanPlanner,
  currentBusinessScanCadenceAdopter,
  maxPreB2IntervalMs,
  PlannedScanJobName,
  plannedScanJob,
} from '@rab/server/engine/worker-shared/business-scan-planning.contract';
import { ScanLock } from '../locking/scan-lock';
import type { AdvisoryLockResult } from '../locking/advisory-lock';
import { CycleOutcome, WorkerLoopOptions, WorkerRuntime } from '../runtime/worker-runtime';
import { HandlerRegistry, ProcessHandler } from './processor-explorer';
import {
  acceptsJobName,
  bullmqWorkerOptionsOf,
  CONSUMER_QUEUES,
  ConsumerQueueDefinition,
  QUEUE_SETTINGS,
  SCAN_QUEUE_NAMES,
  ScanQueueName,
} from './queue-registry';
import { assertRedisReadyForBullmq, assertSupportedBullmqApi } from './redis-preflight';
import { CrewflowSchedulerManager, ReconcileReport, VerifyReport } from './scheduler-manager';
import { captureLegacyBatchLimit } from '../wake/legacy-batch-limit';
import { createScanWakeProducer, isOutboxDispatchScan, OUTBOX_SWEEP_MAX_DOUBLINGS, OutboxSweepBackoff, outboxSweepBackoffKey, ScanWakeProducer, wakeRedelayMs } from './outbox-sweep';
import { lockDurationMsFor, SCAN_JOBS, ScanJobDefinition, schedulerIdOf } from './scan-jobs';

/** The loop options both scheduler modes hand to WorkerRuntime for one scan (same name, stats keys, metric key). */
export function loopOptionsOf(def: ScanJobDefinition, handler: ProcessHandler, intervalMs: number): WorkerLoopOptions {
  return {
    name: def.name,
    intervalMs,
    statKeys: def.statKeys,
    metricKey: def.jobName,
    run: (ctx) => handler(ctx) as Promise<boolean | void>,
    ...(def.firstRunAfterInterval ? { firstRunAfterInterval: true } : {}),
  };
}

/** Runtimes that already had their interval-mode scans registered (Phase A: exactly once per process/runtime). */
const intervalScansRegistered = new WeakSet<object>();

/**
 * Interval mode (`WORKER_SCHEDULER=interval`, the default): registers every ENABLED scan on this process's own timer, in
 * registry order — exactly the historical `for (const def of SCAN_JOBS) runtime.every(...)`, plus the Phase A enable
 * predicate (a disabled scan is simply not registered). Every interval is resolved BEFORE the first loop starts, so a bad
 * value fails closed with nothing running. Refuses a second registration on the same runtime and a registry with a
 * duplicate scheduler id, so no scan can ever get two timers in one process.
 */
export function registerIntervalScans(
  runtime: Pick<WorkerRuntime, 'every'>,
  registry: Pick<HandlerRegistry, 'scan'>,
  jobs: readonly ScanJobDefinition[],
  intervalOf: (def: ScanJobDefinition) => number,
  isEnabled: (def: ScanJobDefinition) => boolean = () => true,
  /**
   * Phase D (D3): for a `firstRunAfterInterval` scan, the delay of its first run (main.ts: `firstRunDelayFromStamp` on
   * the persisted lastRunAt stamp). `undefined` → one full interval (the Phase A behaviour).
   */
  firstRunDelayOf?: (def: ScanJobDefinition, intervalMs: number) => number | undefined,
): { registered: string[]; disabled: string[] } {
  if (intervalScansRegistered.has(runtime)) throw new Error('interval-mode scans are already registered on this runtime');
  const ids = jobs.map(schedulerIdOf);
  if (new Set(ids).size !== ids.length) throw new Error('scan registry has a duplicate scheduler id');
  const intervals = jobs.map((def) => intervalOf(def)); // all of them, enabled or not: fail closed before any timer
  const plan: WorkerLoopOptions[] = [];
  const registered: string[] = [];
  const disabled: string[] = [];
  jobs.forEach((def, i) => {
    if (!isEnabled(def)) {
      disabled.push(def.jobName);
      return;
    }
    const options = loopOptionsOf(def, registry.scan(def), intervals[i]!);
    if (def.firstRunAfterInterval && firstRunDelayOf) {
      const delay = firstRunDelayOf(def, intervals[i]!);
      if (delay !== undefined) options.firstRunDelayMs = delay;
    }
    plan.push(options);
    registered.push(def.jobName);
  });
  intervalScansRegistered.add(runtime);
  for (const options of plan) runtime.every(options);
  return { registered, disabled };
}

/**
 * Phase D (D3): the first-run delay of a daily (`firstRunAfterInterval`) scan in interval mode, from the persisted cluster
 * stamp (`last<Loop>At` in the Worker stats hash, epoch ms): the time left until one interval after the last successful
 * run, clamped to [0, interval]. No stamp, an unparsable one, or one in the future → one full interval. So a restart never
 * re-runs a daily scan early, and frequent deploys can never postpone it forever (an overdue scan runs at start).
 *
 * D-Q5a (audit §13 #9): `firstSeenAt` is when a boot first found the stamp MISSING (daily-first-seen.ts, shared by every
 * replica). Only for a missing stamp, and only when it is a finite time not in the future, the delay is measured from it
 * the same way (clamped to [0, interval]) — so after a Redis wipe, restarts can no longer push the first run out forever.
 * A present stamp (valid, unparsable or future) always decides exactly as before; no `firstSeenAt` → exactly as before.
 */
export function firstRunDelayFromStamp(stamp: string | null | undefined, intervalMs: number, now: number = Date.now(), firstSeenAt?: number): number {
  const missing = stamp === null || stamp === undefined || stamp === '';
  const last = missing ? NaN : Number(stamp);
  if (!Number.isFinite(last) || last > now) {
    if (missing && firstSeenAt !== undefined && Number.isFinite(firstSeenAt) && firstSeenAt <= now) {
      return Math.min(intervalMs, Math.max(0, firstSeenAt + intervalMs - now));
    }
    return intervalMs;
  }
  return Math.min(intervalMs, Math.max(0, last + intervalMs - now));
}

/**
 * Phase D (D3): per-scan outcome counters for bullmq mode. BullMQ counts every job that RETURNS as "completed" (the Admin
 * Health chart's completed series), including a skipped, idle or disabled tick; throwing would count them as FAILED,
 * which is equally wrong. So the processor returns normally and ALSO records the real outcome here — one HINCRBY on
 * field `<jobName>:<outcome>` (succeeded | idle | failed | skipped-locked | skipped-running | skipped-shutdown |
 * disabled), 7-day TTL refreshed. Counts only: no ids, no configuration. A reader computes "really ran" as `succeeded`.
 */
export const SCAN_OUTCOMES_KEY = 'rab:worker:scan-outcomes';
export const SCAN_OUTCOMES_TTL_SECONDS = 7 * 24 * 60 * 60;
/** `backoff` (idle-quiet B1): an outbox safety-sweep tick that was not due — returned before the scan lock, no SQL. */
export type ScanOutcome = CycleOutcome | 'disabled' | 'backoff';

export function redisScanOutcomeRecorder(redis: Pick<Redis, 'multi'>): (def: ScanJobDefinition, outcome: ScanOutcome) => void {
  return (def, outcome) => {
    redis
      .multi()
      .hincrby(SCAN_OUTCOMES_KEY, `${def.jobName}:${outcome}`, 1)
      .expire(SCAN_OUTCOMES_KEY, SCAN_OUTCOMES_TTL_SECONDS)
      .exec()
      .catch(() => undefined);
  };
}

export interface ScanJobProcessorDeps {
  /** jobName → definition, for ONE scan queue. */
  defs: ReadonlyMap<string, ScanJobDefinition>;
  isEnabled: (def: ScanJobDefinition) => boolean;
  registry: Pick<HandlerRegistry, 'scan'>;
  intervalOf: (def: ScanJobDefinition) => number;
  runtime: Pick<WorkerRuntime, 'runOnce'> & Partial<Pick<WorkerRuntime, 'noteTrigger'>>;
  /** The cross-replica scan lock (ScanLock.run). */
  lock: <T>(schedulerId: string, work: () => Promise<T>) => Promise<AdvisoryLockResult<T>>;
  recordOutcome: (def: ScanJobDefinition, outcome: ScanOutcome) => void;
  /**
   * Idle-quiet B2 review F2: this process's business-scan planner (default none). A planned scan whose run was SKIPPED
   * (`skipped-running` / `skipped-locked`: another run of it holds the overlap guard or the scan lock) gets one retry
   * at its pre-B2 interval, so a wake or plan that landed during the other run is never lost to the fallback tick.
   */
  planner?: () => Pick<BusinessScanPlanner, 'plans' | 'planAfterRun'> | null;
  /**
   * Idle-quiet B1 (absent ⇒ every scan exactly as before): for the five outbox dispatch scans, the safety sweep's backoff
   * and the producer of the Worker's own "run again now" wake.
   */
  outboxSweep?: { backoff: Pick<OutboxSweepBackoff, 'isDue' | 'record'>; wake: Pick<ScanWakeProducer, 'wake'> };
}

/** The job fields the scan processor reads. A job without `repeatJobKey` was not added by a job scheduler: it is a wake. */
export type ScanJobLike = Pick<Job, 'name'> & Partial<Pick<Job, 'repeatJobKey' | 'timestamp' | 'opts' | 'token'>> & {
  moveToDelayed?: (timestamp: number, token?: string) => Promise<void>;
};

const SKIPPED_OUTCOMES: ReadonlySet<ScanOutcome> = new Set<ScanOutcome>(['skipped-running', 'skipped-locked', 'skipped-shutdown']);

/**
 * The scan-queue job processor (bullmq mode), extracted so its outcome handling is unit-testable. Unchanged behaviour:
 * unknown job → UnrecoverableError; disabled scan → acknowledged without running; `failed` → throws (BullMQ failed);
 * every other outcome → returns `{ outcome }`. Phase D (D3): every outcome is also recorded via `recordOutcome`.
 *
 * Idle-quiet B1, the five outbox dispatch scans only (`deps.outboxSweep`):
 *  - a SCHEDULER tick (the safety sweep) that its backoff says is not due returns `backoff` BEFORE the scan lock — no SQL;
 *  - a WAKE (a job without `repeatJobKey`: added after a commit, or by a run that hit its batch limit) that finds the scan
 *    running here or on another replica is re-delayed, not dropped (wakeRedelayMs), so a row committed after the running
 *    claim is dispatched within seconds, not at the next sweep;
 *  - a run that hit a batch limit wakes the dispatcher again at once (the old poll's next tick used to do it);
 *  - the backoff resets on a run that found something (or failed), and grows on an empty sweep.
 */
export function createScanJobProcessor(deps: ScanJobProcessorDeps): (job: ScanJobLike) => Promise<{ outcome: ScanOutcome }> {
  return async (job) => {
    const def = deps.defs.get(job.name);
    // Fail closed: a job this registry does not know is never mapped to some other scan.
    if (!def) throw new UnrecoverableError('unknown scan job');
    // Phase A: a leftover job of a scan disabled on this replica is acknowledged without running the cycle.
    if (!deps.isEnabled(def)) {
      deps.recordOutcome(def, 'disabled');
      return { outcome: 'disabled' };
    }
    const intervalMs = deps.intervalOf(def);
    const options = loopOptionsOf(def, deps.registry.scan(def), intervalMs);
    const outbox = deps.outboxSweep && isOutboxDispatchScan(def) ? deps.outboxSweep : null;
    const trigger: 'sweep' | 'wake' = job.repeatJobKey ? 'sweep' : 'wake';
    if (outbox && trigger === 'sweep') {
      const tickAt = typeof job.opts?.prevMillis === 'number' ? job.opts.prevMillis : Date.now();
      // The scheduler's REAL repeat interval when the job carries it (a scheduler not yet reconciled to a changed setting
      // still ticks at its old `every`); the backoff's skipped-tick counter keeps the sweep running whatever the cadence.
      const every = job.opts?.repeat?.every;
      const everyMs = typeof every === 'number' && every > 0 ? every : intervalMs;
      if (!(await outbox.backoff.isDue(def, everyMs, tickAt))) {
        deps.runtime.noteTrigger?.(options);
        deps.recordOutcome(def, 'backoff');
        return { outcome: 'backoff' };
      }
    }
    const run = () => deps.runtime.runOnce(options, (work) => deps.lock(schedulerIdOf(def), work));
    const { value: outcome, scopesAtLimit } = outbox ? await captureLegacyBatchLimit(run) : { value: await run(), scopesAtLimit: 0 };
    deps.recordOutcome(def, outcome);
    if (outcome === 'skipped-running' || outcome === 'skipped-locked') await planRetryAfterSkip(deps, def);
    if (outbox) {
      await outbox.backoff.record(def, outcome, trigger);
      if (trigger === 'wake' && SKIPPED_OUTCOMES.has(outcome) && typeof job.moveToDelayed === 'function') {
        const delay = wakeRedelayMs(typeof job.timestamp === 'number' ? job.timestamp : Date.now());
        if (delay !== null) {
          await job.moveToDelayed(Date.now() + delay, job.token);
          throw new DelayedError(`${def.name} wake re-delayed ${delay} ms (scan already running)`);
        }
      }
      if (scopesAtLimit > 0 && outcome !== 'failed') await outbox.wake.wake(def).catch(() => undefined);
    }
    if (outcome === 'failed') throw scanFailure(def);
    return { outcome };
  };
}

/**
 * Review F2: one retry of a skipped planned scan at its pre-B2 interval (`planAfterRun` with an unknown next due time —
 * the contract's retry rule). Never throws: a refused add leaves the fallback tick, exactly as a failed plan does.
 */
async function planRetryAfterSkip(deps: Pick<ScanJobProcessorDeps, 'planner'>, def: ScanJobDefinition): Promise<void> {
  const planned = plannedScanJob(def.jobName);
  if (!planned || !deps.planner) return;
  try {
    const planner = deps.planner();
    if (!planner?.plans(planned.jobName)) return;
    await planner.planAfterRun(planned.jobName, { dueInMs: undefined, didWork: false, failed: false });
  } catch {
    // The planner logs its own add failures; the fallback tick runs the scan.
  }
}

/**
 * Review F1: the registered `every` of each ENABLED planned scan's scheduler, by planned job name, from a scheduler
 * listing (`VerifyReport.everyMs` / `ReconcileReport.everyMs`).
 */
export function registeredPlannedCadence(
  jobs: readonly ScanJobDefinition[],
  isEnabled: (def: ScanJobDefinition) => boolean,
  everyMs: Readonly<Record<string, number>>,
): Map<PlannedScanJobName, number> {
  const registered = new Map<PlannedScanJobName, number>();
  for (const def of jobs) {
    const planned = plannedScanJob(def.jobName);
    if (!planned || !isEnabled(def)) continue;
    const every = everyMs[schedulerIdOf(def)];
    if (every !== undefined) registered.set(planned.jobName, every);
  }
  return registered;
}

/**
 * Review F1 (flag mismatch): the registered scheduler state in Redis is the truth. Hands the listed cadence of the planned
 * scans to the planner after every listing; logs an ERROR when this process's switches and the registered schedulers
 * disagree (once per change). At boot (`first`) a planner that must plan and cannot fails the start (fail closed: never a
 * 30 min tick with nobody planning); later passes log it and keep going.
 */
export function createRegisteredCadenceCheck(
  jobs: readonly ScanJobDefinition[],
  isEnabled: (def: ScanJobDefinition) => boolean,
  adopter: () => BusinessScanCadenceAdopter | null,
  logger: Pick<Logger, 'error' | 'log'>,
): (everyMs: Readonly<Record<string, number>>, first: boolean) => void {
  let last = '';
  return (everyMs, first) => {
    const planner = adopter();
    if (!planner) {
      // Review F1 follow-up (fail closed): no planner in this process (BusinessScanWakeModule missing) while a planned scan
      // is registered slower than any pre-B2 interval it may have — nobody would plan it and it would run only at that tick.
      const unplanned = [...registeredPlannedCadence(jobs, isEnabled, everyMs)].filter(([jobName, every]) => every > maxPreB2IntervalMs(jobName));
      if (unplanned.length === 0) return;
      const message =
        'business scan planning: no planner in this Worker, but the registered fallback scheduler of ' +
        unplanned.map(([jobName, every]) => `${jobName} (every ${every} ms)`).join(', ') +
        ' is slower than its interval: those scans would run only at that tick';
      if (first) throw new Error(message);
      logger.error(message);
      return;
    }
    let disagreements: string[];
    try {
      disagreements = planner.adoptRegisteredCadence(registeredPlannedCadence(jobs, isEnabled, everyMs)).disagreements;
    } catch (error) {
      const message = `business scan planning: cannot plan the scans whose registered fallback scheduler is slower than their interval (${(error as Error)?.name ?? 'Error'}: ${(error as Error)?.message ?? ''})`;
      if (first) throw new Error(message);
      logger.error(`${message}; those scans run only at the registered fallback tick`);
      return;
    }
    const signature = disagreements.join('; ');
    if (signature && signature !== last) {
      logger.error(
        `business scan planning DISAGREES with the registered schedulers (the registered cadence wins): ${signature}. ` +
          'Set WORKER_BUSINESS_SCAN_PLANNING / WORKER_BUSINESS_SCAN_FALLBACK_SECONDS identically on the API and the Worker.',
      );
    } else if (!signature && last) {
      logger.log('business scan planning now agrees with the registered schedulers');
    }
    last = signature;
  };
}

/**
 * Admin panel follow-up (owner-approved): BullMQ metrics on every Worker this process creates — consumer and scan —
 * one data point per minute, one week kept (`MetricsTime.ONE_WEEK` = `WORKER_METRICS_MAX_DATA_POINTS`). Read by the API's
 * Admin panel Health chart (`Queue.getMetrics`); counts only, never job data.
 */
export const WORKER_METRICS = Object.freeze({ maxDataPoints: MetricsTime.ONE_WEEK });

/**
 * D-Q1: a consumer queue's job processor. A job whose NAME the queue registry does not list for this queue is FAILED
 * CLOSED before its handler runs: UnrecoverableError (BullMQ moves it straight to failed, no retry, whatever its
 * attempts), a warning naming the queue and the job id (never its data), and no side effect. Before D-Q1 the three
 * outbox consumers handed EVERY job on their queue to the one handler whatever its name (a `foo` job on `rab-email`
 * carrying a valid outbox id would have sent that email), and `rab-ai` completed an unknown name as `skipped` with no
 * warning. An accepted name reaches the handler exactly as before.
 */
export function createConsumerJobProcessor(
  def: Pick<ConsumerQueueDefinition, 'name' | 'logName'>,
  handler: ProcessHandler,
  logger: Pick<Logger, 'warn'>,
  /**
   * Recruit §9: records a started job's fair ticket (fair-queue.ts `createFairDispatchRecorder`, which ignores non-fair
   * queues and jobs without a fair priority). Best effort: never awaited, never able to fail or delay the job. Absent = none.
   */
  recordFairDispatch?: (queue: string, priority: number | undefined, jobId?: string) => void,
): (job: Pick<Job, 'id' | 'name'> & Partial<Pick<Job, 'priority'>>, token?: string) => Promise<unknown> {
  // D-Q4b: the BullMQ lock token is passed through (the timer-trigger handler needs it to re-delay an early job); the
  // other consumers' handlers take one argument and ignore it.
  return async (job, token) => {
    if (!acceptsJobName(def.name, job.name)) {
      logger.warn(`${def.logName} job ${job.id} refused: job name is not registered for ${def.name} (failed closed, not run)`);
      throw new UnrecoverableError(`unknown job name for ${def.name}`);
    }
    if (recordFairDispatch) {
      try {
        recordFairDispatch(def.name, job.priority, job.id === undefined ? undefined : String(job.id));
      } catch {
        // Fairness bookkeeping never fails a job.
      }
    }
    return handler(job, token);
  };
}

/**
 * The consumers (`rab-email` 5, `rab-push` 10, `rab-shift-statements` 2, `rab-ai` 4, and — D-Q4b, only when enabled —
 * `crewflow-timer-triggers` 2) — one Worker each, in BOTH
 * scheduler modes (never duplicated), on the legacy `bull` prefix, with the same connection and event logging main.ts
 * always used. D-Q1: every Worker option comes from the queue registry and is explicit (concurrency, lockDuration,
 * maxStalledCount, stalledInterval — the values BullMQ applied before, `rab-ai`'s 60 s lock included), and a job with an
 * unregistered name is failed closed (createConsumerJobProcessor).
 */
export function createConsumerWorkers(
  registry: HandlerRegistry,
  connection: Redis,
  logger: Logger,
  /**
   * D-Q4b: whether this process consumes the queue (default: every consumer). main.ts passes false for the timer-trigger
   * queue when WORKER_TIMER_TRIGGERS=off, so `off` creates no extra BullMQ Worker and no extra Redis polling — today exactly.
   */
  isEnabled: (def: ConsumerQueueDefinition) => boolean = () => true,
  /**
   * Idle-quiet D (security review F1 of #383): false creates every consumer STOPPED (BullMQ `autorun: false`); main.ts calls
   * `run()` only after the last start-up gate passed (boot-supervisor.ts startGatedWorkers). Default true: unchanged.
   */
  autorun = true,
): Map<ConsumerQueueDefinition['key'], Worker> {
  const workers = new Map<ConsumerQueueDefinition['key'], Worker>();
  // Recruit §9: the fair queues' virtual time moves with each started job (same connection as the consumers).
  const recordFairDispatch = createFairDispatchRecorder(connection);
  for (const def of Object.values(CONSUMER_QUEUES)) {
    if (!isEnabled(def)) continue;
    const handler = registry.get(def.name, def.jobName)!.handler;
    // Every ACCEPTED job name on the queue goes to its one handler, exactly as the single processor function did before.
    const worker = new Worker(def.name, createConsumerJobProcessor(def, handler, logger, recordFairDispatch), {
      connection,
      ...bullmqWorkerOptionsOf(def.name),
      metrics: WORKER_METRICS,
      autorun,
    });
    if (def.key !== 'shiftStatements') {
      worker.on('failed', (job, err) => {
        logger.warn(`${def.logName} job ${job?.id} failed (attempt ${job?.attemptsMade}): ${maskRedisSecrets(err.message)}`);
      });
    }
    worker.on('error', (err) => {
      logger.error(`${def.logName} worker error: ${maskRedisSecrets(err?.message ?? 'unknown')}`, maskRedisSecrets(err?.stack ?? ''));
    });
    workers.set(def.key, worker);
  }
  return workers;
}

export interface BullmqSchedulerDeps {
  /** The Worker's coordination Redis (REDIS_URL): scheduler status, scan outcomes. */
  redis: Redis;
  /**
   * Step 6: the BullMQ Redis (REDIS_QUEUE_URL when set): the preflight, the scheduler manager, the scan Workers, the wake
   * producer and the sweep backoff (a key under the scan prefix). Omitted = `redis` (one Redis, today's behaviour).
   */
  queueRedis?: Redis;
  /** The URL of the BullMQ Redis (queueRedis), for the preflight's authentication check only; never logged. */
  redisUrl: string;
  /**
   * The URL of `redis` (REDIS_URL) when it differs from the BullMQ Redis. Security review L2: REDIS_URL still holds rate
   * limits, MFA / step-up state, leases and heartbeats, so a split deployment preflights it too (noeviction required).
   */
  coordinationRedisUrl?: string;
  /** Direct crewflow_app connection (a factory pgClientConfig) for the dedicated scan-lock connection. */
  lockConnection: ClientConfig;
  prefix: string;
  reconcileMs: number;
  runtime: WorkerRuntime;
  registry: HandlerRegistry;
  jobs: readonly ScanJobDefinition[];
  intervalOf: (def: ScanJobDefinition) => number;
  /** Phase A enable predicate (default: all enabled). `jobs` stays the FULL list so disabled scans' schedulers get removed. */
  isEnabled?: (def: ScanJobDefinition) => boolean;
  logger: Logger;
  /**
   * Phase D-Q4a (Lane A): receives the scan lock as soon as it is open, BEFORE any scan Worker is created, so the combined
   * scan's member locks exist for the very first job this replica takes (main.ts `combinedMemberLock`).
   */
  onScanLock?: (scanLock: ScanLock) => void;
  /**
   * O3 C2 (owner decision 2026-11-05, "exactly like Twenty"). true (default — development, test, and a Worker without
   * DISABLE_CRON_JOBS_REGISTRATION): this process registers the schedulers (one reconcile at start, then every
   * `reconcileMs`), exactly as before. false (DISABLE_CRON_JOBS_REGISTRATION=true — production, where the API registers them
   * at start-up): CONSUME ONLY — the scan lock and the scan Workers as before, but never an upsert or a removal; every
   * `reconcileMs` a READ-ONLY verify that each enabled scheduler exists (a missing one is logged as an ERROR naming the ids,
   * and the reconcile-health timestamp is not refreshed, so the Worker's health check turns unhealthy).
   */
  registerSchedulers?: boolean;
  /**
   * Idle-quiet D (security review F1 of #383): false creates the scan Workers STOPPED (BullMQ `autorun: false`); main.ts runs
   * them only after the last start-up gate passed. Default true: unchanged.
   */
  autorunScanWorkers?: boolean;
  /**
   * Idle-quiet B2 review F1/F2: the business-scan planner (default: the one this process registered —
   * BusinessScanWakeService, through the contract's process registry; null: none). Test seam.
   */
  cadenceAdopter?: () => BusinessScanCadenceAdopter | null;
  /**
   * Perf step 7 (maintenance-window.ts): the maintenance window in ms (scheduler-plan.ts `maintenanceWindowMs`), or null
   * (default): the outbox safety sweeps back off to the window's slots instead of the next doubling.
   */
  maintenanceWindowMs?: number | null;
}

export interface BullmqScheduler {
  manager: CrewflowSchedulerManager;
  scanLock: ScanLock;
  scanWorkers: Worker[];
  /** True when every scan Worker is running (used by the heartbeat to refresh `consumersReadyAt`). */
  consumersRunning(): boolean;
}

/** At most one call per `windowMs` (the first error is always reported). */
export function throttled<A extends unknown[]>(windowMs: number, fn: (...args: A) => void, now: () => number = Date.now): (...args: A) => void {
  let last = -Infinity;
  return (...args: A) => {
    const t = now();
    if (t - last < windowMs) return;
    last = t;
    fn(...args);
  };
}

/** A failed scan's BullMQ error: a fixed message, no stack, no cycle error text (which could quote row values). */
function scanFailure(def: ScanJobDefinition): Error {
  const error = new Error(`${def.name} cycle failed (details in the worker log)`);
  error.stack = error.message;
  return error;
}

/**
 * D-Q1 (fail closed, before any scan Worker exists): the registry's explicit scan-queue settings still match the scan
 * table — the job names on each queue are exactly SCAN_JOBS', concurrency is the number of scans on the queue and
 * lockDuration is `lockDurationMsFor(queue)` (measured p99 × 3, floored at 30 s). A drift between the two refuses to start.
 */
export function assertScanQueueSettings(jobs: readonly ScanJobDefinition[] = SCAN_JOBS): void {
  const problems: string[] = [];
  for (const queue of SCAN_QUEUE_NAMES) {
    const settings = QUEUE_SETTINGS[queue];
    const names = jobs.filter((d) => d.queue === queue).map((d) => d.jobName).sort();
    if (JSON.stringify([...settings.jobNames].sort()) !== JSON.stringify(names)) problems.push(`${queue}: registry job names differ from SCAN_JOBS`);
    if (settings.worker.concurrency !== names.length) problems.push(`${queue}: registry concurrency ${settings.worker.concurrency} != ${names.length} scans`);
    if (settings.worker.lockDurationMs !== lockDurationMsFor(queue)) problems.push(`${queue}: registry lockDuration != lockDurationMsFor(queue)`);
  }
  if (problems.length) throw new Error(`scan queue settings drifted from SCAN_JOBS: ${problems.join('; ')}`);
}

export async function startBullmqScheduler(deps: BullmqSchedulerDeps): Promise<BullmqScheduler> {
  const { runtime, logger } = deps;
  assertScanQueueSettings();
  assertSupportedBullmqApi();
  const preflight = await assertRedisReadyForBullmq(deps.queueRedis ?? deps.redis, deps.redisUrl, logger);
  if (deps.queueRedis && deps.queueRedis !== deps.redis) {
    // Step 6 split: the REDIS_URL Redis must be noeviction as well (same refusal, same messages, never the URL).
    await assertRedisReadyForBullmq(deps.redis, deps.coordinationRedisUrl ?? '', logger);
  }
  logger.log(`bullmq scheduler: Redis maxmemory-policy=${preflight.maxmemoryPolicy} version=${preflight.redisVersion ?? 'unknown'} authenticated=${preflight.authenticated}`);
  runtime.enableSchedulerProgress();

  const scanLock = await ScanLock.open(deps.lockConnection, logger);
  // Idle-quiet D (security review F3 of #383): from here on, a failure closes everything this call opened (scan Workers, the
  // manager's queues, the scan-lock session) before it is rethrown, so the Worker's in-process retry never leaks one.
  let manager: CrewflowSchedulerManager | null = null;
  const scanWorkers: Worker[] = [];
  try {
    return await startOnScanLock(deps, scanLock, scanWorkers, (m) => (manager = m));
  } catch (error) {
    await Promise.allSettled(scanWorkers.map((worker) => worker.close(true)));
    const opened = manager as CrewflowSchedulerManager | null;
    if (opened) {
      opened.stop();
      await opened.close().catch(() => undefined);
    }
    await scanLock.close().catch(() => undefined);
    throw error;
  }
}

async function startOnScanLock(
  deps: BullmqSchedulerDeps,
  scanLock: ScanLock,
  scanWorkers: Worker[],
  onManager: (manager: CrewflowSchedulerManager) => void,
): Promise<BullmqScheduler> {
  const { redis, runtime, registry, logger } = deps;
  const queueRedis = deps.queueRedis ?? redis;
  deps.onScanLock?.(scanLock);
  const isEnabled = deps.isEnabled ?? (() => true);
  const manager = new CrewflowSchedulerManager({ connection: queueRedis, prefix: deps.prefix, jobs: deps.jobs, intervalOf: deps.intervalOf, isEnabled, logger });
  onManager(manager);
  const instance = `${os.hostname()}:${process.pid}`;
  const writeStatus = (report: ReconcileReport) =>
    redis
      .multi()
      .hset(WORKER_SCHEDULER_STATUS_KEY, { mode: 'bullmq', registration: 'worker', prefix: deps.prefix, reconciledAt: Date.now(), schedulers: report.upserted.length, missing: 0, instance })
      .expire(WORKER_SCHEDULER_STATUS_KEY, Math.max(180, Math.ceil((deps.reconcileMs * 3) / 1000)))
      .exec()
      .catch(() => undefined);
  const writeVerifyStatus = (report: VerifyReport) =>
    redis
      .multi()
      .hset(WORKER_SCHEDULER_STATUS_KEY, {
        mode: 'bullmq',
        registration: 'api',
        prefix: deps.prefix,
        reconciledAt: Date.now(),
        schedulers: report.present.length,
        missing: report.missing.length,
        instance,
      })
      .expire(WORKER_SCHEDULER_STATUS_KEY, Math.max(180, Math.ceil((deps.reconcileMs * 3) / 1000)))
      .exec()
      .catch(() => undefined);
  const adopter = deps.cadenceAdopter ?? currentBusinessScanCadenceAdopter;
  const checkRegisteredCadence = createRegisteredCadenceCheck(deps.jobs, isEnabled, adopter, logger);
  let lastMissing = '';
  function onVerified(report: VerifyReport, first: boolean): void {
    void writeVerifyStatus(report);
    checkRegisteredCadence(report.everyMs, first);
    if (report.missing.length === 0) {
      runtime.markReconcileOk();
      if (first || lastMissing) {
        logger.log(`bullmq scheduler (consume only, DISABLE_CRON_JOBS_REGISTRATION=true): all ${report.present.length} enabled Crewflow schedulers present under prefix ${deps.prefix}`);
      }
      lastMissing = '';
      return;
    }
    lastMissing = report.missing.join(', ');
    logger.error(
      `bullmq scheduler (consume only, DISABLE_CRON_JOBS_REGISTRATION=true): ${report.missing.length} enabled Crewflow scheduler(s) MISSING under prefix ${deps.prefix}: ${lastMissing}. ` +
        'Those scans do not run. This Worker never registers schedulers: restart the API (it registers them at start-up), and check Redis persistence.',
    );
  }

  const registers = deps.registerSchedulers !== false;
  if (registers) {
    const first = await manager.reconcile();
    checkRegisteredCadence(first.everyMs, true);
    runtime.markReconcileOk();
    await writeStatus(first);
    logger.log(
      `bullmq scheduler: ${first.upserted.length} Crewflow schedulers reconciled under prefix ${deps.prefix}` +
        (first.removedStale.length ? `, removed stale ${first.removedStale.join(', ')}` : '') +
        (first.disabled.length ? `, ${first.disabled.length} disabled (not scheduled): ${first.disabled.join(', ')}` : '') +
        (first.foreignUntouched.length ? `, ${first.foreignUntouched.length} foreign scheduler(s) left untouched` : ''),
    );
  } else {
    // O3 C2 consume-only: never registers. A missing scheduler does not refuse the start (the API may re-register it on its
    // next start); it is an ERROR now and on every verify, and health stays unhealthy until it exists.
    const first = await manager.verify();
    onVerified(first, true);
  }

  const byQueue = new Map<ScanQueueName, Map<string, ScanJobDefinition>>();
  for (const def of deps.jobs) {
    if (!byQueue.has(def.queue)) byQueue.set(def.queue, new Map());
    byQueue.get(def.queue)!.set(def.jobName, def);
  }

  const recordOutcome = redisScanOutcomeRecorder(redis);
  // Idle-quiet B1: the outbox safety sweeps' backoff (shared by every replica, in Redis) and the Worker's own wakes.
  const outboxSweep = {
    backoff: new OutboxSweepBackoff(queueRedis, outboxSweepBackoffKey(deps.prefix), OUTBOX_SWEEP_MAX_DOUBLINGS, deps.maintenanceWindowMs ?? null),
    wake: createScanWakeProducer(queueRedis, deps.prefix),
  };
  // A Redis outage may have lost wakes (the producers fail open): every reconnect drops the backoff, so the next sweeps run
  // at the base interval. ioredis emits 'ready' after each (re)connect; the first one has already passed here.
  queueRedis.on('ready', () => void outboxSweep.backoff.resetAll());
  for (const queue of SCAN_QUEUE_NAMES) {
    const defs = byQueue.get(queue);
    if (!defs) continue;
    // Phase A: a queue whose scans are ALL disabled gets no Worker on this replica (nothing of it may run here).
    if (![...defs.values()].some(isEnabled)) continue;
    const processScanJob = createScanJobProcessor({
      defs,
      isEnabled,
      registry,
      intervalOf: deps.intervalOf,
      runtime,
      lock: (schedulerId, work) => scanLock.run(schedulerId, work),
      recordOutcome,
      planner: adopter,
      outboxSweep,
    });
    const worker = new Worker(
      queue,
      async (job: Job) => processScanJob(job),
      {
        connection: queueRedis,
        prefix: deps.prefix,
        // D-Q1: from the queue registry (asserted equal to SCAN_JOBS above). One slot per distinct scan on the queue:
        // different scans never wait for each other (as in interval mode, where every loop has its own timer); the same
        // scan never overlaps (runtime guard + scan lock). lockDuration / maxStalledCount / stalledInterval: BullMQ's
        // defaults, now explicit.
        ...bullmqWorkerOptionsOf(queue),
        metrics: WORKER_METRICS,
        // Recorded by BullMQ on each job (`processedBy`) — which replica ran which tick (host name + pid, no config).
        name: instance.replace(/[^A-Za-z0-9:._-]/g, '_'),
        autorun: deps.autorunScanWorkers ?? true,
      },
    );
    // Throttled: during a Redis outage every reconnect attempt re-emits on every Worker sharing the connection.
    worker.on('error', throttled(60_000, (err: Error) => logger.error(`scan worker ${queue} error: ${maskRedisSecrets(err.message)}`)));
    scanWorkers.push(worker);
  }

  if (registers) {
    manager.startPeriodic(deps.reconcileMs, (result) => {
      if (result.ok) {
        checkRegisteredCadence(result.report.everyMs, false);
        runtime.markReconcileOk();
        void writeStatus(result.report);
      } else {
        logger.warn(`bullmq scheduler reconcile failed: ${maskRedisSecrets(result.error.message)}`);
      }
    });
  } else {
    manager.startPeriodicVerify(deps.reconcileMs, (result) => {
      if (result.ok) onVerified(result.report, false);
      else logger.warn(`bullmq scheduler verify failed (read-only; this Worker never registers): ${maskRedisSecrets(result.error.message)}`);
    });
  }

  return {
    manager,
    scanLock,
    scanWorkers,
    consumersRunning: () => scanWorkers.every((w) => w.isRunning() && !w.closing),
  };
}

/**
 * Bounded close (M6): every Worker stops fetching and waits for its active jobs, IN PARALLEL, for at most `budgetMs`.
 * Never throws. BullMQ cannot turn a graceful close that has already started into a forced one (`close(true)` returns
 * the pending graceful close), so on timeout this only REPORTS the Workers still busy; the caller then exits the
 * process. Their active jobs are never deleted: they stay in Redis, their lock stops being renewed when the process
 * ends, and BullMQ's stalled check hands them to another replica (harness C4 / bundle B5).
 */
export async function closeWorkersBounded(workers: readonly Worker[], budgetMs: number, logger: { warn(message: string): void }): Promise<{ timedOut: number }> {
  const closed = new Set<Worker>();
  const closes = workers.map((w) =>
    w.close().then(
      () => closed.add(w),
      () => closed.add(w),
    ),
  );
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled(closes),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, budgetMs));
    }),
  ]);
  if (timer) clearTimeout(timer);
  const open = workers.filter((w) => !closed.has(w));
  if (open.length) logger.warn(`${open.length} BullMQ worker(s) still busy after ${budgetMs}ms — exiting; their active jobs stay queued for stalled recovery`);
  return { timedOut: open.length };
}

export const ALL_SCAN_QUEUES = SCAN_QUEUE_NAMES;
