import { Controller, Get, UseGuards } from '@nestjs/common';

import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { ManagerApplication } from '../../../engine/core-modules/auth/guards/manager-application.decorator';
import { RequireWorkspaceGuard } from '../../../engine/core-modules/tenant/guards/require-workspace.guard';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { AppsInventoryService } from '../services/apps-inventory.service';

/**
 * Settings → Apps inventory (Installed → Standard / Custom). Read-only. There is no single "apps" permission: each resource
 * is gated by the rule of the page that owns it (AI gates for skills, tools and logic functions; `role.view` for
 * permission flags and roles; the caller's own layout for navigation items), all re-checked in AppsInventoryService. A
 * resource the caller may not see is answered as `count 0` with `unavailableReason`, never as an error that would say more.
 */
@Controller('rest/v1/apps')
@ManagerApplication()
@UseGuards(JwtAuthGuard, RequireWorkspaceGuard)
export class AppsInventoryController {
  constructor(private readonly inventory: AppsInventoryService) {}

  @Get()
  overview(@AuthUser() ctx: AuthContext) {
    return this.inventory.overview(ctx);
  }

  @Get('standard')
  standard(@AuthUser() ctx: AuthContext) {
    return this.inventory.standard(ctx);
  }

  @Get('custom')
  custom(@AuthUser() ctx: AuthContext) {
    return this.inventory.custom(ctx);
  }
}
