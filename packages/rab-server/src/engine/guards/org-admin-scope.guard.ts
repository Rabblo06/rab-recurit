import { CanActivate, ExecutionContext, Injectable, NotFoundException } from '@nestjs/common';

import { AuthenticatedRequest } from '../core-modules/auth/guards/jwt-auth.guard';
import { PermissionsService } from '../core-modules/permissions/permissions.service';

/**
 * Owner decision 101 (2026-12-09), layer 1: the organisation-admin routes (everything behind `manager.manage` that reaches
 * across the organisation's workspaces) refuse a caller with NO workspace bound unless that caller holds an EXPLICIT
 * per-user `grant` of `manager.manage`; the CEO system role's default flag does not count. 404, never 403: the records of
 * other workspaces are outside that caller's scope. Stacked AFTER `PermissionGuard(MANAGER_MANAGE)`, which still decides
 * the flag itself. The services re-check the same rule (PermissionsService.assertOrgAdminScopeTx), so jobs and other
 * services that call them directly meet it too.
 */
@Injectable()
export class OrgAdminScopeGuard implements CanActivate {
  constructor(private readonly permissionsService: PermissionsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const ctx = context.switchToHttp().getRequest<AuthenticatedRequest>().authContext;
    if (!ctx) throw new NotFoundException('Not found.');
    if (await this.permissionsService.orgAdminScopeAllowed(ctx)) return true;
    throw new NotFoundException('Not found.');
  }
}
