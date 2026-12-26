import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { AuditAction, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { StepUpReauthService } from '../../../engine/core-modules/auth/services/step-up-reauth.service';
import { PlatformAdminService } from '../../../engine/core-modules/platform-admin/platform-admin.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { AI_HISTORY_MAX_MESSAGES, AI_MAX_MESSAGES_PER_CONVERSATION, AI_MAX_STORED_CONTENT_CHARS, AI_TOOL_MAX_ROWS } from '../constants/ai.constants';
import { AiToolRegistry } from '../tools/ai-tool-registry.service';
import { modelState } from '../../../engine/core-modules/ai/ai-readiness';
import { AiConfigService } from './ai-config.service';
import { AiCostMeterService } from './ai-cost-meter.service';
import { utcDay } from './ai-quota.service';
import { toModelView } from './ai-model-settings.service';
import { AiTurnQueueService } from './ai-turn-queue.service';
import { AiAdminUsageRow, AiUsageService } from './ai-usage.service';

export type AiAdminActor = Pick<AuthContext, 'userId' | 'organisationId' | 'workspaceId' | 'sessionId' | 'inspectedBy'>;

export interface AiOrganisationSettingView {
  organisationId: string;
  enabled: boolean;
  updatedAt: string | null;
}

/** H80: the organisation's logic-functions admin switch as SAVED (no row = off). */
export interface LogicFunctionsSettingView {
  organisationId: string;
  enabled: boolean;
  updatedAt: string | null;
}

/**
 * Platform-administrator AI controls and METADATA (docs/ai/API_CONTRACT.md §Admin). Never returns a conversation, a
 * message, a prompt, a tool result or the provider key — only switches, configuration facts, queue counts and usage
 * counters. Layers: `PlatformAdminGuard` on the controller → this service re-checks `core.is_active_platform_admin`
 * (layer 2) → the organisation switch write runs bound to the TARGET organisation, where the RLS WITH CHECK again
 * requires an active platform administrator (layers 3–5); the usage read is `core.ai_admin_usage_summary` (42501 for
 * anyone else, counts only). Admin Inspect is refused for every write; turning a switch requires a recent step-up.
 */
@Injectable()
export class AiAdminService {
  constructor(
    private readonly config: AiConfigService,
    private readonly usage: AiUsageService,
    private readonly queue: AiTurnQueueService,
    private readonly registry: AiToolRegistry,
    private readonly platformAdmin: PlatformAdminService,
    private readonly stepUp: StepUpReauthService,
    private readonly audit: AuditService,
    private readonly tenantContext: TenantContextService,
    // 7b: today's budget-alert flags per listed organisation (flags only). Always provided by AiCoreModule.
    @Optional() private readonly costMeter?: AiCostMeterService,
  ) {}

  /** Configuration + health metadata for the Admin Panel's Health/Config tabs. */
  async overview(actor: AiAdminActor) {
    await this.assertAdmin(actor);
    const queue = await this.queue.counts().catch(() => null);
    return {
      platformEnabled: this.config.enabled,
      // Phase 1 "real models only" (PHASE1_TWENTY_PLAN §7): every catalogue model with its platform state, the key status
      // per provider (configured booleans only), the env default lists (catalogue ids) and why AI is not configured — fixed
      // codes + names-only messages, never a key or a value. No organisation's pins (those are the CEO's, in Settings → AI).
      models: (() => {
        const ctx = this.config.availabilityContext();
        return this.config.catalogue.map((m) => toModelView(m, modelState(m, ctx)));
      })(),
      providerKeys: this.config.providerKeyStatus(),
      defaults: this.config.defaultLists(),
      readiness: (() => {
        const r = this.config.platformReadiness();
        return { ready: r.ready, realProvidersPermitted: r.realProvidersPermitted, problems: r.problems.map((p) => ({ code: p.code, message: p.message })) };
      })(),
      devRealProvidersAllowed: this.config.envFacts().AI_DEV_ALLOW_REAL_PROVIDERS,
      telemetry: 'disabled',
      limits: {
        maxOutputTokens: this.config.maxOutputTokens,
        maxSteps: this.config.maxSteps,
        maxInputChars: this.config.maxInputChars,
        orgDailyTokenBudget: this.config.orgDailyTokenBudget,
        dailyBudgetUsd: this.config.dailyBudgetUsdMicros / 1_000_000,
        // Batch 3 (R-U1): the per-person ceiling (PROVISIONAL default) and the owner's rate limits.
        userDailyBudgetUsd: this.config.userDailyBudgetUsdMicros / 1_000_000,
        orgRatePerMinute: this.config.orgRatePerMinute,
        userTurnsPerDay: this.config.userTurnsPerDay,
        turnTokenReservation: this.config.turnTokenReservation,
        userRatePerMinute: this.config.userRatePerMinute,
        orgMaxActiveTurns: this.config.orgMaxActiveTurns,
        turnTimeoutSeconds: this.config.turnTimeoutMs / 1000,
        historyMessages: AI_HISTORY_MAX_MESSAGES,
        messagesPerConversation: AI_MAX_MESSAGES_PER_CONVERSATION,
        storedCharsPerMessage: AI_MAX_STORED_CONTENT_CHARS,
        toolRows: AI_TOOL_MAX_ROWS,
      },
      retention: { days: this.config.retentionDays, mode: this.config.retentionMode, intervalMinutes: this.config.retentionIntervalMinutes },
      queue: queue ? { name: 'rab-ai', available: true, ...queue } : { name: 'rab-ai', available: false },
      tools: this.registry.catalogue(),
    };
  }

  /** Per-organisation usage counters for [from, to] (UTC days, ≤ 93), organisations with AI on or usage only. */
  async usageSummary(actor: AiAdminActor, from: string, to: string, limit: number): Promise<{ from: string; to: string; organisations: AiAdminUsageRow[] }> {
    await this.assertAdmin(actor);
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
    // Same bound the database function enforces (≤ 93 days), answered as a 400 rather than a database error.
    if (!Number.isFinite(days) || days < 0 || days > 92) throw new BadRequestException('The usage range must be 1 to 93 days.');
    const ctx = { organisationId: actor.organisationId, workspaceId: null, userId: actor.userId, role: '' };
    const rows = await this.tenantContext.runInTenantContext(ctx, (m) => this.usage.adminSummary(m, from, to, limit));
    // 7b: today's alert flags (80 % of the token or cost budget), best effort — never a reason to fail the summary.
    const today = utcDay();
    const organisations = await Promise.all(
      rows.map(async (r) => ({ ...r, budgetAlerts: this.costMeter ? await this.costMeter.alerts(r.organisationId, today).catch(() => []) : [] })),
    );
    return { from, to, organisations };
  }

  async getOrganisationSetting(actor: AiAdminActor, organisationId: string): Promise<AiOrganisationSettingView> {
    return this.inTarget(actor, organisationId, false, (m) => this.readSetting(m, organisationId));
  }

  /** Turns one organisation's AI switch on or off (audited in the TARGET organisation's trail, `via: platform_admin`). */
  async setOrganisationSetting(actor: AiAdminActor, organisationId: string, enabled: boolean, reason?: string): Promise<AiOrganisationSettingView> {
    if (actor.inspectedBy) throw new ForbiddenException('This action is unavailable while inspecting another user.');
    await this.assertAdmin(actor);
    await this.stepUp.assertRecentStepUp({ organisationId: actor.organisationId, workspaceId: actor.workspaceId, userId: actor.userId, sessionId: actor.sessionId }, 'organisation.ai.update');
    return this.inTarget(actor, organisationId, true, async (m, ctx) => {
      const before = await this.readSetting(m, organisationId);
      await m.query(
        `INSERT INTO core.organisation_ai_setting (organisation_id, enabled, updated_by, reason) VALUES ($1, $2, $3, $4)
         ON CONFLICT (organisation_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, reason = EXCLUDED.reason, updated_at = now()`,
        [organisationId, enabled, actor.userId, reason ?? null],
      );
      await this.audit.record(m, ctx, AuditAction.AI_ORGANISATION_SETTING_CHANGED, {
        entityType: 'organisation',
        entityId: organisationId,
        metadata: { enabled, previous: before.enabled, via: 'platform_admin', reason: reason ?? null },
      });
      return this.readSetting(m, organisationId);
    });
  }

  async getLogicFunctionsSetting(actor: AiAdminActor, organisationId: string): Promise<LogicFunctionsSettingView> {
    return this.inTarget(actor, organisationId, false, (m) => this.readLogicFunctionsSetting(m, organisationId));
  }

  /**
   * H80 (owner decision 2026-12-26): turns one organisation's logic-functions admin switch on or off. Platform administrator
   * only (guard, here, again in the target transaction, and the RLS WITH CHECK), never in an Inspect session, a recent
   * step-up (the AI switch's own action), a required reason, audited in the TARGET organisation's trail. A new row keeps the
   * AI assistant switch at its default (off): turning logic functions on never turns the assistant on, and the existing
   * Workspace AI access gates still decide who may use them.
   */
  async setLogicFunctionsSetting(actor: AiAdminActor, organisationId: string, enabled: boolean, reason: string): Promise<LogicFunctionsSettingView> {
    if (actor.inspectedBy) throw new ForbiddenException('This action is unavailable while inspecting another user.');
    if (typeof enabled !== 'boolean' || typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 500) {
      throw new BadRequestException('A reason of 3 to 500 characters is required.');
    }
    await this.assertAdmin(actor);
    await this.stepUp.assertRecentStepUp({ organisationId: actor.organisationId, workspaceId: actor.workspaceId, userId: actor.userId, sessionId: actor.sessionId }, 'organisation.ai.update');
    return this.inTarget(actor, organisationId, true, async (m, ctx) => {
      const before = await this.readLogicFunctionsSetting(m, organisationId);
      await m.query(
        `INSERT INTO core.organisation_ai_setting (organisation_id, logic_functions_enabled, updated_by, reason) VALUES ($1, $2, $3, $4)
         ON CONFLICT (organisation_id) DO UPDATE SET logic_functions_enabled = EXCLUDED.logic_functions_enabled, updated_by = EXCLUDED.updated_by, reason = EXCLUDED.reason, updated_at = now()`,
        [organisationId, enabled, actor.userId, reason],
      );
      await this.audit.record(m, ctx, AuditAction.AI_LOGIC_FUNCTIONS_SETTING_CHANGED, {
        entityType: 'organisation',
        entityId: organisationId,
        metadata: { enabled, previous: before.enabled, via: 'platform_admin', reason },
      });
      return this.readLogicFunctionsSetting(m, organisationId);
    });
  }

  private async readLogicFunctionsSetting(m: EntityManager, organisationId: string): Promise<LogicFunctionsSettingView> {
    const [row] = await m.query<Array<{ logic_functions_enabled: boolean; updated_at: Date }>>(
      `SELECT logic_functions_enabled, updated_at FROM core.organisation_ai_setting WHERE organisation_id = $1`,
      [organisationId],
    );
    return { organisationId, enabled: row?.logic_functions_enabled === true, updatedAt: row ? new Date(row.updated_at).toISOString() : null };
  }

  private async readSetting(m: EntityManager, organisationId: string): Promise<AiOrganisationSettingView> {
    const [row] = await m.query<Array<{ enabled: boolean; updated_at: Date }>>(`SELECT enabled, updated_at FROM core.organisation_ai_setting WHERE organisation_id = $1`, [organisationId]);
    return { organisationId, enabled: row?.enabled === true, updatedAt: row ? new Date(row.updated_at).toISOString() : null };
  }

  private async assertAdmin(actor: AiAdminActor): Promise<void> {
    if (!(await this.platformAdmin.isPlatformAdmin(actor))) throw new ForbiddenException('Only a platform administrator can do this.');
  }

  /** Platform-admin check + a transaction bound to the TARGET organisation + 404 for an unknown organisation. */
  private async inTarget<T>(actor: AiAdminActor, organisationId: string, mutation: boolean, fn: (m: EntityManager, ctx: Pick<AuthContext, 'organisationId' | 'userId' | 'inspectedBy'>) => Promise<T>): Promise<T> {
    if (mutation && actor.inspectedBy) throw new ForbiddenException('This action is unavailable while inspecting another user.');
    const ctx = { organisationId, workspaceId: null, userId: actor.userId, role: '', inspectedBy: undefined };
    return this.tenantContext.runInTenantContext(ctx, async (m) => {
      if (!(await this.platformAdmin.isPlatformAdminTx(m, actor))) throw new ForbiddenException('Only a platform administrator can do this.');
      const [org] = await m.query(`SELECT id FROM core.organisation WHERE id = $1`, [organisationId]);
      if (!org) throw new NotFoundException('Organisation not found.');
      return fn(m, ctx);
    });
  }
}
