import { Injectable } from '@nestjs/common';
import { EntityManager, QueryFailedError } from 'typeorm';

import { AuditAction, AuditActionType, AuditService } from '../../../engine/core-modules/audit/audit.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import {
  LOGIC_FUNCTION_AUDIT_ENTITY_TYPE,
  LOGIC_FUNCTION_LIMITS,
  LogicFunctionActor,
  LogicFunctionCreateRequest,
  LogicFunctionDeleteRequest,
  LogicFunctionListView,
  LogicFunctionRecord,
  LogicFunctionSummaryView,
  LogicFunctionTriggerKey,
  LogicFunctionUpdateRequest,
  LogicFunctionView,
} from '../contract/logic-function.contract';
import { LOGIC_FUNCTION_NAME_UNIQUE_INDEX } from '../constants/logic-function.constants';
import {
  LogicFunctionInvalidException,
  LogicFunctionLimitReachedException,
  LogicFunctionNameTakenException,
  LogicFunctionNotFoundException,
  LogicFunctionVersionConflictException,
} from '../exceptions/logic-function.exceptions';
import { LogicFunctionAccessService } from './logic-function-access.service';
import { normaliseSearch, validateCreate, validateUpdate } from './logic-function-validation';
import { LogicFunctionRepository } from './logic-function.repository';

/** SQLSTATE of a row-level-security refusal (WITH CHECK failed): answered as the uniform 404, never as a 403 / 500. */
const RLS_REFUSED = '42501';
const UNIQUE_VIOLATION = '23505';

const TRIGGER_ORDER: readonly LogicFunctionTriggerKey[] = ['http', 'cron', 'database', 'ai', 'workflow'];

