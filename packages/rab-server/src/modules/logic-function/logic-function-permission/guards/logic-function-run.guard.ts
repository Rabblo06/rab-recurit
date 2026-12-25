import { AiUnavailableReason } from '@rab/shared';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

import { AuthenticatedRequest } from '../../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { AiAccessService } from '../../../ai/services/ai-access.service';
import { LogicFunctionNotAvailableException } from '../../logic-function-executor/exceptions/execution.exceptions';

/**
 * Layer 1 of the two Test routes (declarative, `@UseGuards(JwtAuthGuard, ..., LogicFunctionRunGuard)`). The AI gates in
 * the order of `AiAccessService.evaluate` (not an Inspect session, `ai.use`, a workspace, CEO / current Initial Manager
 * eligibility, the platform switch, the organisation switch) → the uniform `404 LOGIC_FUNCTION_NOT_AVAILABLE`. Unlike the
 * chat routes, a missing provider credential (`not_configured`) or `demo_data_only` does NOT refuse a manual Test — those
 * states are reached only after every gate passed and a Test calls no model; the run reports them truthfully. The
 * service re-checks everything from PostgreSQL for the run itself (layer 2).
 */
@Injectable()
export class LogicFunctionRunGuard implements CanActivate {
  constructor(private readonly access: AiAccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const ctx = request.authContext;
    if (!ctx || ctx.inspectedBy) throw new LogicFunctionNotAvailableException();
    const state = await this.access.evaluate(ctx);
    if (state.available || state.reason === AiUnavailableReason.NOT_CONFIGURED || state.reason === AiUnavailableReason.DEMO_DATA_ONLY) return true;
    throw new LogicFunctionNotAvailableException();
  }
}
