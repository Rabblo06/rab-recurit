import { Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Job } from 'bullmq';

import { AI_AGENT_RUN_JOB_NAME, AI_JOB_NAME_FOR_KIND, AI_TITLE_JOB_NAME, AiJobKind } from '@rab/server/engine/worker-shared/ai-jobs.contract';
import { AI_TURN_JOB_NAME } from '@rab/server/engine/worker-shared/ai-queue.constants';
import { AiRetentionService } from '@rab/server/modules/ai/services/ai-retention.service';
import { AiStaleTurnSweepService } from '@rab/server/modules/ai/services/ai-stale-turn-sweep.service';
import { AiTitleService } from '@rab/server/modules/ai/services/ai-title.service';
import { AiTurnRunnerService } from '@rab/server/modules/ai/services/ai-turn-runner.service';
import { isNotYetRoutableWorkspace } from '../../core/database/workspace-routing';
import { CycleContext } from '../../core/runtime/worker-runtime';
import { Process, Processor } from '../../core/scheduler/decorators';
import { CONSUMER_QUEUES, SCAN_QUEUES } from '../../core/scheduler/queue-registry';
import { WorkerDependencies } from '../../core/scheduler/worker-dependencies';
import {
  auditShipPurgeEnabled,
  DAILY_RETENTION_CAPPED_STAT,
  formatCappedStreaks,
  nextCappedStreaks,
  parseCappedStreaks,
  reportDailyRetentionResult,
  resolveDailyRetentionConfig,
  runDailyRetentionCycle,
  warnPersistentlyCapped,
  warnRetiredRetentionEnvVars,
} from '../rab-maintenance/daily-retention.job';
import { readWorkerStat } from '../rab-maintenance/maintenance.processors';
import { parseRetentionOverride, resolvePersonalDataRetentionConfig } from '../rab-maintenance/personal-data-retention.job';

/** The kind a job's data claims: a Phase 1 v1 payload is a `turn`; null = unknown / malformed. */
export function aiJobKind(data: unknown): AiJobKind | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { v?: unknown; kind?: unknown };
  if (d.v === 1) return 'turn';
  if (d.v !== 2) return null;
  return d.kind === 'turn' || d.kind === 'title' || d.kind === 'resume' || d.kind === 'agent-run' ? d.kind : null;
}

/**
 * The `rab-ai` consumer (legacy `bull` prefix, concurrency 4). Every job on the queue reaches this one handler, which
 * dispatches on the BullMQ job NAME and refuses a job whose data `kind` does not belong to that name
 * (`AI_JOB_NAME_FOR_KIND`, fail closed):
 *   `ai-turn`  kind `turn` (or a Phase 1 v1 payload)  → the shared `AiTurnRunnerService` step loop
 *   `ai-title` kind `title`                          → `AiTitleService`
 *   `ai-turn`  kind `resume` (5b: the continuation after a decided proposal) → the same step loop (the turn row carries
 *              the references; the job's ids are lookup inputs only)
 *   `ai-agent-run` (Phase 6b, EX-3 not approved) → REFUSED: not supported yet, nothing read.
 * The payload is IDs only; the services re-read every row under RLS and rebuild authority from PostgreSQL. Never throws
 * for an expected outcome (a refused/failed turn is FINALISED, not retried — attempts: 1); `deferred` is a normal result
 * (the job completes; the successor's delayed job carries on).
 */
@Processor(CONSUMER_QUEUES.ai.name)
export class AiTurnConsumer {
  constructor(
    private readonly runner: AiTurnRunnerService,
    private readonly titles: AiTitleService,
  ) {}

  @Process(CONSUMER_QUEUES.ai.jobName)
  async turn(job: Job<unknown>): Promise<string> {
    const kind = aiJobKind(job.data);
    if (job.name === AI_AGENT_RUN_JOB_NAME || kind === 'agent-run') return 'refused';
    if (!kind || AI_JOB_NAME_FOR_KIND[kind] !== job.name) return 'skipped';
    try {
      if (job.name === AI_TURN_JOB_NAME) return await this.runner.run(job.data as Parameters<AiTurnRunnerService['run']>[0]);
      if (job.name === AI_TITLE_JOB_NAME) return await this.titles.run(job.data);
    } catch (error) {
      // Part C1 (HWS routing on by default outside production): a job naming a workspace with no READY schema — forged ids,
      // or a workspace mid-creation — is refused by routing before anything is read (registry-missing / not-ready). That is
      // the same outcome as a turn the RLS-bound claim cannot find with routing off: skipped, nothing read or written (a
      // real queued turn is finalised by the stale-turn sweep). The integrity refusals (name-mismatch, unsupported-version,
      // missing-context) still fail the job loudly (isNotYetRoutableWorkspace, the Worker's one policy for this).
      if (isNotYetRoutableWorkspace(error)) return 'skipped';
      throw error;
    }
    return 'skipped';
  }
}

