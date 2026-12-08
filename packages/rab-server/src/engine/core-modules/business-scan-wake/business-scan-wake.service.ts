import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { EntityManager } from 'typeorm';

import { AfterCommitPublisher } from '../after-commit/after-commit-publisher';
import { EnvironmentService } from '../environment/environment.service';
import { scanJobTemplate } from '../../worker-shared/queue-enqueue';
import { boundedPublish, closeQueueProducer, createQueueProducerConnection, ProducerRedisConnection } from '../../worker-shared/queue-producer-connection';
import { JobNameOf, resolveScanPrefix, SCAN_JOB_DATA, ScanQueueName } from '../../worker-shared/queue-registry';
import {
  BusinessScanPlanner,
  BusinessScanPlanningSettings,
  nextPlannedRunAt,
  PLAN_BUCKET_MS,
  PLANNED_SCAN_JOBS,
  plannedJobId,
  plannedScanJob,
  PlannedScanJob,
  PlannedScanJobName,
  resolveBusinessScanPlanning,
  RunPlanInput,
  scansWokenBy,
  wakeRunAt,
} from '../../worker-shared/business-scan-planning.contract';
import { registerBusinessScanWaker, unregisterBusinessScanWaker } from './business-scan-wake-hook';

/**
 * The id bucket of a plan for `runAtMs`, made at `nowMs`: the due-time bucket, but always AFTER the bucket of `nowMs`. The
 * run that is planning was itself due at or before now, so its own (completed jobs are kept 1 h) id can never be reused
 * by the plan it makes — otherwise a second due time a few seconds after the first would be swallowed as a duplicate and
 * wait for the fallback tick.
 */
export function planBucketOf(runAtMs: number, nowMs: number): number {
  return Math.max(Math.ceil(runAtMs / PLAN_BUCKET_MS), Math.ceil(nowMs / PLAN_BUCKET_MS) + 1);
}

/** One wake task per transaction is enough (it wakes every scan the transaction's actions feed). */
export const BUSINESS_SCAN_WAKE_MAX_PER_TRANSACTION = 1;
/** Process-wide bound on adds in flight (each also bounded by `boundedPublish`, 3 s). Beyond it the fallback tick covers. */
export const BUSINESS_SCAN_WAKE_MAX_IN_FLIGHT = 32;

/**
 * Idle-quiet B2 producer of planned and write-triggered runs of the business scans (business-scan-planning.contract.ts).
 * Used by the API (wake after a committed write, through AuditService.record's hook) and by the Worker (wake from its own
 * writes through the same hook, and the processors' `planAfterRun`).
 *
 * Every add is the scan's OWN job: the queue registry's scan template (system scope, a registered scan job name, the
 * metadata-only payload `{ v: 1 }`, the scan job options) plus a delay and a deterministic job id, so no organisation,
 * record or user id ever reaches Redis and nothing new runs — the Worker's unchanged processor, overlap guard and scan
 * lock handle it exactly like a scheduler tick. The deterministic id (`crewflow-<plan|wake>.<jobName>.<bucket>`) makes
 * several plans for the same time ONE job.
 *
 * Planning off (interval mode, combined shift scans, WORKER_BUSINESS_SCAN_PLANNING=off): no Redis connection, no Queue,
 * no hook, every call returns false — exactly the pre-B2 behaviour. A failed add is logged by error name and swallowed:
 * the fallback scheduler tick still runs the scan.
 */
@Injectable()
export class BusinessScanWakeService implements OnModuleDestroy, BusinessScanPlanner {
  private readonly logger = new Logger('BusinessScanWake');
  readonly settings: BusinessScanPlanningSettings;
  private readonly connection: Redis | null = null;
  private readonly queues = new Map<ScanQueueName, Queue>();
  private readonly retryMs = new Map<PlannedScanJobName, number>();
  /** Actions registered per open transaction (wakes are coalesced into one task per transaction). */
  private readonly pendingActions = new WeakMap<object, Set<string>>();
  private readonly publisher = new AfterCommitPublisher({
    maxPerTransaction: BUSINESS_SCAN_WAKE_MAX_PER_TRANSACTION,
    maxInFlight: BUSINESS_SCAN_WAKE_MAX_IN_FLIGHT,
    failureMessage: (name) => `business scan wake not published (${name}); the fallback tick runs the scan`,
    logger: this.logger,
  });
  private readonly waker = { afterCommit: (manager: EntityManager, action: string) => this.afterCommit(manager, action) };

  constructor(env: EnvironmentService) {
    const get = (key: string) => env.get(key as never) as unknown;
    this.settings = resolveBusinessScanPlanning({ get });
    if (!this.settings.enabled) return;
    for (const job of PLANNED_SCAN_JOBS) {
      const seconds = Number(get(job.retryKey));
      if (!Number.isInteger(seconds) || seconds <= 0) throw new Error(`${job.retryKey} must be a positive integer`);
      this.retryMs.set(job.jobName, seconds * 1000);
    }
    const prefix = resolveScanPrefix(String(get('NODE_ENV') ?? 'development'), get('BULLMQ_PREFIX') as string | undefined);
    this.connection = createQueueProducerConnection(String(get('REDIS_URL')));
    for (const queueName of new Set(PLANNED_SCAN_JOBS.map((j) => j.queue))) {
      const queue = new Queue(queueName, { connection: this.connection, prefix }, ProducerRedisConnection);
      queue.on('error', () => undefined);
      this.queues.set(queueName, queue);
    }
    registerBusinessScanWaker(this.waker);
  }

