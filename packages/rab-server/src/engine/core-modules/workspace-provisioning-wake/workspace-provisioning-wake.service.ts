import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { EntityManager } from 'typeorm';

import { AfterCommitPublisher } from '../after-commit/after-commit-publisher';
import { EnvironmentService } from '../environment/environment.service';
import { enqueueRegisteredJob, RegisteredJob, registeredJob } from '../../worker-shared/queue-enqueue';
import { boundedPublish, closeQueueProducer, createQueueProducerConnection, ProducerRedisConnection } from '../../worker-shared/queue-producer-connection';
import {
  WORKSPACE_PROVISIONING_QUEUE_NAME,
  WORKSPACE_PROVISIONING_WAKE_DELAY_MS,
  WORKSPACE_PROVISIONING_WAKE_JOB_NAME,
  WorkspaceProvisioningWakeJobData,
  workspaceProvisioningWakeJobId,
} from '../../worker-shared/workspace-provisioning-wake.contract';

/** One wake per transaction is enough: the Worker's cycle builds every pending workspace, whatever the transaction wrote. */
export const WORKSPACE_PROVISIONING_WAKE_MAX_PER_TRANSACTION = 1;
/** Process-wide bound on wakes in flight (each also bounded by `boundedPublish`, 3 s). Beyond it the sweep delivers. */
export const WORKSPACE_PROVISIONING_WAKE_MAX_IN_FLIGHT = 16;

/**
 * Idle-quiet G: wakes the Worker's workspace provisioning cycle after the transaction that creates (or re-requests) a
 * workspace COMMITS, instead of the Worker polling for one every 5 s (engine/worker-shared/workspace-provisioning-wake.contract.ts).
 *
 * The wake is a HINT, never a record, and writes NOTHING to the database:
 *  - The durable event stays `core.manager_workspace.schema_status` (CREATING / FAILED), committed by the creating
 *    transaction itself.
 *  - Published only after the OUTERMOST commit; any rollback discards it (`AfterCommitPublisher`). Detached and bounded: the
 *    request never waits for Redis, and a failed or lost wake (Redis down, the in-flight bound) is logged by error name and
 *    changes nothing: the Worker's long safety sweep provisions the workspace.
 *  - Ids only, both server-derived: the organisation from the verified AuthContext, the workspace from the row the
 *    transaction wrote. Validated against the queue registry (organisation scope, the payload's organisationId equal to the
 *    scope's) before anything is registered; a refused job is logged and never reaches Redis or the caller.
 *  - The Worker re-reads and re-authorises: its cycle discovers every pending workspace itself through
 *    core.worker_list_pending_workspace_schemas, behind the unchanged identity, schema-compatibility and lock checks; the
 *    ids in the job select nothing.
 *
 * Consumer queues run in both scheduler modes, so (like the email producer) this always has its fail-fast producer
 * connection. API only: the Worker and the CLI never import this module; ManagerWorkspaceService takes it as @Optional.
 */
@Injectable()
export class WorkspaceProvisioningWakeService implements OnModuleDestroy {
  private readonly logger = new Logger('WorkspaceProvisioningWake');
  private readonly connection: Redis;
  private readonly queue: Queue<WorkspaceProvisioningWakeJobData>;
  private readonly publisher = new AfterCommitPublisher({
    maxPerTransaction: WORKSPACE_PROVISIONING_WAKE_MAX_PER_TRANSACTION,
    maxInFlight: WORKSPACE_PROVISIONING_WAKE_MAX_IN_FLIGHT,
    failureMessage: (name) => `workspace provisioning wake not published (${name}); the Worker's provisioning sweep picks the workspace up`,
    logger: this.logger,
  });

  constructor(env: EnvironmentService) {
    this.connection = createQueueProducerConnection(env.get('REDIS_URL'));
    this.queue = new Queue<WorkspaceProvisioningWakeJobData>(WORKSPACE_PROVISIONING_QUEUE_NAME, { connection: this.connection }, ProducerRedisConnection);
    this.queue.on('error', () => undefined);
  }

  /**
   * Wakes the Worker's provisioning cycle after `manager`'s outermost commit. True when registered (an open transaction,
   * under the bound). Never throws into the caller's transaction: a job the registry refuses is a programming error and is
   * logged by error name, not raised.
   */
  afterCommit(manager: EntityManager, ids: WorkspaceProvisioningWakeJobData, now: () => number = Date.now): boolean {
    let job: RegisteredJob<typeof WORKSPACE_PROVISIONING_QUEUE_NAME, WorkspaceProvisioningWakeJobData>;
    try {
      job = registeredJob(
        WORKSPACE_PROVISIONING_QUEUE_NAME,
        WORKSPACE_PROVISIONING_WAKE_JOB_NAME,
        { kind: 'organisation', organisationId: ids.organisationId },
        { organisationId: ids.organisationId, workspaceId: ids.workspaceId },
        { jobId: workspaceProvisioningWakeJobId(ids.workspaceId, now()), delayMs: WORKSPACE_PROVISIONING_WAKE_DELAY_MS },
      );
    } catch (error) {
      this.logger.warn(`workspace provisioning wake refused before Redis (${(error as Error)?.name ?? 'Error'}); the Worker's provisioning sweep picks the workspace up`);
      return false;
    }
    return this.publisher.defer(manager, async () => {
      await boundedPublish(this.connection, 'workspace provisioning wake', () => enqueueRegisteredJob(this.queue, job));
    });
  }

  /** Wakes currently in flight (tests / diagnostics). */
  get inFlightCount(): number {
    return this.publisher.inFlightCount;
  }

  async onModuleDestroy(): Promise<void> {
    await closeQueueProducer(this.queue, this.connection);
  }
}
