import { AiUnavailableReason } from '@rab/shared';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

import { AuthenticatedRequest } from '../../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { TenantContextService } from '../../../../engine/core-modules/tenant/tenant-context.service';
import { AiAccessService, logicFunctionsSwitchOnTx } from '../../../ai/services/ai-access.service';
import { LogicFunctionNotAvailableException } from '../../logic-function-executor/exceptions/execution.exceptions';

/**
 * Layer 1 of the two Test routes (declarative, `@UseGuards(JwtAuthGuard, ..., LogicFunctionRunGuard)`). The AI gates in
 * the order of `AiAccessService.evaluate` (not an Inspect session, `ai.use`, a workspace, CEO / current Initial Manager
 * eligibility, the platform switch, the organisation switch) → the uniform `404 LOGIC_FUNCTION_NOT_AVAILABLE`. Unlike the
 * chat routes, a missing provider credential (`not_configured`) or `demo_data_only` does NOT refuse a manual Test — those
 * states are reached only after every gate passed and a Test calls no model; the run reports them truthfully. Then, last
 * (so a caller refused by an earlier gate learns nothing about it), the organisation's logic-functions admin switch (owner
 * decision H80; SQL-REVIEW §113 A.4.1 `LOGIC_FUNCTIONS_SWITCH_SQL`, unchanged, at the call site §113 addendum 2 names), read
 * for the SESSION's organisation in a read-only tenant transaction: off, no row, NULL or any error is the same 404. The
 * service re-checks everything from PostgreSQL for the run itself (layer 2).
 */
@Injectable()
export class LogicFunctionRunGuard implements CanActivate {
  constructor(
    private readonly access: AiAccessService,
    private readonly tenantContext: TenantContextService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const ctx = request.authContext;
    if (!ctx || ctx.inspectedBy) throw new LogicFunctionNotAvailableException();
    const state = await this.access.evaluate(ctx);
    if (!(state.available || state.reason === AiUnavailableReason.NOT_CONFIGURED || state.reason === AiUnavailableReason.DEMO_DATA_ONLY)) {
      throw new LogicFunctionNotAvailableException();
    }
    // Owner decision H80 / review Low-1 of #494: the admin switch at the guard too (default OFF; fail closed).
    const organisationId = ctx.organisationId;
    if (!organisationId) throw new LogicFunctionNotAvailableException();
    let switchOn = false;
    try {
      switchOn = await this.tenantContext.runInTenantContext({ ...ctx, role: '' }, (m) => logicFunctionsSwitchOnTx(m, organisationId), { readOnly: true });
    } catch {
      switchOn = false;
    }
    if (switchOn !== true) throw new LogicFunctionNotAvailableException();
    return true;
  }
}
