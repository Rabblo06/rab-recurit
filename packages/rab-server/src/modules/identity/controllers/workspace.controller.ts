import { ManagerApplication } from '../../../engine/core-modules/auth/guards/manager-application.decorator';
import { PermissionFlag } from '@rab/shared';
import { Body, Controller, Get, HttpCode, HttpStatus, Patch, UseGuards } from '@nestjs/common';

import { AuthUser } from '../../../engine/decorators/auth-user.decorator';
import { UpdateTwoFactorRequirementDto } from '../../../engine/core-modules/auth/dto/two-factor.dto';
import { JwtAuthGuard } from '../../../engine/core-modules/auth/guards/jwt-auth.guard';
import { OrganisationTwoFactorRequirementService } from '../../../engine/core-modules/auth/two-factor/organisation-two-factor-requirement.service';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { PermissionGuard } from '../../../engine/guards/permission.guard';
import { WorkspaceService } from '../services/workspace.service';

/**
 * The tenant's organisation settings — READ ONLY (`settings.view`).
 *
 * W6-E2E-04 (owner decision 2026-10-23): changing organisation settings, including turning password sign-in off, is
 * platform-admin only — see `AdminOrganisationSettingsController`. The former tenant mutations (`PATCH /workspace`,
 * `PATCH /workspace/domain`, `POST|DELETE /workspace/logo`, `PATCH /workspace/security`, all `settings.edit`) were
 * removed rather than left behind a flag nobody holds, so no grant, override or fixture can re-open them (404).
 *
 * One tenant mutation exists again, by owner decision (admin sign-in like Twenty, 2026-12-26): the CEO's
 * "Require two-factor" switch, `PATCH /workspace/security/two-factor`. The guard is the read flag (`settings.view`; the
 * CEO role deliberately does not hold `settings.edit`), and the CEO-only rule is enforced in
 * `OrganisationTwoFactorRequirementService.setAsCeo` (layer 2). The organisation is the session's, never the body's.
 */
@ManagerApplication()
@Controller('rest/v1/workspace')
@UseGuards(JwtAuthGuard)
export class WorkspaceController {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly twoFactorRequirement: OrganisationTwoFactorRequirementService,
  ) {}

  @Get()
  @UseGuards(PermissionGuard(PermissionFlag.SETTINGS_VIEW))
  get(@AuthUser() ctx: AuthContext) {
    return this.workspaceService.get(ctx);
  }

  /** P1C.1B — Settings -> Security -> Authentication, read-only for the tenant since W6-E2E-04. */
  @Get('security')
  @UseGuards(PermissionGuard(PermissionFlag.SETTINGS_VIEW))
  getSecurity(@AuthUser() ctx: AuthContext) {
    return this.workspaceService.getAuthProviders(ctx);
  }

  /** PR 4 (API contract C5): CEO only — 403 FORBIDDEN for anyone else, a platform administrator included. */
  @Patch('security/two-factor')
  @HttpCode(HttpStatus.OK)
  @UseGuards(PermissionGuard(PermissionFlag.SETTINGS_VIEW))
  setTwoFactorRequirement(@AuthUser() ctx: AuthContext, @Body() dto: UpdateTwoFactorRequirementDto) {
    return this.twoFactorRequirement.setAsCeo(ctx, dto.twoFactorRequired);
  }
}
