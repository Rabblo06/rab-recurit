import { PermissionFlagType } from '@rab/shared';
import { Injectable } from '@nestjs/common';

import { PermissionsService } from '../../../../engine/core-modules/permissions/permissions.service';
import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import { AiAccessRevokedError } from '../../../ai/exceptions/ai.exceptions';
import { AiAccessService, aiTenantContext } from '../../../ai/services/ai-access.service';
import type { LogicFunctionRecord } from '../../contract/logic-function.contract';
import { LOGIC_FUNCTION_LOOKUPS } from '../constants/lookup-catalogue';
import { LogicFunctionNotAvailableException } from '../../logic-function-executor/exceptions/execution.exceptions';
import type { LogicFunctionRunActor } from '../../logic-function-executor/services/logic-function-read-port.service';

/** The verified ids of the caller (session + TenantContextService), never a body value. */
export interface LogicFunctionRunIds {
  organisationId: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
}

/** The chat provider state, reported truthfully; a manual Test never needs a model. */
export type LogicFunctionProviderState = 'available' | 'not_configured' | 'demo_data_only';

/** The gate a run passed (re-read from PostgreSQL for THIS run). */
export interface LogicFunctionRunGate {
  actor: LogicFunctionRunActor;
  provider: LogicFunctionProviderState;
}

/** One lookup the caller may use right now (the Guided picker; works with no model configured). */
export interface LogicFunctionLookupView {
  name: string;
  label: string;
  fields: string[];
  nameFilter: boolean;
  limit: boolean;
}

/**
 * The permission check of EVERY logic-function run (the role of Twenty's logic-function-permission service; our own
 * rules, owner decision 2026-12-25 12:50):
 *   - who may run at all: the existing Workspace AI access, re-read from PostgreSQL for THIS run — live session, active
 *     account and organisation, `ai.use`, a workspace, CEO or CURRENT Initial Manager, the platform and organisation AI
 *     switches (`AiAccessService.assertFunctionRunAllowed`). No new permission flag. An owner who is removed or loses that
 *     access is refused on the next run, and their functions leave the AI tools at once (the tool provider asks here
 *     before listing and before every call). Their records are kept for audit and never deleted;
 *   - whose function: only the caller's own, live one (organisation, workspace, owner, not deleted);
 *   - which data: the flag behind the ONE Crewflow lookup a function uses, re-read in its own READ ONLY transaction on
 *     every lookup call (the ReadPort asks here).
 * Every refusal is the uniform 404 or a null / false; an error while checking refuses (fail closed). Nothing is written.
 */
@Injectable()
export class LogicFunctionPermissionService {
  constructor(
    private readonly access: AiAccessService,
    private readonly tenantContext: TenantContextService,
    private readonly permissions: PermissionsService,
  ) {}

  async assertCanRun(ids: LogicFunctionRunIds): Promise<LogicFunctionRunGate> {
    if (!ids?.organisationId || !ids.workspaceId || !ids.userId || !ids.sessionId) throw new LogicFunctionNotAvailableException();
    try {
      const { timezone, provider } = await this.access.assertFunctionRunAllowed(ids);
      return { actor: { organisationId: ids.organisationId, workspaceId: ids.workspaceId, userId: ids.userId, sessionId: ids.sessionId, timezone }, provider };
    } catch (error) {
      if (error instanceof AiAccessRevokedError) throw new LogicFunctionNotAvailableException();
      throw error;
    }
  }

  /** Non-throwing form: null when the caller may not run functions right now (any refusal or error). */
  async canRun(ids: LogicFunctionRunIds): Promise<LogicFunctionRunGate | null> {
    try {
      return await this.assertCanRun(ids);
    } catch {
      return null;
    }
  }

  /** The in-code second net after the repository port and RLS: the actor's own, live function. */
  isOwnLiveFunction(record: LogicFunctionRecord | null | undefined, actor: Pick<LogicFunctionRunIds, 'organisationId' | 'workspaceId' | 'userId'>): record is LogicFunctionRecord {
    return !!record && record.organisationId === actor.organisationId && record.workspaceId === actor.workspaceId && record.ownerUserId === actor.userId && record.deletedAt === null;
  }

  /** The lookup's flag, re-read from PostgreSQL in its own READ ONLY tenant transaction; an error refuses. */
  async isLookupPermitted(actor: LogicFunctionRunActor, flag: PermissionFlagType): Promise<boolean> {
    const ctx = aiTenantContext(actor);
    try {
      return (await this.tenantContext.runInTenantContext(ctx, (m) => this.permissions.userHasPermissionTx(m, ctx, flag), { readOnly: true })) === true;
    } catch {
      return false;
    }
  }

  /**
   * The lookups the caller may use right now, for the Guided picker. `flagOf` resolves a lookup to its backing read tool's
   * flag (undefined: not offered). One read-only transaction for all of them; an error offers none.
   */
  async permittedLookups(actor: LogicFunctionRunActor, flagOf: (lookup: string) => PermissionFlagType | undefined): Promise<LogicFunctionLookupView[]> {
    const ctx = aiTenantContext(actor);
    try {
      return await this.tenantContext.runInTenantContext(
        ctx,
        async (m) => {
          const out: LogicFunctionLookupView[] = [];
          for (const spec of LOGIC_FUNCTION_LOOKUPS) {
            const flag = flagOf(spec.name);
            if (!flag || (await this.permissions.userHasPermissionTx(m, ctx, flag)) !== true) continue;
            out.push({ name: spec.name, label: spec.label, fields: [...spec.fields], nameFilter: spec.nameFields.length > 0, limit: spec.limit });
          }
          return out;
        },
        { readOnly: true },
      );
    } catch {
      return [];
    }
  }
}
