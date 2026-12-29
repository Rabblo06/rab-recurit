import { UnauthorizedException } from '@nestjs/common';
import { EntityManager, IsNull } from 'typeorm';

import { RefreshToken } from '../../../identity/entities';
import { absoluteSessionTtlMsFor } from '../../session-policy';
import { RefreshTokenService } from './refresh-token.service';
import { registerUserSessionCacheInvalidator, unregisterUserSessionCacheInvalidator } from '../../services/user-session-cache-invalidation';

const MANAGER_WEB_TTL_MS = absoluteSessionTtlMsFor(['manager'], 'manager_web');
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Chainable `createQueryBuilder().update().set().where().execute()` mock (used by the revoke paths). `renew()` must never call it. */
function buildQueryBuilder(executeResult: { affected: number } = { affected: 1 }) {
  const qb = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue(executeResult),
  };
  return qb;
}

function buildManager(overrides: Partial<EntityManager> = {}, qbExecuteResult?: { affected: number }): EntityManager {
  const qb = buildQueryBuilder(qbExecuteResult);
  return {
    insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 'new-token-id' }] }),
    findOne: jest.fn(),
    update: jest.fn().mockResolvedValue(undefined),
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    // P1B: `issue()`/`revokeFamily()`/`revokeAllForUser()` now also raw-query `core.user_session`
    // (the first-class session aggregate) — this default stub covers every existing test here
    // that doesn't care about that call; tests that DO care override it explicitly.
    query: jest.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as EntityManager & { createQueryBuilder: () => typeof qb };
}

/**
 * P2.8 — `renew()`'s organisation-suspension check asks whether the token's user is a platform admin. Load-test §4.3: it
 * must ask on the renewal's OWN transaction (`isPlatformAdminTx(manager, ...)`); `isPlatformAdmin()` opens a second
 * transaction on a second pool connection and deadlocked the pool under concurrent refreshes, so this fake throws if it is
 * ever called.
 */
const platformAdminMocks = {
  isPlatformAdmin: jest.fn(async () => {
    throw new Error('renew() must not open a second transaction (isPlatformAdmin); use isPlatformAdminTx(manager, ...)');
  }),
  isPlatformAdminTx: jest.fn(async (_manager: EntityManager, _ctx: { userId: string }) => false),
};
const fakePlatformAdmin = platformAdminMocks as unknown as import('../../../platform-admin/platform-admin.service').PlatformAdminService;

