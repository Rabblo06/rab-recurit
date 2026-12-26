import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import {
  LOGIC_FUNCTION_LIMITS,
  LogicFunctionActor,
  LogicFunctionGuidedSpec,
  LogicFunctionMode,
  LogicFunctionRecord,
  LogicFunctionRepositoryPort,
  LogicFunctionToolInputSchema,
} from '../contract/logic-function.contract';
import { LogicFunctionRow } from '../entities/logic-function.row';
import { LogicFunctionDefinition } from './logic-function-validation';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

/** jsonb columns come back parsed from node-postgres; a string (a driver without the jsonb parser) is parsed here. */
const json = <T>(value: unknown): T => (typeof value === 'string' ? (JSON.parse(value) as T) : (value as T));

export function toRecord(row: LogicFunctionRow): LogicFunctionRecord {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    version: Number(row.version),
    name: row.name,
    description: row.description,
    timeoutSeconds: Number(row.timeout_seconds),
    mode: row.mode as LogicFunctionMode,
    source: row.source,
    guided: row.guided === null ? null : json<LogicFunctionGuidedSpec>(row.guided),
    isTool: row.is_tool,
    toolInputSchema: json<LogicFunctionToolInputSchema>(row.tool_input_schema),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
    deletedAt: iso(row.deleted_at),
  };
}

/** Thrown when the manager's bound tenant context is not the actor (a caller bug or an attack): fail closed. */
export class LogicFunctionContextMismatchError extends Error {
  constructor() {
    super('logic-function: the bound tenant context does not match the actor');
  }
}

/**
 * The ONLY SQL on `core.logic_function`. Every statement:
 *   - runs on a manager the caller bound with TenantContextService (RLS FORCE: organisation + workspace + owner, layer 4–5);
 *   - ALSO names organisation, workspace and owner in its WHERE / VALUES (layer 3), from the actor — never from a request;
 *   - binds every value as a $n parameter (no interpolation, so no reviewed-SQL allow-comment is needed);
 *   - excludes deleted rows (a deleted function is invisible everywhere).
 * Implements the read port be-exec uses (LOGIC_FUNCTION_REPOSITORY); its two queries ALSO require
 * `core.ai_actor_eligible()` (owner decision 2026-12-25: a removed owner's functions stop running and leave the AI tools
 * at once; the rows are kept, never deleted automatically), and the organisation's logic-functions admin switch (owner
 * decision H80, 2026-12-26: off = no function loads for a run or as an AI tool).
 */
/**
 * `UPDATE … RETURNING` through EntityManager.query on Postgres resolves to `[rows, rowCount]` (SELECT and INSERT resolve to
 * the rows). Reading it as rows binds the rows ARRAY as "the row" (a 500 on update; a NaN version on delete). Any other shape
 * is a driver change: refuse it (fail closed) rather than guess.
 */
