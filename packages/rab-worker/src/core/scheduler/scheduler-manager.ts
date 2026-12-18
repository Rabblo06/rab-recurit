import { Queue } from 'bullmq';
import type Redis from 'ioredis';

import { scanJobTemplate } from '@rab/server/engine/worker-shared/queue-enqueue';
import { ProducerRedisConnection } from '@rab/server/engine/worker-shared/queue-producer-connection';
import { maskRedisSecrets } from '@rab/server/engine/worker-shared/redis-connection-profiles';
import { JobNameOf, SCAN_JOB_DATA, ScanQueueName } from './queue-registry';
import { crewflowSchedulerPrefixOf, ScanJobDefinition, schedulerIdOf } from './scan-jobs';
import { alignUp, plannedJobId, plannedScanJob } from '@rab/server/engine/worker-shared/business-scan-planning.contract';

/**
 * Crewflow job-scheduler lifecycle for `WORKER_SCHEDULER=bullmq` (Lane A M4).
 *
 *  - IDEMPOTENT and replica-safe: `upsertJobScheduler` is one atomic Lua script (bullmq 5.81.3
 *    commands/addJobScheduler-11.lua). Re-upserting an existing scheduler with the same `every` removes its pending
 *    next job and re-adds it at the SAME timestamp, so N replicas upserting at once still leave exactly one scheduler and
 *    one pending job per id, and a restart does not re-run a 24 h scan. Only a brand-new (or lost) scheduler runs
 *    immediately.
 *  - PERIODIC re-reconcile (WORKER_SCHEDULER_RECONCILE_SECONDS, default 60 s): schedulers live only in Redis; a Redis
 *    restart without AOF (dev) or a flush deletes them and nothing would recreate them until the next deploy. Each
 *    reconcile re-upserts every registered scheduler, which also repairs a scheduler whose next job was lost.
 *  - OWNERSHIP: it only ever touches the registered scan queues under the Crewflow scan prefix, and on those it removes
 *    only ids that start with `crewflow:<queue>:` and are no longer registered (stale). Any other scheduler on those
 *    queues ("foreign") is left alone. It never touches rab-email / rab-push / rab-shift-statements. Phase A: a
 *    registered scan whose enable predicate is false is treated like a stale one (removed, plus its waiting job).
 *  - NEVER removes schedulers on shutdown (a rolling deploy must not leave a gap); rollback removal is an explicit
 *    operator command (tools/remove-crewflow-schedulers.ts).
 *  - O3 C2 (owner decision 2026-11-05, "exactly like Twenty"): in production the API registers the schedulers ONCE at
 *    start-up (register-schedulers.ts: one `reconcile()`), and the Worker runs with DISABLE_CRON_JOBS_REGISTRATION=true and
 *    only ever calls `verify()` — a READ-ONLY listing that reports missing ids and never upserts or removes anything.
 */
export interface VerifyReport {
  /** Enabled scans whose Crewflow scheduler exists. */
  present: string[];
  /** Enabled scans whose Crewflow scheduler does NOT exist (lost to a Redis restart/flush, or the API never registered). */
  missing: string[];
  /** Registered scans that are disabled here (not expected to exist). */
  disabled: string[];
  /** Idle-quiet B2 review F1: the registered `every` (ms) of each present enabled scheduler, by scheduler id. */
  everyMs: Record<string, number>;
}

export interface ReconcileReport {
  upserted: string[];
  removedStale: string[];
  foreignUntouched: string[];
  /** Phase A: registered scans whose enable predicate is false — their scheduler was removed by this pass. */
  removedDisabled: string[];
  /** Phase A: registered scans skipped because they are disabled (whether or not a scheduler existed). */
  disabled: string[];
  /** Phase A: `<id> <oldMs>→<newMs>` for every scheduler whose interval this pass changed (same id, updated in place). */
  intervalChanged: string[];
  /** Idle-quiet B2: schedulers (re)timed to their epoch-aligned slot by this pass (`alignOf`). */
  aligned: string[];
  /** Idle-quiet B2 review F1: the `every` (ms) this pass registered for each upserted scheduler, by scheduler id. */
  everyMs: Record<string, number>;
}

