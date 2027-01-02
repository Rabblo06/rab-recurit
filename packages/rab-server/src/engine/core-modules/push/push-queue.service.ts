import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { FairPriorityAllocator, RedisFairPriorityAllocator } from '../../worker-shared/fair-queue';
import { enqueueRegisteredJob, registeredJob } from '../../worker-shared/queue-enqueue';
import { boundedPublish, closeQueueProducer, createQueueProducerConnection, ProducerRedisConnection } from '../../worker-shared/queue-producer-connection';
import { bullmqJobOptionsOf, OutboxJobOptions } from '../../worker-shared/queue-registry';

import { EnvironmentService } from '../environment/environment.service';
import { PUSH_QUEUE_JOB_NAME, PUSH_QUEUE_NAME, PushQueueJobData } from './push-queue.constants';
import { maskRedisSecrets, queueRedisUrlOf } from '../../worker-shared/redis-connection-profiles';

/**
 * D5: the same 5 attempts and 5 s exponential base, now with JITTER — each retry waits a random 50–100 % of its
 * exponential step (BullMQ 5.81 `backoff.jitter`), so the retries of many jobs that failed together (a provider or network
 * outage) do not all hit the provider again in the same second. D-Q1: read from the queue registry (values unchanged).
 */
export const PUSH_QUEUE_JOB_OPTIONS = Object.freeze(bullmqJobOptionsOf(PUSH_QUEUE_NAME) as OutboxJobOptions);

/**
 * API-process side of the queue — publish only, never consumes. Mirrors `EmailQueueService`
 * exactly, including the two-identity split: the BullMQ jobId changes across a recovery
 * republish (decoupling a new attempt from an old job's terminal state), while this delivery's
 * own stable identity (`push-delivery:<id>`) — used as the idempotency reference in logs/
 * diagnostics, FCM itself has no server-side dedup — never changes.
 */
@Injectable()
export class PushQueueService implements OnModuleDestroy {
  private readonly connection: Redis;
  private readonly queue: Queue<PushQueueJobData>;
  /** Recruit §9: this queue's fair tickets per organisation, on the same connection (fair-queue.ts). */
  private readonly fairness: FairPriorityAllocator;

  constructor(env: EnvironmentService) {
    // D5: fail fast (no offline queue, bounded commands) — a lost publish is safe, the outbox row is durable.
    this.connection = createQueueProducerConnection(queueRedisUrlOf(env));
    this.queue = new Queue<PushQueueJobData>(PUSH_QUEUE_NAME, { connection: this.connection }, ProducerRedisConnection);
    this.queue.on('error', () => undefined);
    const logger = new Logger(PushQueueService.name);
    this.fairness = new RedisFairPriorityAllocator(this.connection, (queue, reason) =>
      logger.warn(`fair ticket unavailable on ${queue}, published without a priority (FIFO): ${maskRedisSecrets(reason)}`),
    );
  }

  async publish(pushDeliveryId: string, organisationId: string): Promise<void> {
    await this.add(pushDeliveryId, organisationId, 0);
  }

  async republish(pushDeliveryId: string, organisationId: string, generation: number): Promise<void> {
    await this.add(pushDeliveryId, organisationId, generation);
  }

  /** D-Q1: the delivery row's own organisation as the declared tenant scope; validated before the bounded publish. */
  private async add(pushDeliveryId: string, organisationId: string, generation: number): Promise<void> {
    const data: PushQueueJobData = { pushDeliveryId, organisationId };
    const job = registeredJob(PUSH_QUEUE_NAME, PUSH_QUEUE_JOB_NAME, { kind: 'organisation', organisationId }, data, {
      jobId: `push-delivery.${pushDeliveryId}.attempt.${generation}`,
    });
    await boundedPublish(this.connection, 'push-delivery publish', () => enqueueRegisteredJob(this.queue, job, this.fairness));
  }

  async onModuleDestroy(): Promise<void> {
    await closeQueueProducer(this.queue, this.connection);
  }
}