describe('RefreshTokenService', () => {
  const service = new RefreshTokenService(fakePlatformAdmin);

  describe('issue', () => {
    it('inserts a hashed token, never the raw one', async () => {
      const manager = buildManager();
      const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'manager_web', roles: ['manager'] });

      expect(manager.insert).toHaveBeenCalledWith(
        RefreshToken,
        expect.objectContaining({ organisationId: 'org-1', userId: 'user-1' }),
      );
      const insertedArg = (manager.insert as jest.Mock).mock.calls[0][1];
      expect(insertedArg.tokenHash).not.toBe(result.token);
      expect(insertedArg.tokenHash).toHaveLength(64); // sha256 hex
      expect(result.token).toHaveLength(64); // 32 random bytes, hex
    });

    it('generates a new familyId when none is given, reuses one when given', async () => {
      const manager = buildManager();
      const fresh = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'manager_web', roles: ['manager'] });
      const reused = await service.issue(manager, {
        organisationId: 'org-1',
        userId: 'user-1',
        familyId: fresh.familyId,
        familyExpiresAt: fresh.familyExpiresAt,
      });
      expect(reused.familyId).toBe(fresh.familyId);
    });

    it('PHASE 10 §2: fails closed — a genuinely new family with no known application target has no defined session policy', async () => {
      const manager = buildManager();
      await expect(service.issue(manager, { organisationId: 'org-1', userId: 'user-1' })).rejects.toThrow(UnauthorizedException);
    });

    it('PHASE 10: fails closed — a genuinely new family with an application target but no known roles has no defined session policy either', async () => {
      const manager = buildManager();
      await expect(
        service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'manager_web' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('starts the 180-day absolute-session clock for manager_web', async () => {
      const manager = buildManager();
      const before = Date.now();
      const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'manager_web', roles: ['manager'] });
      const after = Date.now();

      expect(result.familyExpiresAt.getTime()).toBeGreaterThanOrEqual(before + MANAGER_WEB_TTL_MS);
      expect(result.familyExpiresAt.getTime()).toBeLessThanOrEqual(after + MANAGER_WEB_TTL_MS);
    });

    it('owner 2026-12-26: phones and platform admins get the same 180 days / 30 days idle as manager web (were 90 d / 7 d and 24 h / 30 min)', async () => {
      const cases = [
        { applicationTarget: 'staff_app' as const, roles: ['staff'], isPlatformAdmin: false },
        { applicationTarget: 'venue_manager_app' as const, roles: ['venue_manager'], isPlatformAdmin: false },
        { applicationTarget: 'manager_web' as const, roles: ['manager'], isPlatformAdmin: true },
        { applicationTarget: 'staff_app' as const, roles: ['manager'], isPlatformAdmin: true },
      ];
      for (const c of cases) {
        const query = jest.fn().mockResolvedValue([]);
        const manager = buildManager({ query } as never);
        const before = Date.now();
        const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', ...c });
        const after = Date.now();
        expect(result.familyExpiresAt.getTime()).toBeGreaterThanOrEqual(before + 180 * ONE_DAY_MS);
        expect(result.familyExpiresAt.getTime()).toBeLessThanOrEqual(after + 180 * ONE_DAY_MS);
        // The new session row's idle deadline: 30 days, admin or not (bound parameter $10 of the user_session INSERT).
        const sessionInsert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO core.user_session'))!;
        const idleExpiresAt = (sessionInsert[1] as unknown[])[9] as Date;
        expect(idleExpiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * ONE_DAY_MS);
        expect(idleExpiresAt.getTime()).toBeLessThanOrEqual(after + 30 * ONE_DAY_MS);
      }
    });

    it('A10: the one refresh-token row lives exactly as long as its session (expiresAt = familyExpiresAt, no 30-day per-token TTL)', async () => {
      const manager = buildManager();
      const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'staff_app', roles: ['staff'] });
      expect(result.expiresAt.getTime()).toBe(result.familyExpiresAt.getTime());
      const insertedArg = (manager.insert as jest.Mock).mock.calls[0][1];
      expect(insertedArg.expiresAt.getTime()).toBe(insertedArg.familyExpiresAt.getTime());
    });

    it('reuses the SAME familyExpiresAt when one is passed, never recomputing it — the fix for the unbounded-session bug', async () => {
      const manager = buildManager();
      const originalFamilyExpiresAt = new Date(Date.now() + 60_000); // an old family, 1 minute from its absolute deadline
      const result = await service.issue(manager, {
        organisationId: 'org-1',
        userId: 'user-1',
        familyExpiresAt: originalFamilyExpiresAt,
      });

      expect(result.familyExpiresAt.getTime()).toBe(originalFamilyExpiresAt.getTime());
    });

    it('expiresAt equals a passed familyExpiresAt', async () => {
      const manager = buildManager();
      const nearFamilyDeadline = new Date(Date.now() + 60_000);
      const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', familyExpiresAt: nearFamilyDeadline });
      expect(result.expiresAt.getTime()).toBe(nearFamilyDeadline.getTime());
    });
  });

  describe('renew (A10: no rotation, Twenty parity)', () => {
    const liveRow = (over: Record<string, unknown> = {}) => ({
      id: 'rt-1', family_id: 'fam-1', user_id: 'user-1', organisation_id: 'org-1', application_target: 'staff_app',
      revoked_at: null, replaced_by: null, expires_at: new Date(Date.now() + 3_600_000), family_expires_at: new Date(Date.now() + 3_600_000),
      expired: false,
      ...over,
    });
    const liveSession = { revoked_at: null, idle_expired: false, absolute_expired: false };
    /** Routes renew()'s statements: the token row, then its session row, then (non-admins) the organisation. */
    const renewQuery = (row: Record<string, unknown> | null, session: Record<string, unknown> | null = liveSession, org: Record<string, unknown> = { suspended_at: null }) =>
      jest.fn(async (sql: string, _params?: unknown[]) => {
        if (sql.includes('FROM core.refresh_token')) return row ? [row] : [];
        if (sql.includes('FROM core.user_session')) return session ? [session] : [];
        if (sql.includes('FROM core.organisation')) return [org];
        return [];
      });

    beforeEach(() => {
      platformAdminMocks.isPlatformAdmin.mockClear();
      platformAdminMocks.isPlatformAdminTx.mockReset().mockResolvedValue(false);
    });

    it('throws Unauthorized for an unknown token', async () => {
      const manager = buildManager({ query: renewQuery(null) } as never);
      await expect(service.renew(manager, 'nonexistent')).rejects.toThrow(UnauthorizedException);
    });

    it('locks the token row FOR SHARE (TW-1a), then the session row FOR SHARE (TW-1b) — the order every revoke path writes in', async () => {
      const query = renewQuery(liveRow());
      const manager = buildManager({ query } as never);
      await service.renew(manager, 'valid-token');
      const sqls = query.mock.calls.map(([sql]) => sql);
      const tokenIndex = sqls.findIndex((sql) => sql.includes('FROM core.refresh_token'));
      const sessionIndex = sqls.findIndex((sql) => sql.includes('FROM core.user_session'));
      expect(tokenIndex).toBe(0);
      expect(sessionIndex).toBe(1);
      expect(sqls[0]).toMatch(/WHERE token_hash = \$1 FOR SHARE$/);
      expect(sqls[1]).toMatch(/FOR SHARE\s*$/);
      expect(query.mock.calls[1]![1]).toEqual(['fam-1']);
      expect(manager.findOne).not.toHaveBeenCalled();
    });

    it('L1: expiry is decided by the database clock (now() in the token SELECT), never Date.now()', async () => {
      const query = renewQuery(liveRow());
      await service.renew(buildManager({ query } as never), 'valid-token');
      expect(query.mock.calls[0]![0]).toContain('(expires_at <= now() OR family_expires_at <= now()) AS expired');
      // A row whose timestamps look live to the API clock is still refused when the database says it has expired…
      await expect(service.renew(buildManager({ query: renewQuery(liveRow({ expired: true })) } as never), 't')).rejects.toThrow('Refresh token expired');
      // …and one that looks expired to a skewed API clock still renews when the database says it is live.
      const skewed = liveRow({ expires_at: new Date(Date.now() - 60_000), family_expires_at: new Date(Date.now() - 60_000), expired: false });
      await expect(service.renew(buildManager({ query: renewQuery(skewed) } as never), 't')).resolves.toMatchObject({ familyId: 'fam-1' });
    });

    it('L1: a missing session row is refused by default and with requireSessionRow, accepted only with requireSessionRow: false', async () => {
      await expect(service.renew(buildManager({ query: renewQuery(liveRow(), null) } as never), 't')).rejects.toThrow('Please sign in again.');
      await expect(service.renew(buildManager({ query: renewQuery(liveRow(), null) } as never), 't', { requireSessionRow: true })).rejects.toThrow('Please sign in again.');
      await expect(service.renew(buildManager({ query: renewQuery(liveRow(), null) } as never), 't', { requireSessionRow: false })).resolves.toMatchObject({ familyId: 'fam-1' });
    });

    it('writes nothing: no successor row, no replaced_by claim, no update of any kind', async () => {
      const manager = buildManager({ query: renewQuery(liveRow()) } as never);
      const result = await service.renew(manager, 'valid-token');
      expect(manager.insert).not.toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.createQueryBuilder).not.toHaveBeenCalled();
      const sqls = (manager.query as jest.Mock).mock.calls.map(([sql]) => String(sql));
      expect(sqls.some((sql) => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql.replace(/FOR SHARE/g, '')))).toBe(false);
      expect(result).toMatchObject({ userId: 'user-1', organisationId: 'org-1', familyId: 'fam-1', applicationTarget: 'staff_app' });
    });

    it('the same token renews twice in a row (presenting it again is normal, not reuse)', async () => {
      const manager = buildManager({ query: renewQuery(liveRow()) } as never);
      await expect(service.renew(manager, 'valid-token')).resolves.toMatchObject({ familyId: 'fam-1' });
      await expect(service.renew(manager, 'valid-token')).resolves.toMatchObject({ familyId: 'fam-1' });
    });

    it('returns the row expiry and the unchanged absolute deadline (never recomputed, never sliding)', async () => {
      const familyExpiresAt = new Date(Date.now() + 12 * 3_600_000);
      const manager = buildManager({ query: renewQuery(liveRow({ expires_at: familyExpiresAt, family_expires_at: familyExpiresAt })) } as never);
      const result = await service.renew(manager, 'valid-token');
      expect(result.familyExpiresAt.getTime()).toBe(familyExpiresAt.getTime());
      expect(result.expiresAt.getTime()).toBe(familyExpiresAt.getTime());
      expect(result.familyExpiresAt.getTime()).not.toBe(Date.now() + MANAGER_WEB_TTL_MS);
    });

    it.each([
      ['revoked token', liveRow({ revoked_at: new Date() }), liveSession],
      ['pre-A10 token that was rotated away', liveRow({ revoked_at: new Date(), replaced_by: 'rt-2' }), liveSession],
      ['replaced_by set without revoked_at (fail closed)', liveRow({ replaced_by: 'rt-2' }), liveSession],
      ['token past its own expiry (database clock)', liveRow({ expired: true }), liveSession],
      ['session revoked', liveRow(), { ...liveSession, revoked_at: new Date().toISOString() }],
      ['session idle past 30 days', liveRow(), { ...liveSession, idle_expired: true }],
      ['session past its absolute deadline (database clock)', liveRow(), { ...liveSession, absolute_expired: true }],
      ['session row missing (cutover rule, default)', liveRow(), null],
    ])('refuses with 401 and revokes nothing: %s', async (_label, row, session) => {
      const manager = buildManager({ query: renewQuery(row, session) } as never);
      await expect(service.renew(manager, 'token')).rejects.toThrow(UnauthorizedException);
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.createQueryBuilder).not.toHaveBeenCalled();
      const sqls = (manager.query as jest.Mock).mock.calls.map(([sql]) => String(sql));
      expect(sqls.some((sql) => /\bUPDATE\b/i.test(sql))).toBe(false);
    });

    it('asks the platform-admin question on the renewal transaction itself, never through isPlatformAdmin() (load-test §4.3)', async () => {
      const manager = buildManager({ query: renewQuery(liveRow()) } as never);
      await service.renew(manager, 'valid-token');
      expect(platformAdminMocks.isPlatformAdminTx).toHaveBeenCalledTimes(1);
      expect(platformAdminMocks.isPlatformAdminTx.mock.calls[0]![0]).toBe(manager);
      expect(platformAdminMocks.isPlatformAdminTx.mock.calls[0]![1]).toEqual({ userId: 'user-1' });
      expect(platformAdminMocks.isPlatformAdmin).not.toHaveBeenCalled();
    });

    it('a non-admin in a suspended organisation is refused; the suspension read runs on the same manager', async () => {
      const query = renewQuery(liveRow(), liveSession, { suspended_at: new Date().toISOString() });
      const manager = buildManager({ query } as never);
      await expect(service.renew(manager, 'valid-token')).rejects.toThrow('This organisation has been suspended');
      expect(query).toHaveBeenCalledWith(expect.stringContaining('core.organisation'), ['org-1']);
    });

    it('a platform admin in a suspended organisation still renews (the organisation row is not even read)', async () => {
      platformAdminMocks.isPlatformAdminTx.mockResolvedValue(true);
      const query = renewQuery(liveRow(), liveSession, { suspended_at: new Date().toISOString() });
      const manager = buildManager({ query } as never);
      await expect(service.renew(manager, 'valid-token')).resolves.toMatchObject({ userId: 'user-1' });
      expect(query).not.toHaveBeenCalledWith(expect.stringContaining('core.organisation'), expect.anything());
    });
  });

  describe('revokeFamily', () => {
    it('revokes every token in the family', async () => {
      const update = jest.fn().mockResolvedValue(undefined);
      const manager = buildManager({ update });
      await service.revokeFamily(manager, 'fam-1');
      expect(update).toHaveBeenCalledWith(RefreshToken, { familyId: 'fam-1', revokedAt: IsNull() }, { revokedAt: expect.any(Date) });
    });

    it('XP-09 Q6: stamps only rows not yet revoked (first revocation wins; an existing revoked_at is never rewritten)', async () => {
      const update = jest.fn().mockResolvedValue(undefined);
      await service.revokeFamily(buildManager({ update }), 'fam-1');
      const [, where] = update.mock.calls[0];
      expect(where).toEqual({ familyId: 'fam-1', revokedAt: IsNull() });
    });
  });

  describe('revokeAllForUser', () => {
    it('XP-09 Q6: revokes every token of the user that is not yet revoked, never rewriting an existing revoked_at', async () => {
      const update = jest.fn().mockResolvedValue(undefined);
      await service.revokeAllForUser(buildManager({ update }), 'user-1', 'password_changed');
      expect(update).toHaveBeenCalledWith(RefreshToken, { userId: 'user-1', revokedAt: IsNull() }, { revokedAt: expect.any(Date) });
    });
  });

  // ---------------------------------------------------------------------------------------------- P0.2 (FULL-ARCHITECTURE-UPGRADE-PLAN.md §8A.2)
  describe('revokeByToken — logout must be bound to the caller\'s own session, never an arbitrary presented token', () => {
    it("revokes the family when the presented token's resolved owner matches the caller", async () => {
      const update = jest.fn().mockResolvedValue(undefined);
      const manager = buildManager({
        update,
        findOne: jest.fn().mockResolvedValue({ id: 'rt-1', familyId: 'fam-1', userId: 'user-a' }),
      });

      const outcome = await service.revokeByToken(manager, 'a-own-token', 'user-a');

      expect(outcome).toBe('revoked');
      expect(update).toHaveBeenCalledWith(RefreshToken, { familyId: 'fam-1', revokedAt: IsNull() }, { revokedAt: expect.any(Date) });
    });

    it("the EXACT exploit this closes: an authenticated caller presenting a DIFFERENT user's refresh token at logout must NOT revoke it", async () => {
      const update = jest.fn().mockResolvedValue(undefined);
      const manager = buildManager({
        update,
        findOne: jest.fn().mockResolvedValue({ id: 'rt-1', familyId: 'fam-b', userId: 'user-b' }), // B's session
      });

      // Authenticated as A, presenting B's token.
      const outcome = await service.revokeByToken(manager, 'b-token-obtained-somehow', 'user-a');

      expect(outcome).toBe('mismatch');
      expect(update).not.toHaveBeenCalled(); // B's session is untouched
    });

    it('is idempotent on an unknown/already-invalid token — a no-op, never an error', async () => {
      const update = jest.fn().mockResolvedValue(undefined);
      const manager = buildManager({ update, findOne: jest.fn().mockResolvedValue(null) });

      const outcome = await service.revokeByToken(manager, 'does-not-exist', 'user-a');

      expect(outcome).toBe('not-found');
      expect(update).not.toHaveBeenCalled();
    });
  });
});

