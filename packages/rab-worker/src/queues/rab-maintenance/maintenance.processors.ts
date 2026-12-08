import { ModuleRef } from '@nestjs/core';

import { ThrottlerRedisClientProvider } from '@rab/server/engine/core-modules/throttler/throttler-redis-client.provider';
import { WORKER_STATS_KEY } from '@rab/server/engine/worker-shared/heartbeat.constants';

import { Process, Processor } from '../../core/scheduler/decorators';
import { SCAN_QUEUES } from '../../core/scheduler/queue-registry';
import { SCAN_JOBS } from '../../core/scheduler/scan-jobs';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';
import { resolveInviteAutoDeleteEnabled, runAccountInviteCleanupCycle } from './account-invite-cleanup.job';
import { runLoginHandoffCleanupCycle } from './login-handoff-cleanup.job';
import { checkRecentStorageCleanup, runStorageCleanupCycle } from './storage-cleanup.job';
import { defaultProvisioningHealthSinks, runWorkspaceProvisioningHealthCycle } from './workspace-provisioning-health.job';

/**
 * One field of the cluster-wide Worker stats hash (`rab:worker:stats`), read through the bounded API Redis client; null
 * without a ModuleRef (unit constructions). Shared with the daily retention job (its capped-streak stat), so that reader
 * adds no rab-server import edge of its own.
 */
export async function readWorkerStat(moduleRef: ModuleRef | undefined, field: string): Promise<string | null> {
  if (!moduleRef) return null;
  const redis = moduleRef.get(ThrottlerRedisClientProvider, { strict: false }).client;
  return redis.hget(WORKER_STATS_KEY, field);
}

/**
 * Thin adapters — the pre-migration main.ts loop bodies, verbatim (see rab-email/email.processors.ts). The enable switch
 * LOGIN_HANDOFF_CLEANUP_ENABLED stays inside the cycle exactly as before: a disabled cycle does no work and returns
 * `false`, so it is never stamped as a successful run in either scheduler mode. Idle-quiet E: token cleanup and outbox
 * retention are no longer scans of their own — they are steps of the daily retention job (`daily-retention`, handled by
 * rab-ai/ai.processors.ts AiMaintenanceProcessor because its AI step needs AiRetentionService).
 */
@Processor(SCAN_QUEUES.maintenance)
export class MaintenanceScanProcessor {
  constructor(
    private readonly deps: WorkerDependencies,
    // Phase A (storage): only used by storageCleanup() to read the persisted success stamp. Optional so unit tests that
    // construct the processor by hand keep the historical behaviour (no stamp read → always runs).
    private readonly moduleRef?: ModuleRef,
  ) {}

  // Phase D wave 2 retention gate: WORKER_INVITE_AUTO_DELETE_ENABLED (default false — validated by the server environment
  // config and re-checked by resolveInviteAutoDeleteEnabled, the same accessor path as WORKER_CLAIM_MODE). OFF ⇒ the
  // cycle returns before touching the database (D-1): no invite expired, no account deleted, on any login.
  @Process('account-invite-cleanup')
  async accountInviteCleanup(): Promise<void> {
    const { runtimeDataSource, environmentService, logger } = this.deps.get();
    const autoDeleteEnabled = resolveInviteAutoDeleteEnabled({ get: (key: string) => environmentService.get(key as never) });
    const result = await runAccountInviteCleanupCycle(runtimeDataSource, { autoDeleteEnabled });
    if (result.expired || result.deleted || result.retained) {
      logger.log(`account-invite cleanup: expired=${result.expired} deleted=${result.deleted} retained=${result.retained}`);
    }
  }

  // Wave 4/5 (DB5 contract §2, MFA-lane request): single-use cross-host login handoffs, purged 1 h past expiry/consumption
  // through DB5's core.login_handoff_cleanup. ON by default (security tokens, not records); own loop + stat keys, session
  // advisory lock (one replica per cycle), interval LOGIN_HANDOFF_CLEANUP_INTERVAL_MINUTES. See login-handoff-cleanup.job.ts.
  @Process('login-handoff-cleanup')
  async loginHandoffCleanup(): Promise<boolean> {
    const { runtimeDataSource, directDataSource, environmentService, logger } = this.deps.get();
    const result = await runLoginHandoffCleanupCycle(runtimeDataSource, directDataSource, { enabled: environmentService.get('LOGIN_HANDOFF_CLEANUP_ENABLED') });
    if (result.ran && result.rowsDeleted) logger.log(`login handoff cleanup: deleted=${result.rowsDeleted} batches=${result.batches}`);
    return result.ran;
  }

  // Phase A (storage): returns `false` (never stamped as a successful run) when the cycle is skipped — because a storage
  // cleanup already succeeded less than STORAGE_CLEANUP_MIN_SPACING_MINUTES ago (e.g. a Worker restart or a second
  // interval-mode replica), or because another replica / CLI run holds the reconciliation lock. See storage-cleanup.job.ts.
  @Process('storage-cleanup')
  async storageCleanup(): Promise<boolean> {
    const { storageReconcileCommand, environmentService, logger } = this.deps.get();
    if (this.moduleRef) {
      const spacingMs = environmentService.get('STORAGE_CLEANUP_MIN_SPACING_MINUTES') * 60_000;
      const recent = await checkRecentStorageCleanup(() => this.readStorageCleanupStamp(), spacingMs);
      if (recent.recent) {
        logger.log(`storage cleanup: skipped — last successful run finished ${Math.round(recent.ageMs / 60_000)} min ago (< ${spacingMs / 60_000} min)`);
        return false;
      }
    }
    const result = await runStorageCleanupCycle(storageReconcileCommand, environmentService.get('STORAGE_CLEANUP_PURGE_DELETED_IMAGES_AFTER_DAYS'));
    if (result.ran === false) {
      logger.log('storage cleanup: skipped — another replica or an operator run holds the storage reconciliation lock');
      return false;
    }
    logger.log(`storage cleanup: checked=${result.checkedRows} integrityProblems=${result.integrityProblems} orphans=${result.orphans} actions=${result.actionsTaken}`);
    return true;
  }

  /** The persisted cluster-wide success stamp (`lastStorageCleanupAt` in the Worker stats hash) via the bounded API Redis client. */
  private async readStorageCleanupStamp(): Promise<string | null> {
    const field = SCAN_JOBS.find((def) => def.jobName === 'storage-cleanup')?.statKeys.lastRunAt;
    if (!field) return null;
    return readWorkerStat(this.moduleRef, field);
  }

  // Phase B P8 (E6, owner decision C): read-only daily stuck-workspace alert. Counts only; Sentry warning (when SENTRY_DSN is
  // set) + warn line when either count is above zero. Throws (failure counter) if the counts-only definer is missing.
  @Process('workspace-provisioning-health')
  async workspaceProvisioningHealth(): Promise<void> {
    const { runtimeDataSource, logger } = this.deps.get();
    const result = await runWorkspaceProvisioningHealthCycle(runtimeDataSource, defaultProvisioningHealthSinks(logger));
    if (!result.alerted) logger.log('workspace provisioning health: no workspace CREATING for more than 10 minutes, none FAILED');
  }
}
