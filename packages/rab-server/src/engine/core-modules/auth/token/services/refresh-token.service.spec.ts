import { UnauthorizedException } from '@nestjs/common';
import { EntityManager, IsNull } from 'typeorm';

import { RefreshToken } from '../../../identity/entities';
import { absoluteSessionTtlMsFor } from '../../session-policy';
import { RefreshTokenReuseError } from './refresh-token-reuse.error';
import { REFRESH_TOKEN_TTL_MS, RefreshTokenService } from './refresh-token.service';
import { registerUserSessionCacheInvalidator, unregisterUserSessionCacheInvalidator } from '../../services/user-session-cache-invalidation';

const MANAGER_WEB_TTL_MS = absoluteSessionTtlMsFor(['manager'], 'manager_web');

/** Chainable `createQueryBuilder().update().set().where().execute()` mock — the shape `rotate()`'s CAS claim now uses instead of a plain `manager.update()`. */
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
 * P2.8 — `rotate()`'s organisation-suspension check asks whether the token's user is a platform admin. Load-test §4.3: it
 * must ask on the rotation's OWN transaction (`isPlatformAdminTx(manager, ...)`); `isPlatformAdmin()` opens a second
 * transaction on a second pool connection and deadlocked the pool under concurrent refreshes, so this fake throws if it is
 * ever called.
 */