function updatedRows<T>(result: unknown): T[] {
  if (Array.isArray(result) && result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') return result[0] as T[];
  throw new Error('core.logic_function: unexpected UPDATE … RETURNING result shape');
}

@Injectable()
export class LogicFunctionRepository implements LogicFunctionRepositoryPort {
  // ── port (be-exec) ─────────────────────────────────────────────────────────────────────────────────────────────────

  async findOwned(manager: EntityManager, actor: LogicFunctionActor, id: string): Promise<LogicFunctionRecord | null> {
    await this.assertBound(manager, actor);
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    // `core.ai_actor_eligible()`: a removed owner, or one who lost AI eligibility, gets null — the function stops running.
    // The EXISTS is the H80 admin switch (layer 3): with the switch off no saved function loads, so none can run.
    const rows = await manager.query<LogicFunctionRow[]>(
      `SELECT id, organisation_id, workspace_id, owner_user_id, version, name, description, timeout_seconds, mode, source, guided,
              is_tool, tool_input_schema, created_at, updated_at, deleted_at
         FROM core.logic_function
        WHERE id = $1 AND organisation_id = $2 AND workspace_id = $3 AND owner_user_id = $4 AND deleted_at IS NULL
          AND core.ai_actor_eligible()
          AND EXISTS (SELECT 1 FROM core.organisation_ai_setting s WHERE s.organisation_id = $2 AND s.logic_functions_enabled)`,
      [id, actor.organisationId, actor.workspaceId, actor.userId],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async listAiTools(manager: EntityManager, actor: LogicFunctionActor): Promise<LogicFunctionRecord[]> {
    await this.assertBound(manager, actor);
    const rows = await manager.query<LogicFunctionRow[]>(
      `SELECT id, organisation_id, workspace_id, owner_user_id, version, name, description, timeout_seconds, mode, source, guided,
              is_tool, tool_input_schema, created_at, updated_at, deleted_at
         FROM core.logic_function
        WHERE organisation_id = $1 AND workspace_id = $2 AND owner_user_id = $3 AND deleted_at IS NULL AND is_tool
          AND core.ai_actor_eligible()
          AND EXISTS (SELECT 1 FROM core.organisation_ai_setting s WHERE s.organisation_id = $1 AND s.logic_functions_enabled)
        ORDER BY name
        LIMIT $4`,
      [actor.organisationId, actor.workspaceId, actor.userId, LOGIC_FUNCTION_LIMITS.maxPerOwner],
    );
    return rows.map(toRecord);
  }

  // ── be-core service (the caller bound the context itself) ──────────────────────────────────────────────────────────

  async findOwnedTx(manager: EntityManager, actor: LogicFunctionActor, id: string, lock = false): Promise<LogicFunctionRecord | null> {
    if (typeof id !== 'string' || !UUID.test(id)) return null;
    const rows = await manager.query<LogicFunctionRow[]>(
      lock
        ? `SELECT id, organisation_id, workspace_id, owner_user_id, version, name, description, timeout_seconds, mode, source, guided,
                  is_tool, tool_input_schema, created_at, updated_at, deleted_at
             FROM core.logic_function
            WHERE id = $1 AND organisation_id = $2 AND workspace_id = $3 AND owner_user_id = $4 AND deleted_at IS NULL
            FOR UPDATE`
        : `SELECT id, organisation_id, workspace_id, owner_user_id, version, name, description, timeout_seconds, mode, source, guided,
                  is_tool, tool_input_schema, created_at, updated_at, deleted_at
             FROM core.logic_function
            WHERE id = $1 AND organisation_id = $2 AND workspace_id = $3 AND owner_user_id = $4 AND deleted_at IS NULL`,
      [id, actor.organisationId, actor.workspaceId, actor.userId],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** The owner's live functions, name order, WITHOUT the source (the table shows Name, Description, Trigger, Timeout). */
  async listOwnedTx(manager: EntityManager, actor: LogicFunctionActor): Promise<LogicFunctionRecord[]> {
    const rows = await manager.query<LogicFunctionRow[]>(
      `SELECT id, organisation_id, workspace_id, owner_user_id, version, name, description, timeout_seconds, mode, '' AS source,
              NULL::jsonb AS guided, is_tool, tool_input_schema, created_at, updated_at, deleted_at
         FROM core.logic_function
        WHERE organisation_id = $1 AND workspace_id = $2 AND owner_user_id = $3 AND deleted_at IS NULL
        ORDER BY name
        LIMIT $4`,
      [actor.organisationId, actor.workspaceId, actor.userId, LOGIC_FUNCTION_LIMITS.maxPerOwner],
    );
    return rows.map(toRecord);
  }

  /**
   * The per-owner limit, counted under a transaction-scoped advisory lock on the owner, so two concurrent creates by the
   * same owner serialise here and cannot both take the last slot.
   */
  async lockAndCountLiveTx(manager: EntityManager, actor: LogicFunctionActor): Promise<number> {
    await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended('logic_function:' || $1 || ':' || $2 || ':' || $3, 0))`, [
      actor.organisationId,
      actor.workspaceId,
      actor.userId,
    ]);
    const [row] = await manager.query<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM core.logic_function
        WHERE organisation_id = $1 AND workspace_id = $2 AND owner_user_id = $3 AND deleted_at IS NULL`,
      [actor.organisationId, actor.workspaceId, actor.userId],
    );
    return Number(row?.n ?? 0);
  }

  async insertTx(manager: EntityManager, actor: LogicFunctionActor, def: LogicFunctionDefinition): Promise<LogicFunctionRecord> {
    const rows = await manager.query<LogicFunctionRow[]>(
      `INSERT INTO core.logic_function
         (organisation_id, workspace_id, owner_user_id, name, description, timeout_seconds, mode, source, guided, is_tool,
          tool_input_schema)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb)
       RETURNING id, organisation_id, workspace_id, owner_user_id, version, name, description, timeout_seconds, mode, source, guided,
                 is_tool, tool_input_schema, created_at, updated_at, deleted_at`,
      [
        actor.organisationId,
        actor.workspaceId,
        actor.userId,
        def.name,
        def.description,
        def.timeoutSeconds,
        def.mode,
        def.source,
        def.guided === null ? null : JSON.stringify(def.guided),
        def.isTool,
        JSON.stringify(def.toolInputSchema),
      ],
    );
    return toRecord(rows[0]!);
  }

  /** Optimistic update: applies only when the stored version is `expectedVersion`; bumps it. Null = stale or gone. */
  async updateTx(
    manager: EntityManager,
    actor: LogicFunctionActor,
    id: string,
    expectedVersion: number,
    def: LogicFunctionDefinition,
  ): Promise<LogicFunctionRecord | null> {
    const result: unknown = await manager.query(
      `UPDATE core.logic_function
          SET name = $6, description = $7, timeout_seconds = $8, mode = $9, source = $10, guided = $11::jsonb, is_tool = $12,
              tool_input_schema = $13::jsonb, version = version + 1, updated_at = now()
        WHERE id = $1 AND organisation_id = $2 AND workspace_id = $3 AND owner_user_id = $4 AND version = $5 AND deleted_at IS NULL
        RETURNING id, organisation_id, workspace_id, owner_user_id, version, name, description, timeout_seconds, mode, source, guided,
                  is_tool, tool_input_schema, created_at, updated_at, deleted_at`,
      [
        id,
        actor.organisationId,
        actor.workspaceId,
        actor.userId,
        expectedVersion,
        def.name,
        def.description,
        def.timeoutSeconds,
        def.mode,
        def.source,
        def.guided === null ? null : JSON.stringify(def.guided),
        def.isTool,
        JSON.stringify(def.toolInputSchema),
      ],
    );
    const rows = updatedRows<LogicFunctionRow>(result);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  /** Soft delete (the owner confirmed): hidden everywhere, AI tool off, version bumped. Null = stale or gone. */
  async softDeleteTx(manager: EntityManager, actor: LogicFunctionActor, id: string, expectedVersion: number): Promise<{ version: number } | null> {
    const result: unknown = await manager.query(
      `UPDATE core.logic_function
          SET deleted_at = now(), is_tool = false, version = version + 1, updated_at = now()
        WHERE id = $1 AND organisation_id = $2 AND workspace_id = $3 AND owner_user_id = $4 AND version = $5 AND deleted_at IS NULL
        RETURNING version`,
      [id, actor.organisationId, actor.workspaceId, actor.userId, expectedVersion],
    );
    const rows = updatedRows<{ version: number }>(result);
    return rows[0] ? { version: Number(rows[0].version) } : null;
  }

  /** The port's own fail-closed check: the manager must be bound to exactly this actor (organisation, workspace, user). */
  private async assertBound(manager: EntityManager, actor: LogicFunctionActor): Promise<void> {
    const [bound] = await manager.query<Array<{ org: string | null; ws: string | null; uid: string | null }>>(
      `SELECT core.current_org()::text AS org, core.current_workspace()::text AS ws, core.current_uid()::text AS uid`,
    );
    if (!bound || bound.org !== actor.organisationId || bound.ws !== actor.workspaceId || bound.uid !== actor.userId) {
      throw new LogicFunctionContextMismatchError();
    }
  }
}
