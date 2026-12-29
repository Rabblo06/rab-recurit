import { PermissionFlag } from '@rab/shared';
import { Controller, Get, UseGuards } from '@nestjs/common';

import { JwtAuthGuard } from '../../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { ManagerApplication } from '../../../../engine/core-modules/auth/guards/manager-application.decorator';
import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { RequireWorkspaceGuard } from '../../../../engine/core-modules/tenant/guards/require-workspace.guard';
import { AuthUser } from '../../../../engine/decorators/auth-user.decorator';
import { PermissionGuard } from '../../../../engine/guards/permission.guard';
import { LogicFunctionLookupsService } from '../services/logic-function-lookups.service';
import { LogicFunctionRunGuard } from '../guards/logic-function-run.guard';

/**
 * `GET rest/v1/logic-function-lookups`: the lookups the caller may use now, for Guided. Its own path (not under
 * `logic-functions/`) so it can never be shadowed by be-core's `GET logic-functions/:id`. Same layer 1 as the Test routes:
 * LogicFunctionRunGuard first (uniform 404; a missing provider credential does NOT refuse), then the declarative backstop.
 */
@Controller('rest/v1/logic-function-lookups')
@ManagerApplication()
@UseGuards(JwtAuthGuard, LogicFunctionRunGuard, PermissionGuard(PermissionFlag.AI_USE), RequireWorkspaceGuard)
export class LogicFunctionLookupsController {
  constructor(private readonly lookups: LogicFunctionLookupsService) {}

  @Get()
  permitted(@AuthUser() ctx: AuthContext) {
    return this.lookups.permitted(ctx);
  }
}
