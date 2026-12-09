import { Job, UnrecoverableError } from 'bullmq';

import { parseWorkspaceProvisioningWake } from '@rab/server/engine/worker-shared/workspace-provisioning-wake.contract';
import { Process, Processor } from '../../core/scheduler/decorators';
import { CONSUMER_QUEUES } from '../../core/scheduler/queue-registry';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';

/**
 * Idle-quiet G: the `crewflow-workspace-provisioning` consumer (legacy `bull` prefix, concurrency 1, created in every
 * Worker). The API publishes one job after the commit that creates or re-requests a workspace
 * (engine/worker-shared/workspace-provisioning-wake.contract.ts).
 *
 * The job is a HINT: the handler checks the payload's shape (exactly organisationId + workspaceId, both UUIDs; anything else
 * fails closed, never runs) and WAKES the in-process provisioning cycle (workspace-provisioning.loops.ts). It never builds
 * the workspace the payload names and passes neither id on: the cycle re-reads every pending workspace through
 * core.worker_list_pending_workspace_schemas, behind its unchanged identity re-check, schema-compatibility check and bounded
 * advisory lock. So a forged or replayed job can at most cause one more cycle that finds nothing. The job completes as soon
 * as the cycle is woken; the cycle's own outcome is the provisioning runtime's (stats `lastWorkspaceProvisioningAt` /
 * `workspaceProvisioningFailures`), and a lost wake is the safety sweep's.
 */
@Processor(CONSUMER_QUEUES.workspaceProvisioning.name)
export class WorkspaceProvisioningWakeConsumer {
  constructor(private readonly deps: WorkerDependencies) {}

  @Process(CONSUMER_QUEUES.workspaceProvisioning.jobName)
  async wake(job: Job<unknown>): Promise<{ outcome: 'woken' | 'not-ready' }> {
    if (!parseWorkspaceProvisioningWake(job.data)) {
      throw new UnrecoverableError('workspace provisioning wake refused: the payload is not { organisationId, workspaceId } (failed closed, not run)');
    }
    const target = this.deps.get().workspaceProvisioningWake;
    if (!target) return { outcome: 'not-ready' }; // before the loops exist (impossible in main.ts's order): the start-up cycle covers it
    target.wake();
    return { outcome: 'woken' };
  }
}