const platformAdminMocks = {
  isPlatformAdmin: jest.fn(async () => {
    throw new Error('rotate() must not open a second transaction (isPlatformAdmin); use isPlatformAdminTx(manager, ...)');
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

    it('PHASE 10: starts the manager_web (24h) absolute-session clock for that target', async () => {
      const manager = buildManager();
      const before = Date.now();
      const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'manager_web', roles: ['manager'] });
      const after = Date.now();

      expect(result.familyExpiresAt.getTime()).toBeGreaterThanOrEqual(before + MANAGER_WEB_TTL_MS);
      expect(result.familyExpiresAt.getTime()).toBeLessThanOrEqual(after + MANAGER_WEB_TTL_MS);
    });

    it('PHASE 10: starts the staff_app (90d) absolute-session clock for a genuine staff role — a DIFFERENT duration from manager_web', async () => {
      const manager = buildManager();
      const before = Date.now();
      const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'staff_app', roles: ['staff'] });
      const after = Date.now();
      const staffTtl = absoluteSessionTtlMsFor(['staff'], 'staff_app');

      expect(staffTtl).not.toBe(MANAGER_WEB_TTL_MS); // sanity: a genuinely different duration from manager_web
      expect(result.familyExpiresAt.getTime()).toBeGreaterThanOrEqual(before + staffTtl);
      expect(result.familyExpiresAt.getTime()).toBeLessThanOrEqual(after + staffTtl);
    });

    it('PHASE 10: venue_manager_app also gets the 90d policy for a genuine venue_manager role', async () => {
      const manager = buildManager();
      const result = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'venue_manager_app', roles: ['venue_manager'] });
      expect(result.familyExpiresAt.getTime() - Date.now()).toBeGreaterThan(89 * 24 * 60 * 60 * 1000);
    });

    it('PHASE 10: a manager using an ALLOWED mobile target still only gets the 24h policy, never the 90d one — application ACCESS and SESSION SECURITY CLASS are separate axes (see application-access.ts)', async () => {
      const manager = buildManager();
      let before = Date.now();
      const viaStaffApp = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'staff_app', roles: ['manager'] });
      let after = Date.now();
      expect(viaStaffApp.familyExpiresAt.getTime()).toBeGreaterThanOrEqual(before + MANAGER_WEB_TTL_MS);
      expect(viaStaffApp.familyExpiresAt.getTime()).toBeLessThanOrEqual(after + MANAGER_WEB_TTL_MS);

      before = Date.now();
      const viaVenueManagerApp = await service.issue(manager, { organisationId: 'org-1', userId: 'user-1', applicationTarget: 'venue_manager_app', roles: ['manager'] });
      after = Date.now();
      expect(viaVenueManagerApp.familyExpiresAt.getTime()).toBeGreaterThanOrEqual(before + MANAGER_WEB_TTL_MS);
      expect(viaVenueManagerApp.familyExpiresAt.getTime()).toBeLessThanOrEqual(after + MANAGER_WEB_TTL_MS);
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

    it('clamps the individual token expiresAt to familyExpiresAt when the family deadline is sooner than the 30-day per-token TTL', async () => {
      const manager = buildManager();
      const nearFamilyDeadline = new Date(Date.now() + 60_000); // 1 minute away — far short of REFRESH_TOKEN_TTL_MS
      const result = await service.issue(manager, {
        organisationId: 'org-1',
        userId: 'user-1',
        familyExpiresAt: nearFamilyDeadline,
      });

      expect(result.expiresAt.getTime()).toBe(nearFamilyDeadline.getTime());
      expect(result.expiresAt.getTime()).toBeLessThan(Date.now() + REFRESH_TOKEN_TTL_MS);
    });
  });

  describe('rotate', () => {
    it('throws Unauthorized for an unknown token', async () => {
      const manager = buildManager({ findOne: jest.fn().mockResolvedValue(null) });
      await expect(service.rotate(manager, 'nonexistent', {})).rejects.toThrow(UnauthorizedException);
    });

    it('locks the row with pessimistic_write — the actual AUTH-01 fix — rather than a plain unlocked read', async () => {
      const findOne = jest.fn().mockResolvedValue({
        id: 'rt-1', familyId: 'fam-1', userId: 'user-1', organisationId: 'org-1',
        revokedAt: null, replacedBy: null, expiresAt: new Date(Date.now() + 3_600_000), familyExpiresAt: new Date(Date.now() + 3_600_000),
      });
      const manager = buildManager({ findOne });
      await service.rotate(manager, 'valid-token', {});
      expect(findOne).toHaveBeenCalledWith(RefreshToken, expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
    });

    it('throws Unauthorized for an expired token', async () => {
      const manager = buildManager({
        findOne: jest.fn().mockResolvedValue({
          id: 'rt-1',
          familyId: 'fam-1',
          userId: 'user-1',
          organisationId: 'org-1',
          revokedAt: null,
          replacedBy: null,
          expiresAt: new Date(Date.now() - 1000),
        }),
      });
      await expect(service.rotate(manager, 'expired-token', {})).rejects.toThrow(UnauthorizedException);
    });

    it('throws RefreshTokenReuseError (carrying the familyId) when a replaced token is replayed, without revoking anything itself', async () => {
      // rotate() deliberately does NOT revoke here — it runs inside
      // AuthService.refresh()'s transaction, which rolls back entirely on
      // any thrown error, so a revocation attempted here would never
      // persist. The caller revokes the family afterward, in a fresh
      // transaction — see RefreshTokenReuseError's doc comment.
      const manager = buildManager({
        findOne: jest.fn().mockResolvedValue({
          id: 'rt-1',
          familyId: 'fam-1',
          userId: 'user-1',
          organisationId: 'org-1',
          revokedAt: null,
          replacedBy: 'rt-2', // already rotated away
          expiresAt: new Date(Date.now() + 1000 * 60 * 60),
        }),
      });

      await expect(service.rotate(manager, 'stolen-token', {})).rejects.toMatchObject({
        name: 'RefreshTokenReuseError',
        familyId: 'fam-1',
      });
      expect((manager as unknown as { createQueryBuilder: () => { execute: jest.Mock } }).createQueryBuilder().execute).not.toHaveBeenCalled();
    });

    it('throws RefreshTokenReuseError (carrying the familyId) when an explicitly-revoked token is replayed, without revoking anything itself', async () => {
      const manager = buildManager({
        findOne: jest.fn().mockResolvedValue({
          id: 'rt-1',
          familyId: 'fam-1',
          userId: 'user-1',
          organisationId: 'org-1',
          revokedAt: new Date(),
          replacedBy: null,
          expiresAt: new Date(Date.now() + 1000 * 60 * 60),
        }),
      });

      await expect(service.rotate(manager, 'revoked-token', {})).rejects.toMatchObject({
        name: 'RefreshTokenReuseError',
        familyId: 'fam-1',
      });
    });

    it('on a valid token, issues a replacement and CAS-claims the old one as revoked/replaced', async () => {
      const insert = jest.fn().mockResolvedValue({ identifiers: [{ id: 'rt-2' }] });
      const familyExpiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12);
      const manager = buildManager({
        insert,
        findOne: jest.fn().mockResolvedValue({
          id: 'rt-1',
          familyId: 'fam-1',
          userId: 'user-1',
          organisationId: 'org-1',
          revokedAt: null,
          replacedBy: null,
          expiresAt: new Date(Date.now() + 1000 * 60 * 60),
          familyExpiresAt,
        }),
      });

      const result = await service.rotate(manager, 'valid-token', {});

      expect(result.userId).toBe('user-1');
      expect(result.organisationId).toBe('org-1');
      expect(result.issued.familyId).toBe('fam-1'); // rotation stays within the same family
      const qb = (manager as unknown as { createQueryBuilder: () => { update: jest.Mock; set: jest.Mock; where: jest.Mock; execute: jest.Mock } }).createQueryBuilder();
      expect(qb.update).toHaveBeenCalledWith(RefreshToken);
      expect(qb.set).toHaveBeenCalledWith(expect.objectContaining({ replacedBy: 'rt-2' }));
      expect(qb.where).toHaveBeenCalledWith(expect.stringContaining('revoked_at IS NULL'), { id: 'rt-1' });
    });

    it('PHASE 10 / AUTH-01 safety net: if the CAS claim somehow affects zero rows (should be unreachable under the row lock), fails safe as reuse-detected rather than returning a silently-unclaimed successor', async () => {
      const familyExpiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12);
      const manager = buildManager(
        {
          findOne: jest.fn().mockResolvedValue({
            id: 'rt-1', familyId: 'fam-1', userId: 'user-1', organisationId: 'org-1',
            revokedAt: null, replacedBy: null, expiresAt: new Date(Date.now() + 1000 * 60 * 60), familyExpiresAt,
          }),
        },
        { affected: 0 }, // simulates the CAS losing — should never happen given the row lock, but must fail safe
      );

      await expect(service.rotate(manager, 'valid-token', {})).rejects.toMatchObject({ name: 'RefreshTokenReuseError', familyId: 'fam-1' });
    });

    it('inherits the existing row\'s familyExpiresAt unchanged on rotation — the absolute ceiling never slides back out', async () => {
      const insert = jest.fn().mockResolvedValue({ identifiers: [{ id: 'rt-2' }] });
      const originalFamilyExpiresAt = new Date(Date.now() + 1000 * 60 * 60 * 12); // 12h into a 24h family
      const manager = buildManager({
        insert,
        findOne: jest.fn().mockResolvedValue({
          id: 'rt-1',
          familyId: 'fam-1',
          userId: 'user-1',
          organisationId: 'org-1',
          revokedAt: null,
          replacedBy: null,
          expiresAt: new Date(Date.now() + 1000 * 60 * 60), // this row's own TTL still has an hour left
          familyExpiresAt: originalFamilyExpiresAt,
        }),
      });

      const result = await service.rotate(manager, 'valid-token', {});

      expect(result.issued.familyExpiresAt.getTime()).toBe(originalFamilyExpiresAt.getTime());
      // Regression guard for the actual bug: a naive re-issue would have
      // recomputed a fresh absolute deadline from now(), which would always
      // be LATER than the original (since it started partway through).
      expect(result.issued.familyExpiresAt.getTime()).not.toBe(Date.now() + MANAGER_WEB_TTL_MS);
    });

    it('rejects a rotation once the token has reached its (family-clamped) expiry, even though a 30-day-only TTL would still have allowed it — this is the actual absolute-session enforcement', async () => {
      // Simulates the state a session reaches exactly at its absolute
      // deadline: expiresAt was clamped to familyExpiresAt at issue time
      // (see the "clamps" test above), so both are identical and both are
      // already in the past.
      const pastDeadline = new Date(Date.now() - 1000);
      const manager = buildManager({
        findOne: jest.fn().mockResolvedValue({
          id: 'rt-1',
          familyId: 'fam-1',
          userId: 'user-1',
          organisationId: 'org-1',
          revokedAt: null,
          replacedBy: null,
          expiresAt: pastDeadline,
          familyExpiresAt: pastDeadline,
        }),
      });

      await expect(service.rotate(manager, 'session-too-old', {})).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('rotate: no second pooled connection (load-test §4.3 pool deadlock)', () => {
    const liveRow = () => ({
      id: 'rt-1', familyId: 'fam-1', userId: 'user-1', organisationId: 'org-1',
      revokedAt: null, replacedBy: null, expiresAt: new Date(Date.now() + 3_600_000), familyExpiresAt: new Date(Date.now() + 3_600_000),
    });
    const suspendedOrgQuery = () =>
      jest.fn(async (sql: string) => (sql.includes('core.organisation') ? [{ suspended_at: new Date().toISOString() }] : []));

    beforeEach(() => {
      platformAdminMocks.isPlatformAdmin.mockClear();
      platformAdminMocks.isPlatformAdminTx.mockReset().mockResolvedValue(false);
    });

    it('asks the platform-admin question on the rotation transaction itself (same manager, the token owner), never through isPlatformAdmin()', async () => {
      const manager = buildManager({ findOne: jest.fn().mockResolvedValue(liveRow()) });
      await service.rotate(manager, 'valid-token', {});
      expect(platformAdminMocks.isPlatformAdminTx).toHaveBeenCalledTimes(1);
      expect(platformAdminMocks.isPlatformAdminTx.mock.calls[0]![0]).toBe(manager);
      expect(platformAdminMocks.isPlatformAdminTx.mock.calls[0]![1]).toEqual({ userId: 'user-1' });
      expect(platformAdminMocks.isPlatformAdmin).not.toHaveBeenCalled();
    });

    it('denial unchanged: a non-admin in a suspended organisation is refused, and the suspension read runs on the same manager', async () => {
      const query = suspendedOrgQuery();
      const manager = buildManager({ findOne: jest.fn().mockResolvedValue(liveRow()), query } as never);
      await expect(service.rotate(manager, 'valid-token', {})).rejects.toThrow('This organisation has been suspended');
      expect(query).toHaveBeenCalledWith(expect.stringContaining('core.organisation'), ['org-1']);
      expect(platformAdminMocks.isPlatformAdmin).not.toHaveBeenCalled();
    });

    it('exemption unchanged: a platform admin in a suspended organisation still rotates (the organisation row is not even read)', async () => {
      platformAdminMocks.isPlatformAdminTx.mockResolvedValue(true);
      const query = suspendedOrgQuery();
      const manager = buildManager({ findOne: jest.fn().mockResolvedValue(liveRow()), query } as never);
      await expect(service.rotate(manager, 'valid-token', {})).resolves.toMatchObject({ userId: 'user-1' });
      expect(query).not.toHaveBeenCalledWith(expect.stringContaining('core.organisation'), expect.anything());
      expect(platformAdminMocks.isPlatformAdmin).not.toHaveBeenCalled();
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
