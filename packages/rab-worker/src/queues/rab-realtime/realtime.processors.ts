import { Inject, Optional } from '@nestjs/common';

import { OutboxDispatchWakeService } from '@rab/server/engine/worker-shared/dispatch-wake/outbox-dispatch-wake.service';
import { Process, Processor } from '../../core/scheduler/decorators';
import { SCAN_QUEUES } from '../../core/scheduler/queue-registry';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';
import { DEFAULT_RETRY_BACKOFF_SECONDS, runRealtimeOutboxPublishCycle } from './publish-outbox.job';

/**
 * Idle-quiet B1: a retried row is due DEFAULT_RETRY_BACKOFF_SECONDS after the DATABASE's now() (markRealtimeEventRetry sets
 * available_at), while the follow-up wake is timed on the Worker's clock. The margin absorbs a database-vs-Worker (or
 * replica-vs-replica) clock skew of up to 5 s, the same margin as the shift-statement follow-up wake: a wake that landed
 * before the row was due would claim nothing and leave it to the safety sweep.
 */
export const REALTIME_RETRY_WAKE_MARGIN_MS = 5_000;

/** When the follow-up wake for rows retried by a run that ended at `nowMs` (Worker clock) should land. */
export const realtimeRetryWakeAt = (nowMs: number): number => nowMs + DEFAULT_RETRY_BACKOFF_SECONDS * 1000 + REALTIME_RETRY_WAKE_MARGIN_MS;

/**
 * Thin adapter — the pre-migration main.ts loop body, verbatim (see rab-email/email.processors.ts). Stage 2 Redis
 * Pub/Sub distribution for the durable outbox (`core.realtime_event`), `runtimeDataSource` only (crewflow_app).
 */
@Processor(SCAN_QUEUES.realtime)
export class RealtimeScanProcessor {
  constructor(
    private readonly deps: WorkerDependencies,
    /** Idle-quiet B1: wakes this publisher again when a retried row is due (the old 2 s poll used to catch it). */
    @Optional() @Inject(OutboxDispatchWakeService) private readonly dispatchWake?: OutboxDispatchWakeService,
  ) {}

  @Process('realtime-outbox-publish')
  async realtimeOutboxPublish(): Promise<boolean> {
    const { runtimeDataSource, tenantContext, realtimePublish, environmentService, logger } = this.deps.get();
    // Phase A gating (defence in depth — the scheduler should not register this job at all when realtime is off): with
    // REALTIME_ENABLED=false no SSE client can be subscribed and the API writes no `core.realtime_event` rows, so the
    // cycle would only enumerate every organisation/workspace and claim nothing. Return idle BEFORE any SQL or Redis
    // call. Rows left `pending`/`processing` from before a flip to off are not touched; they are published (at most
    // `perScopeLimit` per scope per cycle, unchanged) once REALTIME_ENABLED is true again.
    if (!environmentService.get('REALTIME_ENABLED')) return false;
    const result = await runRealtimeOutboxPublishCycle(runtimeDataSource, tenantContext, realtimePublish, environmentService.get('NODE_ENV'));
    if (result.claimed || result.failed || result.lostLease) {
      // D-Q5a: `failed` can be non-zero with nothing claimed (a lease reclaim that exhausted max_attempts) — still logged.
      logger.log(`realtime outbox publish: claimed=${result.claimed} published=${result.published} invalid=${result.invalid} retried=${result.retried} failed=${result.failed} lostLease=${result.lostLease}`);
    }
    // Same retry and back-off as before (the row's available_at, set by markRealtimeEventRetry): only the trigger changed.
    if (result.retried) this.dispatchWake?.wakeAt('realtime', realtimeRetryWakeAt(Date.now()));
    return Boolean(result.claimed);
  }
}