  get enabled(): boolean {
    return this.connection !== null;
  }

  get fallbackMs(): number {
    return this.settings.fallbackSeconds * 1000;
  }

  /** The pre-B2 cadence of `jobName` (its existing WORKER_<JOB>_INTERVAL_SECONDS), in ms. */
  retryIntervalMs(jobName: PlannedScanJobName): number {
    const ms = this.retryMs.get(jobName);
    if (ms === undefined) throw new Error(`${jobName} is not a planned scan`);
    return ms;
  }

  /**
   * Registers a wake of every scan `action` feeds, after `manager`'s outermost commit (one task per transaction, however
   * many actions it audits). Outside an open transaction (the write already committed) the wake is published at once.
   * True when registered. Never throws.
   */
  afterCommit(manager: EntityManager, action: string): boolean {
    if (!this.enabled || scansWokenBy(action).length === 0) return false;
    const runner = manager.queryRunner as object | undefined;
    const open = Boolean(runner && !(runner as { isReleased?: boolean }).isReleased && (runner as { isTransactionActive?: boolean }).isTransactionActive);
    if (!open) {
      void this.wakeNow([action]).catch(() => undefined);
      return true;
    }
    // A task already held for THIS transaction: add the action to it (a reused QueryRunner whose earlier transaction
    // committed or rolled back holds nothing, so it gets a fresh task).
    const actions = this.publisher.heldFor(runner as never) > 0 ? this.pendingActions.get(runner!) : undefined;
    if (actions) {
      actions.add(action);
      return true;
    }
    const fresh = new Set([action]);
    if (!this.publisher.defer(manager, () => this.wakeNow([...fresh]))) return false;
    this.pendingActions.set(runner!, fresh);
    return true;
  }

  /**
   * Adds, for every scan the actions feed, one run at the end of the current pre-B2-interval bucket (id
   * `crewflow-wake.<jobName>.<bucket>`): a write is seen no later than the pre-B2 tick would have seen it, and writes in
   * the same bucket share one run. Resolves when every add settled; rejects with the first failure (logged by the caller).
   */
  async wakeNow(actions: readonly string[], nowMs: number = Date.now()): Promise<void> {
    if (!this.enabled) return;
    const jobs = new Set<PlannedScanJobName>(actions.flatMap((a) => scansWokenBy(a)));
    const results = await Promise.allSettled(
      [...jobs].map((jobName) => {
        const windowMs = this.retryIntervalMs(jobName);
        const runAt = wakeRunAt(nowMs, windowMs);
        return this.add(plannedScanJob(jobName)!, 'wake', Math.ceil(runAt / windowMs), runAt - nowMs);
      }),
    );
    const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failure) throw failure.reason;
  }

  /**
   * Worker: after a run of `jobName`, plans its next run from the run's outcome (contract `nextPlannedRunAt`). Returns the
   * planned epoch ms, or null (nothing planned: the fallback tick covers it, or planning is off). Never throws: a failed
   * add is logged and the fallback tick runs the scan.
   */
  async planAfterRun(jobName: PlannedScanJobName, input: RunPlanInput, nowMs: number = Date.now()): Promise<number | null> {
    if (!this.enabled) return null;
    const runAt = nextPlannedRunAt(nowMs, input, this.retryIntervalMs(jobName), this.fallbackMs);
    if (runAt === null) return null;
    try {
      await this.add(plannedScanJob(jobName)!, 'plan', planBucketOf(runAt, nowMs), Math.max(0, runAt - nowMs));
      return runAt;
    } catch (error) {
      this.logger.warn(`business scan ${jobName}: next run not planned (${(error as Error)?.name ?? 'Error'}); the fallback tick runs it`);
      return null;
    }
  }

  private async add(job: PlannedScanJob, kind: 'plan' | 'wake', bucket: number, delayMs: number): Promise<void> {
    const queue = this.queues.get(job.queue)!;
    // Validated against the queue registry before Redis: system scope, a registered scan job name, metadata-only payload.
    const template = scanJobTemplate(job.queue, job.jobName as JobNameOf<typeof job.queue>, { kind: 'system' }, { ...SCAN_JOB_DATA });
    await boundedPublish(this.connection!, `business scan ${kind}`, () =>
      queue.add(template.name, template.data, { ...template.opts, jobId: plannedJobId(kind, job.jobName, bucket), delay: Math.max(0, Math.round(delayMs)) }),
    );
  }

  async onModuleDestroy(): Promise<void> {
    unregisterBusinessScanWaker(this.waker);
    if (!this.connection) return;
    const connection = this.connection;
    const queues = [...this.queues.values()];
    await Promise.all(queues.map((q) => q.close().catch(() => undefined)));
    await closeQueueProducer({ close: async () => undefined }, connection);
  }
}