export interface SchedulerManagerOptions {
  connection: Redis;
  prefix: string;
  /** EVERY registered scan (enabled or not): their queues are managed so a disabled scan's scheduler can be removed. */
  jobs: readonly ScanJobDefinition[];
  intervalOf: (def: ScanJobDefinition) => number;
  /** Phase A enable predicate (default: every job enabled — the pre-Phase-A behaviour). */
  isEnabled?: (def: ScanJobDefinition) => boolean;
  logger: { log(message: string): void; warn(message: string): void };
  /** Test seam for `firstRunAfterInterval`'s start date. */
  now?: () => number;
  /**
   * Idle-quiet B2 (default: none aligned — the pre-B2 behaviour): a scheduler for which this returns true runs on the
   * multiples of its interval on the epoch, so every aligned scan wakes the database at the same instant. A new
   * scheduler, an interval change or an existing unaligned next run is (re)timed to the next aligned slot; a planned
   * business scan (re)timed that way also gets ONE immediate run (`crewflow-boot.<jobName>.<slot>`) so its next-due
   * planning starts now rather than at that slot.
   */
  alignOf?: (def: ScanJobDefinition) => boolean;
}

export class CrewflowSchedulerManager {
  private readonly queues = new Map<ScanQueueName, Queue>();
  private timer: NodeJS.Timeout | null = null;
  private reconciling: Promise<ReconcileReport> | null = null;
  private stopped = false;

  constructor(private readonly options: SchedulerManagerOptions) {
    let lastWarn = -Infinity;
    const onError = (error: Error) => {
      // Reconnect attempts during a Redis outage re-emit here; the next reconcile reports the real outcome.
      if (Date.now() - lastWarn < 60_000) return;
      lastWarn = Date.now();
      options.logger.warn(`scheduler queue connection error: ${maskRedisSecrets(error.message)}`);
    };
    for (const def of options.jobs) {
      if (this.queues.has(def.queue)) continue;
      // ProducerRedisConnection: a scheduler queue closed during a Redis outage never leaks an unhandled 'error'.
      const queue = new Queue(def.queue, { connection: options.connection, prefix: options.prefix }, ProducerRedisConnection);
      queue.on('error', onError);
      this.queues.set(def.queue, queue);
    }
  }

  queue(name: ScanQueueName): Queue {
    const q = this.queues.get(name);
    if (!q) throw new Error(`scan queue ${name} is not managed`);
    return q;
  }

  /** One reconcile pass. Concurrent calls share the in-flight pass. Throws on a Redis failure (caller counts it). */
  reconcile(): Promise<ReconcileReport> {
    this.reconciling ??= this.reconcileOnce().finally(() => {
      this.reconciling = null;
    });
    return this.reconciling;
  }

