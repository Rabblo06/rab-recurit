import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { AuthenticatedRequest } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { LogicFunctionNotAvailableException } from '../exceptions/logic-function.exceptions';
import {
  LOGIC_FUNCTION_POLICY_KEY,
  LogicFunctionPolicyKind,
  LogicFunctionReadAccessPolicy,
  LogicFunctionRunAccessPolicy,
  LogicFunctionWriteAccessPolicy,
} from '../logic-function-permission/policies/logic-function-access.policies';

/**
 * Layer 1 of every `/rest/v1/logic-functions…` route, declarative: `@UseGuards(JwtAuthGuard, LogicFunctionAccessGuard)` on
 * the controller and `@LogicFunctionPolicy('read' | 'write' | 'run')` on each handler (Twenty's AccessPolicyGuard idea).
 * A handler that declares no policy is refused (fail closed). The policy runs the same gates the service runs again
 * (layer 2), every refusal the uniform `404 LOGIC_FUNCTION_NOT_AVAILABLE`.
 *
 * Why not `PermissionGuard(PermissionFlag.AI_USE)`: its 403 for a missing `ai.use` would disclose which gate refused, which
 * the AI module never does (AiAvailableGuard follows the same rule; the lead approved this guard 2026-12-25). The flag is
 * still checked, here and again from PostgreSQL inside the service's transaction.
 */
@Injectable()
export class LogicFunctionAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly readPolicy: LogicFunctionReadAccessPolicy,
    private readonly writePolicy: LogicFunctionWriteAccessPolicy,
    private readonly runPolicy: LogicFunctionRunAccessPolicy,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const kind = this.reflector.getAllAndOverride<LogicFunctionPolicyKind | undefined>(LOGIC_FUNCTION_POLICY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const policy = kind === 'read' ? this.readPolicy : kind === 'write' ? this.writePolicy : kind === 'run' ? this.runPolicy : null;
    if (!policy) throw new LogicFunctionNotAvailableException();
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    await policy.assert(request.authContext);
    return true;
  }
}
