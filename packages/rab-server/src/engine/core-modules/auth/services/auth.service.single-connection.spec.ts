import { BadRequestException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { PasswordResetTokenPurpose } from '@rab/shared';
import { createHash } from 'node:crypto';
import { EntityManager } from 'typeorm';

import { Organisation, User } from '../../../../modules/identity/entities';
import { PlatformAdminService } from '../../platform-admin/platform-admin.service';
import { RefreshTokenService } from '../token/services/refresh-token.service';
import { AuthService } from './auth.service';
import { OrganisationAuthProvidersService } from './organisation-auth-providers.service';

/**
 * Load-test §4.3 (HIGH, availability): `RefreshTokenService.rotate()` (now `renew()`, A10) and `AuthService.resetPassword()` asked questions
 * (is this user a platform admin? may this organisation use passwords?) through helpers that open their OWN transaction on
 * a SECOND pool connection while the caller's transaction still held its connection. ~pool-size concurrent refreshes then
 * each held one connection and waited for another: the pool deadlocked until its connection timeout and the whole API
 * (every tenant) answered 500.
 *
 * The rule tested here: while a request holds a connection in a transaction it never asks the pool for another. The fake
 * `runInTenantContext`/`dataSource.query` below behave like a pool with exactly one connection for this caller: any checkout
 * while a transaction is open throws. The services under test are the REAL `RefreshTokenService`, `PlatformAdminService`
 * and `OrganisationAuthProvidersService` (only their I/O is faked), so this pins the production call paths, not mocks of
 * them. The real-database version (a deliberately small pool, more concurrent refreshes than connections) is
 * src/__tests__/integration/refresh-pool-deadlock.integration.spec.ts.
 */

const ORG = '00000000-0000-4000-8000-0000000000aa';
const USER = '00000000-0000-4000-8000-0000000000bb';
const STRONG_PASSWORD = 'Vq8#Lr2!Xz7@Pm4$';

class SecondConnectionError extends Error {
  constructor(what: string) {
    super(
      `${what} asked the pool for a second connection while this request's transaction still holds one (load-test §4.3)`,
    );
  }
}

function qbChain(rows: unknown[]) {
  const qb: Record<string, unknown> = {};
  for (const m of ['innerJoin', 'where', 'andWhere', 'select', 'update', 'set'])
    qb[m] = () => qb;
  qb.getRawMany = async () => rows;
  qb.execute = async () => ({ affected: 1 });
  return qb;
}

function harness(
  opts: {
    roles?: string[];
    orgPasswordEnabled?: boolean;
    platformAdmin?: boolean;
    orgSuspended?: boolean;
    /** H243: the presented refresh token matches no stored row. */
    lookupMiss?: boolean;
    /** H243: what the renewal limiter's admitRefresh does (default: admits). */
    admitRefresh?: () => Promise<void>;
    /** H243 / #654 review I3: what refuseMatchedRefresh does (default: nothing). */
    refuseMatchedRefresh?: () => Promise<void>;
  } = {},
) {
  const roles = opts.roles ?? ['staff'];
  let inTransaction = false;
  let transactions = 0;

  const manager = {
    query: jest.fn(async (sql: string): Promise<unknown[]> => {
      if (sql.includes('is_active_platform_admin'))
        return [{ is_active_platform_admin: opts.platformAdmin ?? false }];
      if (sql.includes('core."user"')) return [{ '?column?': 1 }];
      if (sql.includes('application_target FROM core.refresh_token'))
        return [{ application_target: 'staff_app' }];
      // RefreshTokenService.renew()'s token row (TW-1a: raw SELECT … FOR SHARE, expiry decided by the database clock).
      if (sql.includes('FROM core.refresh_token WHERE token_hash'))
        return [
          {
            id: 'rt-1',
            family_id: 'fam-1',
            user_id: USER,
            organisation_id: ORG,
            application_target: 'staff_app',
            revoked_at: null,
            replaced_by: null,
            expires_at: new Date(Date.now() + 3_600_000),
            family_expires_at: new Date(Date.now() + 3_600_000),
            expired: false,
          },
        ];
      if (sql.includes('user_role')) return roles.map((key) => ({ key }));
      if (sql.includes('FROM core.user_session'))
        return [{ revoked_at: null, idle_expired: false, absolute_expired: false }];
      if (sql.includes('FROM core.organisation'))
        return [
          { suspended_at: opts.orgSuspended ? new Date().toISOString() : null },
        ];
      return [];
    }),
    findOne: jest.fn(async () => ({
      id: 'rt-1',
      familyId: 'fam-1',
      userId: USER,
      organisationId: ORG,
      applicationTarget: 'staff_app',
      revokedAt: null,
      replacedBy: null,
      expiresAt: new Date(Date.now() + 3_600_000),
      familyExpiresAt: new Date(Date.now() + 3_600_000),
    })),
    findOneOrFail: jest.fn(async (entity: unknown) => {
      if (entity === User)
        return {
          id: USER,
          organisationId: ORG,
          email: 'person@example.test',
          firstName: 'Pat',
        };
      if (entity === Organisation) {
        const enabled = opts.orgPasswordEnabled ?? true;
        return {
          id: ORG,
          name: 'Acme',
          passwordAuthEnabled: enabled,
          googleAuthEnabled: !enabled,
          microsoftAuthEnabled: false,
        };
      }
      throw new Error('unexpected findOneOrFail');
    }),
    findOneByOrFail: jest.fn(async () => ({ id: ORG, name: 'Acme' })),
    insert: jest.fn(async () => ({ identifiers: [{ id: 'rt-2' }] })),
    update: jest.fn(async () => ({ affected: 1 })),
    createQueryBuilder: jest.fn(() => qbChain(roles.map((key) => ({ key })))),
  } as unknown as EntityManager;

  const tenantContext = {
    runInTenantContext: jest.fn(
      async <T>(
        _ctx: unknown,
        fn: (m: EntityManager) => Promise<T>,
      ): Promise<T> => {
        if (inTransaction)
          throw new SecondConnectionError('runInTenantContext');
        inTransaction = true;
        transactions++;
        try {
          return await fn(manager);
        } finally {
          inTransaction = false;
        }
      },
    ),
  };
  const dataSource = {
    query: jest.fn(async (sql: string): Promise<unknown[]> => {
      if (inTransaction) throw new SecondConnectionError('dataSource.query');
      if (
        sql.includes('auth_find_refresh_token_org') ||
        sql.includes('auth_find_password_reset_token_org')
      )
        return opts.lookupMiss && sql.includes('auth_find_refresh_token_org') ? [] : [{ organisationId: ORG, userId: USER }];
      return [];
    }),
  };
  const env = {
    get: jest.fn((key: string) => {
      if (key === 'AUTH_PASSWORD_ENABLED' || key === 'AUTH_GOOGLE_ENABLED')
        return true;
      if (key === 'AUTH_MICROSOFT_ENABLED') return false;
      if (key === 'APP_URL') return 'https://app.example.test';
      return undefined;
    }),
  };

  const platformAdmin = new PlatformAdminService(
    tenantContext as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );
  const isPlatformAdmin = jest.spyOn(platformAdmin, 'isPlatformAdmin');
  const isPlatformAdminTx = jest.spyOn(platformAdmin, 'isPlatformAdminTx');
  const providers = new OrganisationAuthProvidersService(
    dataSource as never,
    tenantContext as never,
    env as never,
    undefined as never,
    undefined as never,
    undefined as never,
    platformAdmin,
    undefined as never,
  );
  const getEffective = jest.spyOn(providers, 'getEffective');
  const refreshTokens = new RefreshTokenService(platformAdmin);
  const resetTokens = {
    hashToken: jest.fn(() => 'reset-token-hash'),
    consume: jest.fn(async () => ({
      userId: USER,
      purpose: PasswordResetTokenPurpose.FORGOT_PASSWORD as string,
      applicationTarget: 'staff_app',
    })),
  };
  // Twenty parity (row 6): resetPassword refills the sign-in limiter AFTER its transaction. Records whether it was still open.
  const refillCalls: Array<{ email: string; ip: string | undefined; inTransaction: boolean }> = [];
  // H243: the renewal limiter's calls, in order, with whether a transaction was open at the time.
  const limiterCalls: Array<{ call: string; args: unknown[]; inTransaction: boolean; transactionsSoFar: number }> = [];
  const record = (call: string) => (...args: unknown[]) => {
    limiterCalls.push({ call, args, inTransaction, transactionsSoFar: transactions });
  };
  const loginLimiter = {
    refillAfterPasswordReset: jest.fn(async (email: string, ip: string | undefined) => {
      refillCalls.push({ email, ip, inTransaction });
    }),
    admitRefresh: jest.fn(async (...args: unknown[]) => {
      record('admitRefresh')(...args);
      if (opts.admitRefresh) await opts.admitRefresh();
    }),
    chargeUnverifiedRefresh: jest.fn(async (...args: unknown[]) => record('chargeUnverifiedRefresh')(...args)),
    refuseMatchedRefresh: jest.fn(async (...args: unknown[]) => {
      record('refuseMatchedRefresh')(...args);
      if (opts.refuseMatchedRefresh) await opts.refuseMatchedRefresh();
    }),
  };
  const auth = new AuthService(
    dataSource as never,
    tenantContext as never,
    { hash: jest.fn(async () => 'argon2id-hash') } as never,
    { sign: jest.fn(() => 'access-jwt') } as never,
    refreshTokens,
    resetTokens as never,
    {
      enqueue: jest.fn(async () => ({ id: 'outbox-1' })),
      publishAfterCommit: jest.fn(),
    } as never,
    { publish: jest.fn(async () => undefined) } as never,
    { record: jest.fn(async () => undefined) } as never,
    env as never,
    platformAdmin,
    { resolveForUser: jest.fn(async () => 'workspace-1') } as never,
    undefined as never,
    undefined as never,
    providers,
    { bumpUser: jest.fn(async () => undefined) } as never,
    loginLimiter as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
  );
  return {
    auth,
    manager,
    isPlatformAdmin,
    isPlatformAdminTx,
    getEffective,
    refillCalls,
    limiterCalls,
    tenantContext,
    transactions: () => transactions,
  };
}

describe('auth flows never ask the pool for a second connection while holding one (load-test §4.3 pool deadlock)', () => {
  describe('AuthService.refresh → RefreshTokenService.renew', () => {
    it('renews with every lookup on the open transaction: sequential transactions only, never a nested one', async () => {
      const h = harness();
      await expect(
        h.auth.refresh('presented-refresh-token', {
          userAgent: 'jest',
          ip: '127.0.0.1',
        } as never),
      ).resolves.toMatchObject({
        accessToken: 'access-jwt',
        // A10: the presented refresh token comes back unchanged, and no successor row is written.
        refreshToken: 'presented-refresh-token',
      });
      expect(h.manager.insert).not.toHaveBeenCalled();
      expect(h.isPlatformAdmin).not.toHaveBeenCalled();
      // renew()'s suspension check: the token owner, on renew's own manager.
      expect(h.isPlatformAdminTx).toHaveBeenCalledWith(h.manager, {
        userId: USER,
      });
      expect(h.transactions()).toBe(3); // pre-check, renewal, access-token roles: one after another
    });

    it('denial unchanged: a non-admin whose organisation is suspended is still refused at refresh', async () => {
      const h = harness({ orgSuspended: true });
      await expect(
        h.auth.refresh('presented-refresh-token', {} as never),
      ).rejects.toThrow('This organisation has been suspended');
      expect(h.isPlatformAdmin).not.toHaveBeenCalled();
    });

    it('exemption unchanged: a platform admin in a suspended organisation still refreshes', async () => {
      const h = harness({ orgSuspended: true, platformAdmin: true });
      await expect(
        h.auth.refresh('presented-refresh-token', {} as never),
      ).resolves.toMatchObject({ accessToken: 'access-jwt' });
      expect(h.isPlatformAdmin).not.toHaveBeenCalled();
    });
  });

  describe('H243: the sign-in renewal limit (venue Wi-Fi)', () => {
    const meta = { userAgent: 'jest', ip: '203.0.113.9' } as never;
    const PRESENTED_HASH = createHash('sha256').update('presented-refresh-token').digest('hex');

    it('a matched token is charged ONCE per (address, the row\'s user), after the lookup, before any transaction or renewal', async () => {
      const h = harness();
      await expect(h.auth.refresh('presented-refresh-token', meta)).resolves.toMatchObject({ accessToken: 'access-jwt' });
      expect(h.limiterCalls).toEqual([{ call: 'admitRefresh', args: [USER, '203.0.113.9'], inTransaction: false, transactionsSoFar: 0 }]);
    });

    it('denial: a refused renewal limit (429) never opens a transaction, never renews and never charges the unverified bucket', async () => {
      const limited = new HttpException({ code: 'REFRESH_RATE_LIMITED', retryAfter: 12 }, 429);
      const h = harness({ admitRefresh: async () => Promise.reject(limited) });
      await expect(h.auth.refresh('presented-refresh-token', meta)).rejects.toBe(limited);
      expect(h.tenantContext.runInTenantContext).not.toHaveBeenCalled();
      expect(h.manager.query).not.toHaveBeenCalled();
      expect(h.limiterCalls.map((c) => c.call)).toEqual(['admitRefresh']);
    });

    it('denial: Redis unavailable (503) refuses the renewal before any renewal work (fail closed)', async () => {
      const unavailable = new ServiceUnavailableException({ code: 'RATE_LIMIT_UNAVAILABLE', retryAfter: 5 });
      const h = harness({ admitRefresh: async () => Promise.reject(unavailable) });
      await expect(h.auth.refresh('presented-refresh-token', meta)).rejects.toBe(unavailable);
      expect(h.tenantContext.runInTenantContext).not.toHaveBeenCalled();
    });

    it('denial: an unknown token charges only the address\'s unverified bucket and is refused with the same 401 as before', async () => {
      const h = harness({ lookupMiss: true });
      await expect(h.auth.refresh('made-up-token', meta)).rejects.toThrow('Invalid refresh token');
      expect(h.limiterCalls.map((c) => [c.call, c.args])).toEqual([['chargeUnverifiedRefresh', ['203.0.113.9']]]);
      expect(h.tenantContext.runInTenantContext).not.toHaveBeenCalled();
    });

    it('denial: a matched token that is then refused (suspended organisation, 401) gives the user token back and charges that token\'s own bucket', async () => {
      const h = harness({ orgSuspended: true });
      await expect(h.auth.refresh('presented-refresh-token', meta)).rejects.toThrow('This organisation has been suspended');
      expect(h.limiterCalls.map((c) => [c.call, c.args, c.inTransaction])).toEqual([
        ['admitRefresh', [USER, '203.0.113.9'], false],
        // #654 review M2: the stored token hash (never the token) keys the refused token's own bucket.
        ['refuseMatchedRefresh', [USER, PRESENTED_HASH, '203.0.113.9'], false],
      ]);
    });

    it('#654 review I3: the 403 path (wrong application) also refunds and charges the refused token, and never renews', async () => {
      const h = harness();
      await expect(h.auth.refresh('presented-refresh-token', meta, 'manager_web')).rejects.toMatchObject({ status: 403 });
      expect(h.limiterCalls.map((c) => [c.call, c.args])).toEqual([
        ['admitRefresh', [USER, '203.0.113.9']],
        ['refuseMatchedRefresh', [USER, PRESENTED_HASH, '203.0.113.9']],
      ]);
      expect(h.transactions()).toBe(1); // the pre-check only: renew() never ran
    });

    it('#654 review I3: Redis down inside refuseMatchedRefresh answers the 503 (fail closed), never the refusal, and renews nothing', async () => {
      const unavailable = new ServiceUnavailableException({ code: 'RATE_LIMIT_UNAVAILABLE', retryAfter: 5 });
      const h = harness({ refuseMatchedRefresh: async () => Promise.reject(unavailable) });
      await expect(h.auth.refresh('presented-refresh-token', meta, 'manager_web')).rejects.toBe(unavailable);
      expect(h.transactions()).toBe(1);
      expect(h.manager.insert).not.toHaveBeenCalled();
      expect(h.manager.update).not.toHaveBeenCalled();
    });
  });

  describe('AuthService.resetPassword', () => {
    it('reads the platform-admin answer and the organisation flags on its own transaction (one transaction in total)', async () => {
      const h = harness();
      await expect(
        h.auth.resetPassword({
          token: 'reset-token',
          newPassword: STRONG_PASSWORD,
        }),
      ).resolves.toMatchObject({ applicationTarget: 'staff_app' });
      expect(h.isPlatformAdmin).not.toHaveBeenCalled();
      expect(h.getEffective).not.toHaveBeenCalled();
      expect(h.isPlatformAdminTx).toHaveBeenCalledWith(h.manager, {
        userId: USER,
      });
      expect(h.transactions()).toBe(1);
    });

    it('Twenty parity (row 6): a committed reset refills the sign-in limiter once, after the transaction, with the email and client IP', async () => {
      const h = harness();
      await h.auth.resetPassword({ token: 'reset-token', newPassword: STRONG_PASSWORD }, { ip: '203.0.113.9' });
      expect(h.refillCalls).toEqual([{ email: 'person@example.test', ip: '203.0.113.9', inTransaction: false }]);
    });

    it('a refused reset refills nothing (denial)', async () => {
      const h = harness({ orgPasswordEnabled: false, roles: ['manager'] });
      await expect(h.auth.resetPassword({ token: 'reset-token', newPassword: STRONG_PASSWORD }, { ip: '203.0.113.9' })).rejects.toThrow(BadRequestException);
      const weak = harness();
      await expect(weak.auth.resetPassword({ token: 'reset-token', newPassword: 'short' }, { ip: '203.0.113.9' })).rejects.toThrow(BadRequestException);
      expect(h.refillCalls).toEqual([]);
      expect(weak.refillCalls).toEqual([]);
    });

    it('CF-06 denial unchanged: organisation password sign-in off, a manager-tier identity is refused (no password set)', async () => {
      const h = harness({ orgPasswordEnabled: false, roles: ['manager'] });
      await expect(
        h.auth.resetPassword({
          token: 'reset-token',
          newPassword: STRONG_PASSWORD,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(h.manager.update).not.toHaveBeenCalled();
      expect(h.isPlatformAdmin).not.toHaveBeenCalled();
    });

    it('CF-06 exemption unchanged: organisation password sign-in off, a staff-only identity may still recover', async () => {
      const h = harness({ orgPasswordEnabled: false, roles: ['staff'] });
      await expect(
        h.auth.resetPassword({
          token: 'reset-token',
          newPassword: STRONG_PASSWORD,
        }),
      ).resolves.toMatchObject({ applicationTarget: 'staff_app' });
      expect(h.manager.update).toHaveBeenCalledWith(User, USER, {
        passwordHash: 'argon2id-hash',
        mustResetPassword: false,
      });
    });

    it('a platform admin is never given the mobile-workforce exemption (decided on the same transaction)', async () => {
      const h = harness({
        orgPasswordEnabled: false,
        roles: ['staff'],
        platformAdmin: true,
      });
      await expect(
        h.auth.resetPassword({
          token: 'reset-token',
          newPassword: STRONG_PASSWORD,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(h.isPlatformAdmin).not.toHaveBeenCalled();
    });
  });
});