  /**
   * One pass. Phase A additions:
   *  - DISABLED scans (enable predicate false): their Crewflow scheduler is removed (BullMQ deletes its delayed next job)
   *    and any already-due job it left waiting is removed too, so the scan stops firing; re-enabling re-upserts it.
   *  - INTERVAL CHANGE: the SAME scheduler id is upserted with the new `every` (one atomic Lua script — never a second
   *    scheduler). The existing pending next-run time is passed as `startDate`, so the change takes effect after that run
   *    instead of firing an extra immediate run (which also means two replicas briefly disagreeing during a rolling
   *    deploy re-time each other's cadence but never cause extra runs of e.g. a 24 h sweep).
   *  - `firstRunAfterInterval` (default off): a brand-new scheduler's first job is due one interval from now.
   * For an unchanged interval the upsert is behaviourally identical to before: BullMQ keeps the existing next run (the
   * `startDate` it is handed is only consulted when the stored `every` differs), so a reconcile never re-triggers a scan.
   */
  private async reconcileOnce(): Promise<ReconcileReport> {
    const report: ReconcileReport = { upserted: [], removedStale: [], foreignUntouched: [], removedDisabled: [], disabled: [], intervalChanged: [], aligned: [], everyMs: {} };
    const isEnabled = this.options.isEnabled ?? (() => true);
    const known = new Map(this.options.jobs.map((d) => [schedulerIdOf(d), d]));
    const desired = new Map<string, ScanJobDefinition>();
    for (const [id, def] of known) {
      if (isEnabled(def)) desired.set(id, def);
      else report.disabled.push(id);
    }
    const existingById = new Map<string, { every?: number; next?: number }>();
    for (const [name, queue] of this.queues) {
      const ownPrefix = crewflowSchedulerPrefixOf(name);
      for (const existing of await queue.getJobSchedulers(0, -1, true)) {
        const id = existing.key;
        if (!id.startsWith(ownPrefix)) {
          report.foreignUntouched.push(`${name}/${id}`);
          continue;
        }
        if (desired.has(id)) {
          existingById.set(id, { every: toNumber(existing.every), next: toNumber(existing.next) });
        } else if (known.get(id)?.queue === name) {
          await queue.removeJobScheduler(id);
          await removePendingJobsOf(queue, id);
          report.removedDisabled.push(id);
        } else {
          await queue.removeJobScheduler(id);
          report.removedStale.push(id);
        }
      }
    }
    const now = this.options.now ?? Date.now;
    const alignOf = this.options.alignOf ?? (() => false);
    for (const [id, def] of desired) {
      const every = this.options.intervalOf(def);
      const previous = existingById.get(id);
      const repeat: { every: number; startDate?: number } = { every };
      const changed = previous?.every !== undefined && previous.every !== every;
      // D-Q1: the template is built and checked by the registry (system scope, a registered scan job name, the
      // metadata-only payload, the scan job options) — same name, data and options as before.
      const template = scanJobTemplate(def.queue, def.jobName as JobNameOf<ScanQueueName>, { kind: 'system' }, { ...SCAN_JOB_DATA });
      if (alignOf(def) && (!previous || changed || previous.next === undefined || previous.next % every !== 0)) {
        // Idle-quiet B2: (re)time to the next aligned slot. BullMQ only honours startDate for a new scheduler or a changed
        // `every`; an existing scheduler with the same `every` and an unaligned next run is removed first (the upsert below
        // re-creates it under the same id; a replica racing this pass converges on the same aligned slot).
        const slot = alignUp(now(), every);
        if (previous && !changed) await this.queue(def.queue).removeJobScheduler(id);
        repeat.startDate = slot;
        await this.queue(def.queue).upsertJobScheduler(id, repeat, { name: template.name, data: template.data, opts: { ...template.opts } });
        if (changed) report.intervalChanged.push(`${id} ${previous!.every}→${every}`);
        report.aligned.push(id);
        report.upserted.push(id);
        report.everyMs[id] = every;
        const planned = plannedScanJob(def.jobName);
        if (planned) {
          // One immediate run (deterministic id per slot: replicas registering together add it once) starts next-due planning.
          await this.queue(def.queue).add(template.name, template.data, { ...template.opts, jobId: plannedJobId('boot', planned.jobName, slot) });
        }
        continue;
      }
      if (previous) {
        // Inert while BullMQ sees the same `every` (it keeps the scheduler's own next run); used only when the stored
        // `every` differs — including a change another replica made between this pass's listing and this upsert.
        // Kept on the scheduler's own next run even when the interval shrinks (a rolling deploy whose replicas disagree must
        // never pull a run forward): turning business-scan planning off again (1800 s → the pre-B2 interval) therefore
        // takes effect after the already-planned fallback run, at most one fallback interval later.
        if (previous.next !== undefined) repeat.startDate = previous.next;
        if (changed) report.intervalChanged.push(`${id} ${previous.every}→${every}`);
      } else if (def.firstRunAfterInterval) {
        repeat.startDate = now() + every;
      }
      await this.queue(def.queue).upsertJobScheduler(id, repeat, { name: template.name, data: template.data, opts: { ...template.opts } });
      report.upserted.push(id);
      report.everyMs[id] = every;
    }
    if (report.aligned.length) this.options.logger.log(`scheduler reconcile aligned to their interval: ${report.aligned.join(', ')}`);
    if (report.removedStale.length) this.options.logger.warn(`scheduler reconcile removed stale Crewflow schedulers: ${report.removedStale.join(', ')}`);
    if (report.removedDisabled.length) this.options.logger.log(`scheduler reconcile removed disabled Crewflow schedulers: ${report.removedDisabled.join(', ')}`);
    if (report.intervalChanged.length) this.options.logger.log(`scheduler reconcile changed intervals (ms): ${report.intervalChanged.join(', ')}`);
    return report;
  }

