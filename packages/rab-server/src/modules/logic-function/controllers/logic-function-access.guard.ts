import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

import { AuthenticatedRequest } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { LogicFunctionAccessService } from '../services/logic-function-access.service';

/**
 * Layer 1 of every `/rest/v1/logic-functions…` route, declarative (`@UseGuards(JwtAuthGuard, LogicFunctionAccessGuard)`),
 * never an inline check in a handler. It runs the SAME `LogicFunctionAccessService.assertAvailable` the service runs again
 * (layer 2): the existing AI gates (Admin Inspect refused, `ai.use`, a workspace, CEO / current Initial Manager, platform
 * and organisation AI switches), every refusal the same uniform `404 LOGIC_FUNCTION_NOT_AVAILABLE`.
 *
 * Why not `PermissionGuard(PermissionFlag.AI_USE)` alone: its 403 for a missing `ai.use` would disclose which gate refused,
 * which the AI module deliberately never does (AiAvailableGuard / AiSettingsGuard follow the same rule). The flag is still
 * checked, here and again from PostgreSQL inside the service's transaction. OWNER-PENDING ASSUMPTION: these gates, and no
 * new permission flag, decide who may manage logic functions.
 */
@Injectable()
export class LogicFunctionAccessGuard implements CanActivate {
  constructor(private readonly access: LogicFunctionAccessService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    await this.access.assertAvailable(request.authContext);
    return true;
  }
}
