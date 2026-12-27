import { revokeSessionsForPrivilegedGrant } from '../../platform-admin/privileged-grant-session-reset';
import { SecurityVersionService } from './security-version.service';
import { registerUserSessionCacheInvalidator, unregisterUserSessionCacheInvalidator } from './user-session-cache-invalidation';

/**
 * C1 (L3 "security-version bumps delete the cache entry right away", H13): every security-version bump that names a user,
 * an organisation or a platform-admin row deletes that user's / organisation's user-session cache entries after commit,
 * and so does the platform-admin grant's own session reset (raw SQL, so it does not go through bumpUser). Unit level: a
 * recording invalidator stands in for UserSessionCacheService (its after-commit behaviour is user-session-cache.service.spec.ts).
 */
describe('security-version bumps and the platform-admin grant → user-session cache deletes', () => {
  const recorded: Array<{ target: unknown; reason: string }> = [];
  const recorder = { afterCommit: (_m: unknown, target: unknown, reason: string) => void recorded.push({ target, reason }) };
  const manager = () => ({ increment: jest.fn(async () => undefined), queryRunner: undefined }) as never;

  beforeEach(() => {
    recorded.length = 0;
    registerUserSessionCacheInvalidator(recorder as never);
  });
  afterEach(() => unregisterUserSessionCacheInvalidator(recorder as never));

  it('bumpUser (password, status, MFA, role-set, membership, email, admin sign-out-everywhere, admin MFA reset): the user index', async () => {
    await new SecurityVersionService().bumpUser(manager(), 'user-1');
    expect(recorded).toEqual([{ target: { kind: 'user', userId: 'user-1' }, reason: 'user_security_version' }]);
  });

  it('bumpOrganisation: the organisation index', async () => {
    await new SecurityVersionService().bumpOrganisation(manager(), 'org-1');
    expect(recorded).toEqual([{ target: { kind: 'organisation', organisationId: 'org-1' }, reason: 'organisation_security_version' }]);
  });

  it('bumpPlatformAdmin: the user index', async () => {
    await new SecurityVersionService().bumpPlatformAdmin(manager(), 'user-2');
    expect(recorded).toEqual([{ target: { kind: 'user', userId: 'user-2' }, reason: 'platform_admin_security_version' }]);
  });

  it('bumpRole (role permission edit, §7 / H47 Y4): the role\'s organisation index, from the caller\'s own context', async () => {
    await new SecurityVersionService().bumpRole(manager(), 'role-1', 'org-r');
    expect(recorded).toEqual([{ target: { kind: 'organisation', organisationId: 'org-r' }, reason: 'role_permission_version' }]);
  });

  it('platform-admin grant (service and both CLIs): the target user index, after the session revoke', async () => {
    const order: string[] = [];
    const query = jest.fn(async (sql: string) => {
      order.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
      if (sql.includes('resolve_membership_for_user')) return [{ organisation_id: 'org-t' }];
      if (sql.includes('current_setting')) return [{ previous: 'org-actor' }];
      if (sql.startsWith('UPDATE core.user_session') || sql.trim().startsWith('UPDATE core.user_session')) return [[], 1];
      return [[], 0];
    });
    registerUserSessionCacheInvalidator({ afterCommit: (_m: unknown, target: unknown, reason: string) => void (order.push('cache'), recorded.push({ target, reason })) } as never);
    try {
      await revokeSessionsForPrivilegedGrant({ query } as never, 'target-user');
    } finally {
      registerUserSessionCacheInvalidator(recorder as never);
    }
    expect(recorded).toEqual([{ target: { kind: 'user', userId: 'target-user' }, reason: 'platform_admin_granted' }]);
    expect(order.indexOf('cache')).toBeGreaterThan(order.findIndex((s) => s === 'UPDATE core.user_session'));
  });
});
