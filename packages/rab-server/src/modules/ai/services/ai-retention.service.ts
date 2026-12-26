import { AI_USAGE_RETENTION_DAYS } from '@rab/shared';
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { organisationIds } from '../../../engine/worker-shared/maintenance-catalogue';
import { AI_RETENTION_BATCH_SIZE, AI_RETENTION_MAX_BATCHES_PER_ORG } from '../constants/ai.constants';
import { AiConfigService } from './ai-config.service';

export interface AiRetentionResult {
  ran: boolean;
  mode: 'off' | 'report' | 'purge';
  organisations: number;
  /** report: conversations that WOULD be purged; purge: conversations deleted (their messages cascade). */
  conversations: number;
  truncated: number;
  /** 7b: purge only — `core.ai_usage` ledger rows older than AI_USAGE_RETENTION_DAYS deleted (report mode: 0, never read). */
  usageRows: number;
}

/** Idle-quiet E: options the daily retention job passes (rab-worker `daily-retention.job.ts`). */
export interface AiRetentionRunOptions {
  /** Pause between two purge batches of one organisation (ms; 0 or absent = none). */
  pauseMs?: number;
  /** Test seam for the pause. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Idle-quiet E review: multiplies the per-organisation batch cap (AI_RETENTION_MAX_BATCHES_PER_ORG). The daily job passes
   * the number of former hourly runs one daily run replaces, so a day's capacity matches the old hourly × 24. Default 1.
   */
  batchScale?: number;
  /** Time budget for the whole cycle (ms; absent = none): once spent, no further batch or organisation starts. */
  budgetMs?: number;
  /** Test seam for the budget clock. */
  now?: () => number;
}

/** Idle-quiet E review: one organisation failing does not starve the others; the failures are counted and rethrown once. */
export class AiRetentionOrganisationsFailedError extends Error {
  constructor(readonly failedOrganisations: number) {
    super(`ai retention: ${failedOrganisations} organisation(s) failed; the others were processed`);
    this.name = 'AiRetentionOrganisationsFailedError';
    this.stack = this.message;
  }
}

interface RunState {
  deadline: number;
  now: () => number;
  spent: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * AI conversation retention (AI_RETENTION_DAYS, default 90 days since the last message). Runs ONLY through the authorised
 * database function `core.ai_purge_expired_conversations` (SECURITY DEFINER, owner crewflow), one ORGANISATION at a time
 * with that organisation bound as the tenant context — the function deletes nothing without a bound organisation, never
 * crosses organisations, and skips conversations with a queued/running turn. Immutable audit history is kept (audit_log
 * rows are never touched; only conversation content is purged).
 *
 * OFF by default (`AI_RETENTION_MODE=off`). `report` counts what would be purged (read-only); `purge` deletes — the owner
 * enables it after reviewing a report run. Scheduling and the cross-replica advisory lock live in the Worker: since
 * idle-quiet E this is a step of the ONE daily retention job (rab-worker `queues/rab-maintenance/daily-retention.job.ts`).
 */
@Injectable()
export class AiRetentionService {
  constructor(
    private readonly config: AiConfigService,
    private readonly tenantContext: TenantContextService,
    private readonly audit: AuditService,
  ) {}

  async runCycle(runtimeDataSource: DataSource, mode: 'off' | 'report' | 'purge' = this.config.retentionMode, options: AiRetentionRunOptions = {}): Promise<AiRetentionResult> {
    const result: AiRetentionResult = { ran: false, mode, organisations: 0, conversations: 0, truncated: 0, usageRows: 0 };
    if (mode === 'off') return result;
    result.ran = true;
    const now = options.now ?? Date.now;
    const state: RunState = { now, deadline: options.budgetMs !== undefined && options.budgetMs > 0 ? now() + options.budgetMs : Number.POSITIVE_INFINITY, spent: false };
    let failed = 0;
    for await (const organisationId of organisationIds(runtimeDataSource)) {
      if (state.spent || now() >= state.deadline) {
        // Budget spent: the remaining organisations go on the next run.
        state.spent = true;
        result.truncated += 1;
        break;
      }
      result.organisations += 1;
      try {
        const outcome = await this.purgeOrganisation(organisationId, mode, options, state);
        result.conversations += outcome.conversations;
        if (outcome.truncated) result.truncated += 1;
        // 7b (D7-10): the usage ledger's own, longer retention — purge mode only (the SQL function only deletes).
        if (mode === 'purge') result.usageRows += await this.purgeUsage(organisationId);
      } catch {
        // Counted, never logged here (the error may carry row values); the next organisation still runs.
        failed += 1;
      }
    }
    if (failed > 0) throw new AiRetentionOrganisationsFailedError(failed);
    return result;
  }