describe('RefreshTokenService — C1: every revoke deletes the user-session cache entries right after commit (H13)', () => {
  const service = new RefreshTokenService(fakePlatformAdmin);
  const recorded: Array<{ target: unknown; reason: string; manager: unknown }> = [];
  const recorder = { afterCommit: (manager: unknown, target: unknown, reason: string) => void recorded.push({ manager, target, reason }) };

  beforeEach(() => {
    recorded.length = 0;
    registerUserSessionCacheInvalidator(recorder as never);
  });
  afterEach(() => unregisterUserSessionCacheInvalidator(recorder as never));

  it('revokeFamily (logout, reuse, single-session revoke): by session id, on the revoke’s own transaction', async () => {
    const manager = buildManager();
    await service.revokeFamily(manager, 'family-1', 'logout');
    expect(recorded).toEqual([{ manager, target: { kind: 'session', sessionId: 'family-1' }, reason: 'logout' }]);
  });

  it('revokeByToken (logout by refresh token) goes through revokeFamily: by session id', async () => {
    const manager = buildManager({ findOne: jest.fn().mockResolvedValue({ familyId: 'family-2', userId: 'user-1' }) as never });
    await service.revokeByToken(manager, 'raw-token', 'user-1');
    expect(recorded.map((r) => r.target)).toEqual([{ kind: 'session', sessionId: 'family-2' }]);
  });

  it('a refused logout (another user’s token) deletes nothing', async () => {
    const manager = buildManager({ findOne: jest.fn().mockResolvedValue({ familyId: 'family-3', userId: 'someone-else' }) as never });
    await service.revokeByToken(manager, 'raw-token', 'user-1');
    expect(recorded).toEqual([]);
  });

  it('revokeAllForUser (password change/reset, MFA change, email change, suspension, deletion): the user index', async () => {
    const manager = buildManager();
    await service.revokeAllForUser(manager, 'user-1', 'password_changed');
    expect(recorded).toEqual([{ manager, target: { kind: 'user', userId: 'user-1' }, reason: 'password_changed' }]);
  });

  it('revokeAllForUserExcept (log out other devices): the user index (the kept session just reads PostgreSQL once)', async () => {
    const manager = buildManager();
    await service.revokeAllForUserExcept(manager, 'user-1', 'family-keep', 'revoked_by_user');
    expect(recorded.map((r) => r.target)).toEqual([{ kind: 'user', userId: 'user-1' }]);
  });

  it('revokeAllForOrganisation (organisation suspension): the organisation index, that organisation only', async () => {
    const manager = buildManager();
    await service.revokeAllForOrganisation(manager, 'org-a', 'organisation_suspended');
    expect(recorded).toEqual([{ manager, target: { kind: 'organisation', organisationId: 'org-a' }, reason: 'organisation_suspended' }]);
  });

  it('the cache hook is called AFTER the revoke’s own statements (it registers on the transaction; it never deletes first)', async () => {
    const order: string[] = [];
    const manager = buildManager({
      update: jest.fn(async () => void order.push('update')) as never,
      query: jest.fn(async () => (order.push('query'), [])) as never,
    });
    registerUserSessionCacheInvalidator({ afterCommit: () => void order.push('cache') } as never);
    try {
      await service.revokeFamily(manager, 'family-1', 'logout');
    } finally {
      registerUserSessionCacheInvalidator(recorder as never);
    }
    expect(order[order.length - 1]).toBe('cache');
    expect(order.indexOf('cache')).toBeGreaterThan(order.indexOf('update'));
  });
});
