import { EntityManager } from 'typeorm';

import { RefreshToken } from '../identity/entities';
import { AdminUsersService } from '../platform-admin/admin-users.service';
import { MfaManagementService } from './services/mfa-management.service';
import { PasswordSessionRevocationService } from './services/password-session-revocation.service';
import { RefreshTokenService } from './token/services/refresh-token.service';

/**
 * #499 security review M1 (TW-1b revision 2): statement order inside each revoke path. `renew()` locks refresh_token,
 * then user_session; every path must WRITE them in that same order, and none may row-lock user_session first. The
 * two-connection races themselves (no 40P01, revoke commits, next refresh 401) are in
 * __tests__/integration/refresh-renew-lock-order.integration.spec.ts; the repository-wide rule in
 * session-revoke-lock-order.arch.spec.ts.
 *
 * This is the runtime check, and it covers only the paths listed here: EVERY NEW REVOKE PATH (any code that revokes a
 * refresh_token or a user_session row, raw SQL or TypeORM, in a service, job, CLI command or migration function) MUST
 * get a case in this file. The arch spec only catches statement shapes it can see in source text.
 */
type Step = 'token-revoke' | 'session-revoke' | 'session-lock' | 'other';

function classify(sql: string): Step {
  if (/UPDATE core\.refresh_token\s+SET\s+revoked_at/.test(sql)) return 'token-revoke';
  if (/UPDATE core\.user_session\s+SET\s+revoked_at/.test(sql)) return 'session-revoke';
  if (/FROM core\.user_session/.test(sql) && /\bFOR\s+(UPDATE|SHARE|NO KEY UPDATE)\b(?!\s+OF\b)/.test(sql)) return 'session-lock';
  return 'other';
}

function recordingManager(respond: (sql: string) => unknown = () => []) {
  const steps: Step[] = [];
  const manager = {
    query: jest.fn(async (sql: string) => {
      const step = classify(sql);
      if (step !== 'other') steps.push(step);
      if (step === 'token-revoke' || step === 'session-revoke') return [[], 1];
      return respond(sql);
    }),
    update: jest.fn(async (entity: unknown) => {
      if (entity === RefreshToken) steps.push('token-revoke');
      return { affected: 1 };
    }),
    findOne: jest.fn(async () => null),
  };
  return { manager: manager as unknown as EntityManager, steps };
}

const platformAdminFake = { isPlatformAdmin: jest.fn(async () => true), isPlatformAdminTx: jest.fn(async () => false) };
const TARGET = '00000000-0000-4000-8000-0000000000b1';
const actor = { userId: '00000000-0000-4000-8000-0000000000a1', organisationId: 'org-admin', workspaceId: null, role: '', sessionId: 'sid-admin' };