  /** One organisation, bound as the tenant context (system worker actor). Exported for tests. */
  async purgeOrganisation(
    organisationId: string,
    mode: 'report' | 'purge',
    options: AiRetentionRunOptions = {},
    state?: RunState,
  ): Promise<{ conversations: number; truncated: boolean }> {
    const ctx = { organisationId, workspaceId: null, userId: '', role: '', actorType: 'worker' as const };
    const days = this.config.retentionDays;
    if (mode === 'report') {
      const n = await this.tenantContext.runInTenantContext(ctx, async (m) => {
        const [row] = await m.query<Array<{ n: number }>>(`SELECT core.ai_purge_expired_conversations(make_interval(days => $1), $2, true) AS n`, [days, AI_RETENTION_BATCH_SIZE]);
        return Number(row?.n ?? 0);
      });
      return { conversations: n, truncated: false };
    }
    let total = 0;
    const pauseMs = Math.max(0, Math.trunc(options.pauseMs ?? 0));
    const maxBatches = AI_RETENTION_MAX_BATCHES_PER_ORG * Math.min(Math.max(Math.trunc(options.batchScale ?? 1), 1), 24);
    for (let batch = 0; batch < maxBatches; batch++) {
      // Idle-quiet E: a short pause between two batches (each batch is its own transaction), never before the first.
      if (batch > 0 && pauseMs > 0) await (options.sleep ?? defaultSleep)(pauseMs);
      if (state && state.now() >= state.deadline) {
        state.spent = true;
        return { conversations: total, truncated: true };
      }
      const deleted = await this.tenantContext.runInTenantContext(ctx, async (m) => {
        const [row] = await m.query<Array<{ n: number }>>(`SELECT core.ai_purge_expired_conversations(make_interval(days => $1), $2, false) AS n`, [days, AI_RETENTION_BATCH_SIZE]);
        const n = Number(row?.n ?? 0);
        if (n > 0) {
          await this.audit.record(m, { organisationId, userId: '' }, AuditAction.AI_RETENTION_PURGED, {
            actorUserId: null,
            entityType: 'ai_conversation',
            metadata: { conversations: n, retentionDays: days },
          });
        }
        return n;
      });
      total += deleted;
      if (deleted < AI_RETENTION_BATCH_SIZE) return { conversations: total, truncated: false };
    }
    return { conversations: total, truncated: true };
  }

  /**
   * 7b (D7-10): `core.ai_usage` rows older than AI_USAGE_RETENTION_DAYS (400) for ONE organisation, through the authorised
   * SECURITY DEFINER function (it refuses anything under its SQL floor and deletes nothing without a bound organisation).
   * The count is audited in `ai.retention_purged` (`usageRows`). Exported for tests.
   */
  async purgeUsage(organisationId: string): Promise<number> {
    const ctx = { organisationId, workspaceId: null, userId: '', role: '', actorType: 'worker' as const };
    return this.tenantContext.runInTenantContext(ctx, async (m) => {
      const [row] = await m.query<Array<{ n: number }>>(`SELECT core.ai_usage_purge_expired(make_interval(days => $1)) AS n`, [AI_USAGE_RETENTION_DAYS]);
      const n = Number(row?.n ?? 0);
      if (n > 0) {
        await this.audit.record(m, { organisationId, userId: '' }, AuditAction.AI_RETENTION_PURGED, {
          actorUserId: null,
          entityType: 'ai_usage',
          metadata: { conversations: 0, usageRows: n, retentionDays: AI_USAGE_RETENTION_DAYS },
        });
      }
      return n;
    });
  }
}
