import { AiUnavailableReason, PermissionFlag } from '@rab/shared';
import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../../engine/core-modules/tenant/tenant-context.service';
import { AiAccessService, logicFunctionsSwitchOnTx } from '../../ai/services/ai-access.service';
import { LogicFunctionActor } from '../contract/logic-function.contract';
import { LogicFunctionNotAvailableException } from '../exceptions/logic-function.exceptions';

/**
 * Who may create, edit, test and run logic functions.
 *
 * OWNER-PENDING ASSUMPTION (flagged in the contract, the SQL draft and the PR text; not an agreed business rule): the
 * EXISTING AI gates and nothing else — no new permission flag. In the order AiAccessService evaluates them:
 *   1. not an Admin Inspect session;   2. `ai.use` (server-built snapshot; re-read from PostgreSQL in the transaction);
 *   3. a workspace;                    4. CEO or CURRENT Initial Manager (`core.ai_actor_eligible()`, also the RLS
 *                                         WITH CHECK of every logic_function write);
 *   5. the platform AI switch;         6. the organisation AI switch.
 *   7. (owner decision H80, 2026-12-26) the organisation's logic-functions ADMIN SWITCH
 *      (`organisation_ai_setting.logic_functions_enabled`, default OFF, set only by an active platform administrator).
 *      Asked LAST, so a caller who fails an earlier gate learns nothing about it. Managers never pass gate 4, so they never
 *      see logic functions whatever the switch says.
 * Model resolution (AI gate 7, AI_NOT_CONFIGURED) and the demo-data rule (gate 8) are NOT required to manage a function:
 * they decide whether a MODEL may run, which be-exec checks for AI-tool invocation. Every refusal is the same uniform
 * `404 LOGIC_FUNCTION_NOT_AVAILABLE`; an error while evaluating also refuses (fail closed).
 *
 * Layer 1 (LogicFunctionAccessGuard) runs `assertAvailable`; layer 2 (every service entry point) runs it again and then
 * `assertStillEligibleTx` inside its own tenant transaction, so a job, a CLI or another service calling the service directly
 * gets the same answer as an HTTP request.
 */
/** Eligibility (CEO / current Initial Manager, the RLS predicate) and the H80 admin switch, in one statement; $1 = the session's organisation. */
export const LOGIC_FUNCTION_STILL_ELIGIBLE_SQL = `SELECT core.ai_actor_eligible() AS eligible,
       coalesce((SELECT s.logic_functions_enabled FROM core.organisation_ai_setting s WHERE s.organisation_id = $1), false) AS switch_on`;

@Injectable()
export class LogicFunctionAccessService {
  constructor(
    private readonly aiAccess: AiAccessService,
    private readonly permissions: PermissionsService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async assertAvailable(ctx: AuthContext | undefined): Promise<LogicFunctionActor> {
    if (!ctx || ctx.inspectedBy || !ctx.organisationId || !ctx.workspaceId || !ctx.userId) throw new LogicFunctionNotAvailableException();
    let passed = false;
    try {
      const state = await this.aiAccess.evaluate(ctx);
      passed = state.available || state.reason === AiUnavailableReason.NOT_CONFIGURED || state.reason === AiUnavailableReason.DEMO_DATA_ONLY;
    } catch {
      passed = false;
    }
    if (!passed) throw new LogicFunctionNotAvailableException();
    let switchOn = false;
    try {
      switchOn = await this.tenantContext.runInTenantContext({ ...ctx, role: '' }, (m) => logicFunctionsSwitchOnTx(m, ctx.organisationId!), { readOnly: true });
    } catch {
      switchOn = false;
    }
    if (switchOn !== true) throw new LogicFunctionNotAvailableException();
    return { organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId };
  }

  /**
   * Inside the caller's tenant-bound transaction: `ai.use` re-read from PostgreSQL (never the request snapshot alone), the
   * eligibility predicate the RLS policies use, and the admin switch, so a role revoked or a switch turned off after the
   * request started is refused here. A database error while reading any of them is the same uniform 404 as the guard and
   * the run gate (fail closed: nothing is allowed unless every read answered and said yes).
   */
  async assertStillEligibleTx(manager: EntityManager, ctx: AuthContext): Promise<void> {
    if (!ctx.organisationId) throw new LogicFunctionNotAvailableException();
    let allowed = false;
    try {
      if (await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.AI_USE)) {
        const [row] = await manager.query<Array<{ eligible: boolean; switch_on: boolean | null }>>(LOGIC_FUNCTION_STILL_ELIGIBLE_SQL, [ctx.organisationId]);
        allowed = row?.eligible === true && row.switch_on === true;
      }
    } catch {
      allowed = false;
    }
    if (!allowed) throw new LogicFunctionNotAvailableException();
  }

  /** Non-throwing form for the Apps inventory (a refused gate shows the section as unavailable, never an error). */
  async isAvailable(ctx: AuthContext): Promise<boolean> {
    try {
      await this.assertAvailable(ctx);
      return true;
    } catch {
      return false;
    }
  }
}
