import { AiUnavailableReason, PermissionFlag } from '@rab/shared';
import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { PermissionsService } from '../../../engine/core-modules/permissions/permissions.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { AiAccessService } from '../../ai/services/ai-access.service';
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
 * Model resolution (gate 7, AI_NOT_CONFIGURED) and the demo-data rule (gate 8) are NOT required to manage a function:
 * they decide whether a MODEL may run, which be-exec checks for AI-tool invocation. Every refusal is the same uniform
 * `404 LOGIC_FUNCTION_NOT_AVAILABLE`; an error while evaluating also refuses (fail closed).
 *
 * Layer 1 (LogicFunctionAccessGuard) runs `assertAvailable`; layer 2 (every service entry point) runs it again and then
 * `assertStillEligibleTx` inside its own tenant transaction, so a job, a CLI or another service calling the service directly
 * gets the same answer as an HTTP request.
 */
@Injectable()
export class LogicFunctionAccessService {
  constructor(
    private readonly aiAccess: AiAccessService,
    private readonly permissions: PermissionsService,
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
    return { organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, userId: ctx.userId };
  }

  /**
   * Inside the caller's tenant-bound transaction: `ai.use` re-read from PostgreSQL (never the request snapshot alone) and
   * the eligibility predicate the RLS policies use, so a role revoked after the request started is refused here.
   */
  async assertStillEligibleTx(manager: EntityManager, ctx: AuthContext): Promise<void> {
    if (!(await this.permissions.userHasPermissionTx(manager, ctx, PermissionFlag.AI_USE))) throw new LogicFunctionNotAvailableException();
    const [row] = await manager.query<Array<{ eligible: boolean }>>(`SELECT core.ai_actor_eligible() AS eligible`);
    if (row?.eligible !== true) throw new LogicFunctionNotAvailableException();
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
