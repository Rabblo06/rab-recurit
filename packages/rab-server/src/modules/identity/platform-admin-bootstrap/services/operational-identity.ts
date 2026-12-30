import { ManagerType } from '@rab/shared';
import { EntityManager } from 'typeorm';

import { invalidateUserSessionCacheAfterCommit } from '../../../../engine/core-modules/auth/services/user-session-cache-invalidation';
import { ManagerProfile } from '../../../manager/entities/manager-profile.entity';
import { ROLE_DEFS } from '../../../manager/services/manager.service';
import { OrganisationMember, Role, RolePermission, UserRole } from '../../entities';
import { loadSystemRoleDefaultPermissions } from '../../services/system-role-permissions';

/**
 * The ONE copy of "a platform admin's ordinary CEO-shaped identity in their own organisation", shared by the
 * `bootstrap-admin` command (PlatformAdminBootstrapService) and the public first-run route (FirstRunService, §117 step 3).
 *
 * Universal-self-service-onboarding checkpoint, the owner's own requirement: "Super Admin = normal authorised Crewflow
 * workspace experience + extra Admin Panel in Settings", not a platform-only console. `platform_admin` itself stays exactly as
 * narrow and separate as it already was (`core.platform_admin`, no FK to `user_role`/`role`); this grants an independent,
 * ordinary CEO role in the SAME organisation the admin's own `User` row lives in. Reuses `ManagerService.ROLE_DEFS` and the
 * role/permission-seeding shape `ManagerService.ensureRole()`/`createWithin()` use for an ordinary CEO, never a second,
 * competing role-creation path. `ManagerService` itself is NOT injected (the CLI's module graph is deliberately smaller than
 * `AppModule`); only the dependency-free `ROLE_DEFS` constant and the TypeORM entities are imported.
 *
 * Runs on the caller's transaction, under ordinary FORCE RLS, with the organisation and user already bound
 * (`TenantContextService.bindCoreIdentityGucs`). Idempotent: a no-op (returns false) once the user has any `ManagerProfile`.
 * Fails closed: an incomplete permission catalogue throws, which rolls the caller's whole transaction back.
 * Session cache (§7 write-path census): it only ADDS a role, its permissions and memberships, never removes one, so a cached
 * sign-in snapshot can only be missing the new access, never keep a removed right. It still deletes the user's cached
 * entries after the commit, so the `bootstrap-admin` self-heal of an admin who is already signed in takes effect at once
 * instead of after the cache TTL. A brand-new user (first-run, a new invited admin) has no entries; the call is then a no-op.
 */
export async function ensureOperationalIdentity(manager: EntityManager, organisationId: string, userId: string): Promise<boolean> {
  const existingProfile = await manager.findOne(ManagerProfile, { where: { userId } });
  if (existingProfile) return false;

  const def = ROLE_DEFS[ManagerType.CEO]!;
  let role = await manager.findOne(Role, { where: { organisationId, key: def.key } });
  if (!role) {
    const result = await manager.insert(Role, { organisationId, key: def.key, name: def.name, isSystem: true });
    role = await manager.findOneByOrFail(Role, { id: result.identifiers[0]!.id as string });
    // Fail closed: an incomplete catalogue must stop the caller, not mint a CEO role missing most of its access.
    const permissions = await loadSystemRoleDefaultPermissions(manager, def.key, def.permissions);
    if (permissions.length > 0) {
      await manager.insert(RolePermission, permissions.map((permission) => ({ roleId: role!.id, permissionId: permission.id, organisationId })));
    }
  }

  await manager.insert(UserRole, { userId, roleId: role.id, organisationId });
  await manager.insert(OrganisationMember, { organisationId, userId });
  await manager.insert(ManagerProfile, { organisationId, userId, type: ManagerType.CEO });
  invalidateUserSessionCacheAfterCommit(manager, { kind: 'user', userId }, 'operational_identity_granted');
  return true;
}