export function toView(record: LogicFunctionRecord): LogicFunctionView {
  return {
    id: record.id,
    version: record.version,
    name: record.name,
    description: record.description,
    timeoutSeconds: record.timeoutSeconds,
    mode: record.mode,
    source: record.source,
    guided: record.guided,
    triggers: record.triggers,
    aiTool: record.aiTool,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function toSummary(record: LogicFunctionRecord): LogicFunctionSummaryView {
  const on: Record<LogicFunctionTriggerKey, boolean> = {
    http: record.triggers.http.enabled,
    cron: record.triggers.cron.enabled,
    database: record.triggers.database.enabled,
    ai: record.aiTool.enabled,
    workflow: record.triggers.workflow.enabled,
  };
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    timeoutSeconds: record.timeoutSeconds,
    version: record.version,
    triggers: TRIGGER_ORDER.filter((k) => on[k]),
    updatedAt: record.updatedAt,
  };
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
}

/**
 * Settings → Apps → Custom → Logic functions: list, get, create, update (bumps the version) and confirmed delete — for
 * the OWNER only. Private per owner: another member of the same workspace, a restricted role, another workspace and
 * another organisation all get `404` (a 403 would confirm the function exists), and no count or search ever includes
 * anyone else's function.
 *
 * Five layers on every operation (CLAUDE.md):
 *   1. controller: JwtAuthGuard + @ManagerApplication + LogicFunctionAccessGuard (the AI gates, uniform 404);
 *   2. HERE, for every caller (HTTP, job, CLI, another service): the same AI gates (`access.assertAvailable`), then inside
 *      the tenant transaction `ai.use` re-read from PostgreSQL and `core.ai_actor_eligible()`; strict definition
 *      validation (timeout an integer 1..900, exact nested allow-lists); optimistic version; the per-owner limit;
 *   3. every statement names organisation, workspace AND owner from the session (LogicFunctionRepository);
 *   4. RLS (FORCE) on core.logic_function: organisation + workspace + owner = the bound context;
 *   5. INSERT / UPDATE WITH CHECK additionally `core.ai_actor_eligible()`.
 * Audit (same transaction as the write): created / updated / deleted with { functionId, workspaceId, version, outcome }
 * (+ changed field NAMES on update). Never the source, name, description or any other content.
 */
@Injectable()
export class LogicFunctionService {
  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly access: LogicFunctionAccessService,
    private readonly repository: LogicFunctionRepository,
    private readonly audit: AuditService,
  ) {}

  async list(ctx: AuthContext, search?: unknown): Promise<LogicFunctionListView> {
    const term = normaliseSearch(search);
    const items = await this.read(ctx, (m, actor) => this.repository.listOwnedTx(m, actor));
    const filtered = term ? items.filter((r) => r.name.includes(term) || r.description.toLowerCase().includes(term)) : items;
    return { total: filtered.length, items: filtered.map(toSummary) };
  }

  async get(ctx: AuthContext, id: string): Promise<LogicFunctionView> {
    const record = await this.read(ctx, (m, actor) => this.repository.findOwnedTx(m, actor, id));
    if (!record) throw new LogicFunctionNotFoundException();
    return toView(record);
  }

  async create(ctx: AuthContext, request: LogicFunctionCreateRequest): Promise<LogicFunctionView> {
    const actor = await this.access.assertAvailable(ctx);
    const definition = validateCreate(request);
    return this.write(ctx, async (m) => {
      if ((await this.repository.lockAndCountLiveTx(m, actor)) >= LOGIC_FUNCTION_LIMITS.maxPerOwner) throw new LogicFunctionLimitReachedException();
      const record = await this.repository.insertTx(m, actor, definition);
      await this.record(m, ctx, AuditAction.LOGIC_FUNCTION_CREATED, record.id, record.version);
      return toView(record);
    });
  }

  async update(ctx: AuthContext, id: string, request: LogicFunctionUpdateRequest): Promise<LogicFunctionView> {
    const actor = await this.access.assertAvailable(ctx);
    const { expectedVersion, ...patch } = request;
    if (!isVersion(expectedVersion)) {
      throw new LogicFunctionInvalidException([{ field: 'expectedVersion', code: 'REQUIRED', message: 'Reload the function and save again.' }]);
    }
    return this.write(ctx, async (m) => {
      const stored = await this.repository.findOwnedTx(m, actor, id, true);
      if (!stored) throw new LogicFunctionNotFoundException();
      if (stored.version !== expectedVersion) throw new LogicFunctionVersionConflictException();
      const { next, changed } = validateUpdate(stored, patch);
      if (changed.length === 0) return toView(stored);
      const record = await this.repository.updateTx(m, actor, id, expectedVersion, next);
      if (!record) throw new LogicFunctionVersionConflictException();
      await this.record(m, ctx, AuditAction.LOGIC_FUNCTION_UPDATED, record.id, record.version, { changed });
      return toView(record);
    });
  }

  async remove(ctx: AuthContext, id: string, request: LogicFunctionDeleteRequest): Promise<{ deleted: true }> {
    const actor = await this.access.assertAvailable(ctx);
    if (request?.confirm !== true) {
      throw new LogicFunctionInvalidException([{ field: 'confirm', code: 'CONFIRMATION_REQUIRED', message: 'Confirm that you want to delete this function.' }]);
    }
    if (!isVersion(request.expectedVersion)) {
      throw new LogicFunctionInvalidException([{ field: 'expectedVersion', code: 'REQUIRED', message: 'Reload the function and delete it again.' }]);
    }
    return this.write(ctx, async (m) => {
      const stored = await this.repository.findOwnedTx(m, actor, id, true);
      if (!stored) throw new LogicFunctionNotFoundException();
      if (stored.version !== request.expectedVersion) throw new LogicFunctionVersionConflictException();
      const deleted = await this.repository.softDeleteTx(m, actor, id, request.expectedVersion);
      if (!deleted) throw new LogicFunctionVersionConflictException();
      await this.record(m, ctx, AuditAction.LOGIC_FUNCTION_DELETED, id, deleted.version);
      return { deleted: true as const };
    });
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Layer 2 for reads: the AI gates, then a READ ONLY tenant transaction with the in-transaction re-check. */
  private async read<T>(ctx: AuthContext, fn: (m: EntityManager, actor: LogicFunctionActor) => Promise<T>): Promise<T> {
    const actor = await this.access.assertAvailable(ctx);
    return this.tenantContext.runInTenantContext(
      ctx,
      async (m) => {
        await this.access.assertStillEligibleTx(m, ctx);
        return fn(m, actor);
      },
      { readOnly: true },
    );
  }

  /** Layer 2 for writes: in-transaction re-check, then the body; RLS / unique refusals mapped to fixed answers. */
  private async write<T>(ctx: AuthContext, fn: (m: EntityManager) => Promise<T>): Promise<T> {
    try {
      return await this.tenantContext.runInTenantContext(ctx, async (m) => {
        await this.access.assertStillEligibleTx(m, ctx);
        return fn(m);
      });
    } catch (error) {
      if (error instanceof QueryFailedError) {
        const pg = error.driverError as { code?: string; constraint?: string } | undefined;
        if (pg?.code === UNIQUE_VIOLATION && pg.constraint === LOGIC_FUNCTION_NAME_UNIQUE_INDEX) throw new LogicFunctionNameTakenException();
        // Only a refusal ON THIS TABLE (RLS or column grant) is the uniform 404; any other 42501 (e.g. the audit insert) is a
        // server fault and surfaces as one (500, logged by the global filter) instead of hiding behind "Not found".
        if (pg?.code === RLS_REFUSED && /\blogic_function\b/.test(error.message)) throw new LogicFunctionNotFoundException();
      }
      throw error;
    }
  }

  private async record(
    m: EntityManager,
    ctx: AuthContext,
    action: AuditActionType,
    functionId: string,
    version: number,
    extra: { changed?: string[] } = {},
  ): Promise<void> {
    await this.audit.record(m, ctx, action, {
      entityType: LOGIC_FUNCTION_AUDIT_ENTITY_TYPE,
      entityId: functionId,
      metadata: { functionId, workspaceId: ctx.workspaceId, version, outcome: 'success', ...extra },
    });
  }
}
