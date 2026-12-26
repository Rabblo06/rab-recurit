import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

import { AuthenticatedRequest } from '../core-modules/auth/guards/jwt-auth.guard';
import { ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY, AdminIdentityAssertionService } from '../core-modules/platform-admin/identity-assertion/admin-identity-assertion.service';
import { PlatformAdminService } from '../core-modules/platform-admin/platform-admin.service';

/**
 * Guards every Admin Panel route: `@UseGuards(JwtAuthGuard, PlatformAdminGuard)`.
 * Unlike `PermissionGuard`, this takes no parameter and checks a dedicated
 * claim table, never a grantable `PermissionFlag` — see
 * `PlatformAdminService`'s docstring for why. Runs AFTER `JwtAuthGuard`
 * (needs `request.authContext` already attached).
 */
@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(
    private readonly platformAdmin: PlatformAdminService,
    private readonly identityAssertion: AdminIdentityAssertionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const allowed = await this.platformAdmin.isPlatformAdmin(request.authContext);
    if (!allowed) throw new ForbiddenException('You do not have access to this. Ask an administrator if you need it.');
    // PR 7, second layer: with the identity proxy on, JwtAuthGuard must have verified THIS request's assertion. A route
    // reached without it (a guard order mistake, a new transport) is refused here too.
    if (this.identityAssertion.enabled && request.authContext?.adminIdentityAssertion !== 'verified') {
      throw new ForbiddenException(ADMIN_IDENTITY_ASSERTION_REQUIRED_BODY);
    }
    return true;
  }
}
