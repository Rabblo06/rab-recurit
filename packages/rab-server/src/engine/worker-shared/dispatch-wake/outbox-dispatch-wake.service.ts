import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { EntityManager } from 'typeorm';

import { AfterCommitPublisher } from '../../core-modules/after-commit/after-commit-publisher';
import { EnvironmentService } from '../../core-modules/environment/environment.service';
import { boundedPublish, closeQueueProducer, createQueueProducerConnection, ProducerRedisConnection } from '../queue-producer-connection';
import { resolveScanPrefix, ScanQueueName } from '../queue-registry';
import { OutboxDispatchTarget, OutboxDispatchWakeJob, outboxDispatchWakeJob, outboxDispatchWakeLaterJob } from './outbox-dispatch-wake';
import { queueRedisUrlOf } from '../redis-connection-profiles';

/** One wake per outbox per transaction is enough: the dispatcher sweeps every due row, whatever the transaction wrote. */
export const OUTBOX_DISPATCH_WAKE_MAX_PER_TRANSACTION = 1;
/** Process-wide bound on wakes in flight (each also bounded by `boundedPublish`, 3 s). Beyond it the safety sweep delivers. */
export const OUTBOX_DISPATCH_WAKE_MAX_IN_FLIGHT = 64;

/**
 * Idle-quiet B1: wakes an outbox dispatcher AFTER the transaction that wrote its row COMMITS (email_outbox, push_delivery,
 * realtime_event, report_export; the payroll statement keeps its own ShiftStatementWakeService, built on the same job).
 * Used by the API and the Worker alike (a notification written by a Worker job wakes the email dispatcher the same way).
 *
 * Rules (the same as the statement wake / notify fast publish, `AfterCommitPublisher`):
 *  - NEVER inside the transaction. Inside an open transaction the wake is registered on its QueryRunner and fired only by
 *    the OUTERMOST commit; ANY rollback discards it, so a rolled-back write never wakes anything. A row written outside a
 *    transaction is already committed, so the wake is added at once.
 *  - A HINT, never a record: it writes nothing to the database. The row stays the truth; a crash between commit and
 *    enqueue, a Redis outage or a dropped wake only leaves the row for the dispatcher's long safety sweep.
 *  - Ids only — in fact none: the job is the scan queue's metadata-only `{ v: 1 }` (outbox-dispatch-wake.ts).
 *  - Detached and bounded: the caller never waits for Redis; a failure is logged by error name and swallowed.
 *  - Only with `WORKER_SCHEDULER=bullmq` (production's default): in interval mode nothing consumes the scan queues, so this
 *    opens no Redis connection and every call is a no-op (interval mode keeps the old short polls, scheduler-plan.ts).
 *    The Redis connection is opened lazily, on the first wake.
 */
@Injectable()
export class OutboxDispatchWakeService implements OnModuleDestroy {
  private readonly logger = new Logger('OutboxDispatchWake');
  private readonly prefix: string | null = null;
  private readonly redisUrl: string | null = null;
  private connection: Redis | null = null;
  private readonly queues = new Map<ScanQueueName, Queue>();
  private readonly publishers = new Map<OutboxDispatchTarget, AfterCommitPublisher>();
  private inFlight = 0;

  constructor(env: EnvironmentService) {
    if (env.get('WORKER_SCHEDULER') !== 'bullmq') return;
    this.prefix = resolveScanPrefix(String(env.get('NODE_ENV') ?? 'development'), env.get('BULLMQ_PREFIX'));
    this.redisUrl = queueRedisUrlOf(env);
  }

  /** True when this process publishes wakes (bullmq scheduler mode). */
  get enabled(): boolean {
    return this.prefix !== null;
  }

  /**
   * Wakes `target`'s dispatcher after `manager`'s outermost commit (or now, when `manager` has no open transaction — the row
   * is then already committed). True when a wake was registered or started. Never throws into the caller.
   */
  afterCommit(manager: EntityManager, target: OutboxDispatchTarget): boolean {
    if (!this.enabled) return false;
    const runner = manager.queryRunner;
    if (!runner || runner.isReleased || !runner.isTransactionActive) {
      this.wakeNow(target);
      return true;
    }
    return this.publisherOf(target).defer(manager, () => this.publish(outboxDispatchWakeJob(target)));
  }

  /** Wakes `target`'s dispatcher now (a caller that already committed — e.g. the Worker after a full batch). Detached. */
  wakeNow(target: OutboxDispatchTarget): void {
    if (!this.enabled) return;
    this.detached(() => this.publish(outboxDispatchWakeJob(target)));
  }

  /** Wakes `target`'s dispatcher at `dueAtMs` (a known retry / expiry time the old short poll used to catch). Detached. */
  wakeAt(target: OutboxDispatchTarget, dueAtMs: number): void {
    if (!this.enabled) return;
    this.detached(() => this.publish(outboxDispatchWakeLaterJob(target, dueAtMs)));
  }

  /** Wakes currently in flight (tests / diagnostics). */
  get inFlightCount(): number {
    let held = this.inFlight;
    for (const publisher of this.publishers.values()) held += publisher.inFlightCount;
    return held;
  }

  async onModuleDestroy(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    await Promise.all([...this.queues.values()].map((queue) => closeQueueProducer(queue, connection)));
    this.queues.clear();
    this.connection = null;
  }

  private publisherOf(target: OutboxDispatchTarget): AfterCommitPublisher {
    let publisher = this.publishers.get(target);
    if (!publisher) {
      publisher = new AfterCommitPublisher({
        maxPerTransaction: OUTBOX_DISPATCH_WAKE_MAX_PER_TRANSACTION,
        maxInFlight: OUTBOX_DISPATCH_WAKE_MAX_IN_FLIGHT,
        failureMessage: (name) => `${target} dispatcher wake not published (${name}); the safety sweep delivers it`,
        logger: this.logger,
      });
      this.publishers.set(target, publisher);
    }
    return publisher;
  }

  private detached(task: () => Promise<void>): void {
    if (this.inFlight >= OUTBOX_DISPATCH_WAKE_MAX_IN_FLIGHT) return;
    this.inFlight++;
    void task()
      .catch((error: unknown) => this.logger.warn(`dispatcher wake not published (${(error as Error)?.name ?? 'Error'}); the safety sweep delivers it`))
      .finally(() => {
        this.inFlight--;
      });
  }

  private queueOf(name: ScanQueueName): { queue: Queue; connection: Redis } {
    this.connection ??= createQueueProducerConnection(this.redisUrl!);
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.connection, prefix: this.prefix! }, ProducerRedisConnection);
      queue.on('error', () => undefined);
      this.queues.set(name, queue);
    }
    return { queue, connection: this.connection };
  }

  private async publish(job: OutboxDispatchWakeJob): Promise<void> {
    const { queue, connection } = this.queueOf(job.queue);
    await boundedPublish(connection, `${job.name} wake`, () => queue.add(job.name, job.data, job.opts));
  }
}