/**
 * Maintenance-queue scans that need an AI service: the AI stale-turn sweep and, since idle-quiet E, the ONE daily retention
 * job (queues/rab-maintenance/daily-retention.job.ts), whose AI step needs AiRetentionService. The daily job lives on this
 * class because this file already holds the Worker's AiRetentionService import (import-boundary ratchet: no new
 * rab-server import edge anywhere else).
 */
@Processor(SCAN_QUEUES.maintenance)
export class AiMaintenanceProcessor implements OnModuleInit {
  constructor(
    private readonly deps: WorkerDependencies,
    private readonly retention: AiRetentionService,
    // Phase D-Q2. Always provided by AiWorkerCoreModule in the Worker graph; optional so existing unit constructions
    // keep compiling (absent ⇒ the sweep does nothing).
    @Optional() private readonly staleTurns?: AiStaleTurnSweepService,
    // Idle-quiet E review: reads the daily retention job's capped-streak stat. Optional (unit constructions: no read).
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /** Idle-quiet E review: at Worker boot, one warning naming any retired retention interval setting that is still set. */
  onModuleInit(): void {
    warnRetiredRetentionEnvVars(process.env, new Logger('DailyRetention'));
  }

  /**
   * Phase D-Q2 (AI_STALE_TURN_SWEEP, default false ⇒ not scheduled; `false` here too as defence in depth): finalises AI
   * turns stuck `queued` past AI_STALE_TURN_THRESHOLD_MINUTES (their BullMQ job was lost) as failed AI_WORKER_INTERRUPTED.
   * Never re-runs or requeues. Runtime connection (RLS), per-user tenant context, compare-and-set per turn — safe with
   * several replicas without a lock (the CAS lets exactly one finalise each turn).
   */
  @Process('ai-stale-turn-sweep')
  async aiStaleTurnSweep(): Promise<boolean> {
    if (!this.staleTurns) return false;
    const { runtimeDataSource, logger } = this.deps.get();
    const r = await this.staleTurns.runCycle(runtimeDataSource);
    if (!r.ran) return false;
    if (r.finalised > 0 || r.skipped > 0) {
      logger.log(`ai stale-turn sweep: workspaces=${r.workspaces} users=${r.users} candidates=${r.candidates} finalised=${r.finalised} skipped=${r.skipped}`);
    }
    return r.finalised > 0;
  }

  /**
   * Idle-quiet E: the daily retention job — token cleanup, terminal outbox retention (OUTBOX_RETENTION_ENABLED / _MODE) and
   * AI retention (AI_RETENTION_MODE), one step after the other, each through its reviewed definer functions. Logs the count
   * per data type; a failed step is reported after every step has run (the cycle then fails). See daily-retention.job.ts.
   */
  @Process('daily-retention')
  async dailyRetention(ctx: CycleContext): Promise<void> {
    const { runtimeDataSource, directDataSource, tenantContext, environmentService: env, logger } = this.deps.get();
    // #432 O5 (a): the audit-ship outbox purge step runs only when the security audit sink is `none` (no destination).
    // Phase D-1 N1-N4: the three *_RETENTION_MODE steps (default off) and the owner's one-day 10 % guard override, read raw
    // from the process environment (a malformed override is ignored with a warning, never a boot failure).
    const retentionOverride = parseRetentionOverride(process.env);
    if (retentionOverride.warning) logger.warn(`daily retention: ${retentionOverride.warning}`);
    const config = {
      ...resolveDailyRetentionConfig({ get: (key: string) => env.get(key as never) }),
      auditShipPurge: auditShipPurgeEnabled(process.env),
      personalData: resolvePersonalDataRetentionConfig({ get: (key: string) => env.get(key as never) }),
      retentionOverride,
    };
    const result = await runDailyRetentionCycle({ runtimeDataSource, lockDataSource: directDataSource, tenantContext, aiRetention: this.retention }, config);
    // A step that stops at its cap run after run is not draining its backlog: count consecutive capped runs per step in the
    // cluster-wide stats hash and warn from DAILY_RETENTION_CAPPED_WARN_RUNS on. Best effort: an unreadable stat restarts at 0.
    const previous = parseCappedStreaks(await readWorkerStat(this.moduleRef, DAILY_RETENTION_CAPPED_STAT).catch(() => null));
    const streaks = nextCappedStreaks(previous, result);
    ctx.setStat(DAILY_RETENTION_CAPPED_STAT, formatCappedStreaks(streaks));
    warnPersistentlyCapped(streaks, logger);
    const total = reportDailyRetentionResult(result, logger);
    ctx.setStat('lastDailyRetentionRows', total);
  }
}