describe('revoke paths write refresh_token before user_session (one lock order with renew)', () => {
  it('admin "sign out everywhere" (AdminUsersService.revokeSessions)', async () => {
    const { manager, steps } = recordingManager((sql) => {
      if (sql.includes('resolve_membership_for_user')) return [{ organisation_id: 'org-target' }];
      if (sql.includes('FROM core."user"')) return [{ id: TARGET }];
      return [];
    });
    const service = new AdminUsersService(
      { runInTenantContext: (_ctx: unknown, fn: (m: EntityManager) => Promise<unknown>) => fn(manager) } as never,
      platformAdminFake as never,
      { record: jest.fn(async () => undefined) } as never,
      { assertRecentStepUp: jest.fn(async () => undefined) } as never,
      { bumpUser: jest.fn(async () => undefined) } as never,
      { get: () => undefined } as never,
    );
    await expect(service.revokeSessions(actor, TARGET, 'lost laptop')).resolves.toEqual({ revokedSessions: 1, revokedRefreshTokens: 1 });
    expect(steps).toEqual(['token-revoke', 'session-revoke']);
  });

  it('admin MFA reset (MfaManagementService.adminReset)', async () => {
    const { manager, steps } = recordingManager((sql) => (sql.includes('resolve_membership_for_user') ? [{ organisation_id: 'org-target' }] : []));
    const service = new MfaManagementService(
      { runInTenantContext: (_ctx: unknown, fn: (m: EntityManager) => Promise<unknown>) => fn(manager) } as never,
      { state: jest.fn(async () => ({ totpEnabled: true })), disable: jest.fn(async () => true) } as never,
      { assertProofOrRecentStepUp: jest.fn(async () => undefined) } as never,
      undefined as never,
      undefined as never,
      { record: jest.fn(async () => undefined) } as never,
      undefined as never,
      { bumpUser: jest.fn(async () => undefined) } as never,
      platformAdminFake as never,
      { get: () => undefined } as never,
      { admitAdminMfaReset: jest.fn(async () => undefined) } as never,
      { enqueue: jest.fn(async () => ({ id: 'notice-1', organisationId: 'org-target' })), publish: jest.fn() } as never,
      undefined as never,
      // issuedCodes and organisationRequirement (constructor params 14 and 15, on main since 7b1601afc / 7ffa2645f).
      // The issued-code revoke is not part of the refresh_token -> user_session order this test pins.
      { revokeAllForUser: jest.fn(async () => undefined) } as never,
      undefined as never,
    );
    await expect(service.adminReset(actor as never, TARGET, { reason: 'lost phone' })).resolves.toEqual({ reset: true, revokedSessions: 1 });
    expect(steps).toEqual(['token-revoke', 'session-revoke']);
  });

  it('password sign-in disabled (PasswordSessionRevocationService): no session row lock first; each family token then session', async () => {
    const sessions = [
      { id: 'fam-1', user_id: 'u-1', application_target: 'manager_web' },
      { id: 'fam-2', user_id: 'u-2', application_target: 'manager_web' },
    ];
    const { manager, steps } = recordingManager((sql) => {
      if (/FROM core\.user_session\s+WHERE organisation_id/.test(sql)) return sessions;
      if (sql.includes('user_role')) return [{ key: 'manager' }];
      if (sql.includes('is_active_platform_admin')) return [{ admin: false }];
      return [];
    });
    const service = new PasswordSessionRevocationService(new RefreshTokenService(platformAdminFake as never), { record: jest.fn(async () => undefined) } as never);
    await expect(service.revokeForPasswordSignInDisabled(manager, actor as never, 'org-target')).resolves.toBe(2);
    expect(steps).toEqual(['token-revoke', 'session-revoke', 'token-revoke', 'session-revoke']);
    expect(steps).not.toContain('session-lock');
  });

  it('a session already revoked concurrently is not counted (revokeFamily reports whether IT ended the session)', async () => {
    const { manager } = recordingManager((sql) => (/FROM core\.user_session\s+WHERE organisation_id/.test(sql) ? [{ id: 'fam-1', user_id: 'u-1', application_target: 'manager_web' }] : sql.includes('user_role') ? [{ key: 'manager' }] : sql.includes('is_active_platform_admin') ? [{ admin: false }] : []));
    (manager.query as jest.Mock).mockImplementation(async (sql: string) => {
      if (/UPDATE core\.user_session\s+SET\s+revoked_at/.test(sql)) return [[], 0];
      if (/FROM core\.user_session\s+WHERE organisation_id/.test(sql)) return [{ id: 'fam-1', user_id: 'u-1', application_target: 'manager_web' }];
      if (sql.includes('user_role')) return [{ key: 'manager' }];
      if (sql.includes('is_active_platform_admin')) return [{ admin: false }];
      return [];
    });
    const service = new PasswordSessionRevocationService(new RefreshTokenService(platformAdminFake as never), { record: jest.fn(async () => undefined) } as never);
    await expect(service.revokeForPasswordSignInDisabled(manager, actor as never, 'org-target')).resolves.toBe(0);
  });

  describe('RefreshTokenService revoke methods', () => {
    const service = new RefreshTokenService(platformAdminFake as never);
    it.each([
      ['revokeFamily', (m: EntityManager) => service.revokeFamily(m, 'fam-1', 'logout')],
      ['revokeAllForUser', (m: EntityManager) => service.revokeAllForUser(m, 'u-1', 'password_changed')],
      ['revokeAllForUserExcept', (m: EntityManager) => service.revokeAllForUserExcept(m, 'u-1', 'fam-keep', 'revoked_by_user')],
      ['revokeAllForOrganisation', (m: EntityManager) => service.revokeAllForOrganisation(m, 'org-1', 'organisation_suspended')],
    ])('%s', async (_name, run) => {
      const { manager, steps } = recordingManager();
      await run(manager);
      expect(steps).toEqual(['token-revoke', 'session-revoke']);
    });
  });
});