  /**
   * O3 C2: READ-ONLY check that every ENABLED scan's Crewflow scheduler exists on its queue. Only `getJobSchedulers` — it never
   * upserts, removes or touches a job, so a consume-only Worker (DISABLE_CRON_JOBS_REGISTRATION=true) can call it safely.
   * Throws on a Redis failure (caller reports it).
   */
  async verify(): Promise<VerifyReport> {
    const report: VerifyReport = { present: [], missing: [], disabled: [], everyMs: {} };
    const isEnabled = this.options.isEnabled ?? (() => true);
    const existing = new Map<string, number | undefined>();
    for (const [name, queue] of this.queues) {
      const ownPrefix = crewflowSchedulerPrefixOf(name);
      for (const scheduler of await queue.getJobSchedulers(0, -1, true)) {
        if (scheduler.key.startsWith(ownPrefix)) existing.set(scheduler.key, toNumber(scheduler.every));
      }
    }
    for (const def of this.options.jobs) {
      const id = schedulerIdOf(def);
      if (!isEnabled(def)) report.disabled.push(id);
      else if (existing.has(id)) {
        report.present.push(id);
        const every = existing.get(id);
        if (every !== undefined) report.everyMs[id] = every;
      } else report.missing.push(id);
    }
    return report;
  }

  /** Starts the periodic reconcile. `onResult` sees every pass (success or failure); a failure never throws here. */
  startPeriodic(periodMs: number, onResult: (outcome: { ok: true; report: ReconcileReport } | { ok: false; error: Error }) => void): void {
    this.startTimer(periodMs, () => this.reconcile(), onResult);
  }

  /** O3 C2: the consume-only Worker's periodic READ-ONLY verify (never registers). Same contract as startPeriodic. */
  startPeriodicVerify(periodMs: number, onResult: (outcome: { ok: true; report: VerifyReport } | { ok: false; error: Error }) => void): void {
    this.startTimer(periodMs, () => this.verify(), onResult);
  }

  private startTimer<R>(periodMs: number, pass: () => Promise<R>, onResult: (outcome: { ok: true; report: R } | { ok: false; error: Error }) => void): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      pass().then(
        (report) => onResult({ ok: true, report }),
        (error: Error) => onResult({ ok: false, error }),
      );
    }, periodMs);
    this.timer.unref?.();
  }

  /** Stops the periodic reconcile. Deliberately does NOT remove any scheduler. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async close(): Promise<void> {
    this.stop();
    await this.reconciling?.catch(() => undefined);
    await Promise.allSettled([...this.queues.values()].map((q) => q.close()));
  }
}

function toNumber(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

/**
 * Removes the not-yet-started jobs a just-removed scheduler left behind (BullMQ's removeJobScheduler deletes only its
 * DELAYED next job; a job already moved to wait/prioritized would otherwise still run once). Best effort: a job that
 * starts meanwhile cannot be removed and simply runs (or is skipped by the consumer's enable check).
 */
async function removePendingJobsOf(queue: Queue, schedulerId: string): Promise<void> {
  const prefix = `repeat:${schedulerId}:`;
  for (const job of await queue.getJobs(['wait', 'paused', 'prioritized', 'delayed'])) {
    if (job && (job.repeatJobKey === schedulerId || String(job.id).startsWith(prefix))) await job.remove().catch(() => undefined);
  }
}

/**
 * Operator rollback helper (owner decision D5 = explicit command, never automatic): removes the Crewflow-owned
 * schedulers (and only those) from the scan queues. Pending scan jobs are inert without a bullmq-mode consumer (a job
 * scheduler only creates its next job when the current one starts), so this is housekeeping, not a correctness step.
 */
export async function removeCrewflowSchedulers(connection: Redis, prefix: string, queues: readonly ScanQueueName[]): Promise<string[]> {
  const removed: string[] = [];
  for (const name of queues) {
    const queue = new Queue(name, { connection, prefix }, ProducerRedisConnection);
    try {
      for (const existing of await queue.getJobSchedulers(0, -1, true)) {
        if (existing.key.startsWith(crewflowSchedulerPrefixOf(name))) {
          await queue.removeJobScheduler(existing.key);
          removed.push(existing.key);
        }
      }
    } finally {
      await queue.close();
    }
  }
  return removed;
}
