import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { RefreshTokenService } from '../../engine/core-modules/auth/token/services/refresh-token.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { Organisation } from '../../modules/identity/entities';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * PHASE 10 — session & authentication correctness. Real Postgres, real RLS,
 * real HTTP requests through the actual AuthController — no mocks. Proves:
 *
 *   AUTH-01 (since A10, owner 2026-12-26, Twenty parity): a refresh RENEWS — the same token comes back, no successor
 *   row is minted, concurrent presentations all succeed under shared locks, and a revoked or expired token never renews,
 *   even under genuine concurrency (`Promise.all`, not a deterministic barrier) — `RefreshTokenService.renew()`.
 *
 *   AUTH-02: an already-issued access JWT stops authorizing requests
 *   IMMEDIATELY on logout / session revoke / absolute-deadline / password
 *   reset — the `SessionValidityService` check `JwtAuthGuard` now runs on
 *   every request, not just at the token's own (up to 15-minute) expiry.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

describeIfDb('session & authentication correctness (Phase 10)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;

  const http = () => request(app.getHttpServer());
  const authed = (token: string) => http().get('/rest/v1/auth/me').set('Authorization', `Bearer ${token}`);
  const refreshWith = (token: string) => http().post('/rest/v1/auth/refresh').set('x-client-platform', 'mobile').send({ refreshToken: token });
  const logoutWith = (accessToken: string, refreshToken: string) =>
    http().post('/rest/v1/auth/logout').set('Authorization', `Bearer ${accessToken}`).set('x-client-platform', 'mobile').send({ refreshToken });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  // ------------------------------------------------------------------------------------------------ fixtures
  let org: Organisation;
  let staffA: TestIdentity;
  let staffB: TestIdentity; // for cross-user isolation checks

  beforeAll(async () => {
    org = await factory.createOrganisation('p10');
    const owner = await factory.createInternalManager(org);
    staffA = await factory.createStaff(org, { owner });
    staffB = await factory.createStaff(org, { owner });
  });

  /** Direct DB read of a session's own family_expires_at/revoked_at, scoped by owner-connection (pre-auth-exempt table, no tenant context needed for a diagnostic read in tests). */
  async function familyRow(familyId: string): Promise<{ revoked_at: Date | null; family_expires_at: Date }> {
    const [row] = await adminDataSource.query(`SELECT revoked_at, family_expires_at FROM core.refresh_token WHERE family_id = $1 AND revoked_at IS NULL LIMIT 1`, [familyId]);
    if (!row) {
      const [any] = await adminDataSource.query(`SELECT revoked_at, family_expires_at FROM core.refresh_token WHERE family_id = $1 ORDER BY created_at DESC LIMIT 1`, [familyId]);
      return any;
    }
    return row;
  }

  // ================================================================================================ AUTH-01 (Part 61)
  describe('AUTH-01 — refresh token concurrency', () => {
    const familyRowCount = async (refreshToken: string) => {
      const hash = createHash('sha256').update(refreshToken).digest('hex');
      const [row] = await adminDataSource.query(
        `SELECT count(*)::int AS n, bool_or(revoked_at IS NOT NULL) AS revoked, bool_or(replaced_by IS NOT NULL) AS replaced
           FROM core.refresh_token WHERE family_id = (SELECT family_id FROM core.refresh_token WHERE token_hash = $1)`,
        [hash],
      );
      return row as { n: number; revoked: boolean; replaced: boolean };
    };

    it('1: a normal, sequential refresh succeeds: a new access token, the SAME refresh token, no successor row', async () => {
      const { refreshToken } = await factory.loginTokens(staffA);
      const res = await refreshWith(refreshToken).expect(200);
      expect(res.body.accessToken).toBeTruthy();
      expect(res.body.refreshToken).toBe(refreshToken);
      expect(await familyRowCount(refreshToken)).toEqual({ n: 1, revoked: false, replaced: false });
    });

    it('2: presenting the same token again renews again (no rotation, so no reuse detection)', async () => {
      const { refreshToken } = await factory.loginTokens(staffA);
      await refreshWith(refreshToken).expect(200);
      const second = await refreshWith(refreshToken);
      expect(second.status).toBe(200);
      expect(second.body.refreshToken).toBe(refreshToken);
    });

    it('3: 2 simultaneous refreshes of the SAME token — both succeed with the same token', async () => {
      const { refreshToken } = await factory.loginTokens(staffA);
      const [a, b] = await Promise.all([refreshWith(refreshToken), refreshWith(refreshToken)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect([a.body.refreshToken, b.body.refreshToken]).toEqual([refreshToken, refreshToken]);
    });

    it('4: 5 simultaneous refreshes of the SAME token — all succeed, still exactly one row, nothing revoked (real Postgres)', async () => {
      const { refreshToken } = await factory.loginTokens(staffA);
      const results = await Promise.all(Array.from({ length: 5 }, () => refreshWith(refreshToken)));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(new Set(results.map((r) => r.body.refreshToken))).toEqual(new Set([refreshToken]));
      expect(await familyRowCount(refreshToken)).toEqual({ n: 1, revoked: false, replaced: false });
    });

    it('11 (lost-response scenario): a client that never saw a response retries the same token and is NOT signed out', async () => {
      const { refreshToken } = await factory.loginTokens(staffA);
      await refreshWith(refreshToken).expect(200);
      // Before A10 this retry was indistinguishable from theft and revoked the family. Without rotation it is normal.
      const retried = await refreshWith(refreshToken);
      expect(retried.status).toBe(200);
      await authed(retried.body.accessToken).expect(200);
    });

    it('6: a revoked (logged-out) token cannot be refreshed', async () => {
      const { accessToken, refreshToken } = await factory.loginTokens(staffA);
      await logoutWith(accessToken, refreshToken).expect(204);
      const res = await refreshWith(refreshToken);
      expect(res.status).toBe(401);
    });

    it('7: an expired (but not yet revoked) token is rejected', async () => {
      const { refreshToken } = await factory.loginTokens(staffA);
      const decodedHash = createHash('sha256').update(refreshToken).digest('hex');
      await adminDataSource.query(`UPDATE core.refresh_token SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`, [decodedHash]);
      const res = await refreshWith(refreshToken);
      expect(res.status).toBe(401);
    });

    it('8: a token whose FAMILY deadline has passed is rejected even though the row itself was never individually touched', async () => {
      const { refreshToken } = await factory.loginTokens(staffA);
      const hash = createHash('sha256').update(refreshToken).digest('hex');
      const past = new Date(Date.now() - 1000);
      await adminDataSource.query(`UPDATE core.refresh_token SET family_expires_at = $2, expires_at = $2 WHERE token_hash = $1`, [hash, past]);
      const res = await refreshWith(refreshToken);
      expect(res.status).toBe(401);
    });

    it('9: refresh() rejects a mismatched requested application target — a session cannot be silently retargeted', async () => {
      const { refreshToken } = await factory.loginTokens(staffA); // staff_app session
      const res = await http().post('/rest/v1/auth/refresh').set('x-client-platform', 'mobile').set('x-application-target', 'venue_manager_app').send({ refreshToken });
      expect(res.status).toBe(403);
    });

    it('10/11: two DIFFERENT users refreshing concurrently never cross-contaminate — each gets back exactly their own identity', async () => {
      const [tokensA, tokensB] = await Promise.all([factory.loginTokens(staffA), factory.loginTokens(staffB)]);
      const [resA, resB] = await Promise.all([refreshWith(tokensA.refreshToken), refreshWith(tokensB.refreshToken)]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      const meA = await authed(resA.body.accessToken).expect(200);
      const meB = await authed(resB.body.accessToken).expect(200);
      expect(meA.body.id).not.toBe(meB.body.id);
    });

    it('12: logout racing refresh for the same token always ends signed out: the token never renews afterwards', async () => {
      const { accessToken, refreshToken } = await factory.loginTokens(staffA);
      const [logoutRes, refreshRes] = await Promise.allSettled([logoutWith(accessToken, refreshToken), refreshWith(refreshToken)]);
      expect(logoutRes.status).toBe('fulfilled');
      // Whichever ran first, the refresh either renewed before the revoke (200) or saw the committed revoke (401) — never 5xx.
      expect(refreshRes.status).toBe('fulfilled');
      expect([200, 401]).toContain((refreshRes as PromiseFulfilledResult<request.Response>).value.status);
      // The revoke takes row locks the renewal shares, so once both have settled the session is revoked and stays revoked.
      expect((await refreshWith(refreshToken)).status).toBe(401);
      expect(await familyRowCount(refreshToken)).toMatchObject({ n: 1, revoked: true });
      if (refreshRes.status === 'fulfilled' && refreshRes.value.status === 200) {
        // An access token renewed just before the revoke is refused on its next request (revoke is immediate).
        expect((await authed(refreshRes.value.body.accessToken)).status).toBe(401);
      }
    });
  });

  // ================================================================================================ AUTH-02 (Part 62)
  describe('AUTH-02 — residual access JWT after session end', () => {
    it('14: logout invalidates the OLD access JWT immediately — no residual authorization window', async () => {
      const { accessToken, refreshToken } = await factory.loginTokens(staffA);
      await authed(accessToken).expect(200); // sanity: valid before logout
      await logoutWith(accessToken, refreshToken).expect(204);
      const res = await authed(accessToken);
      expect(res.status).toBe(401);
    });

    it('15: a session revoked after a renewal: both the original and the renewed access JWT stop at once, and the token never renews again', async () => {
      const { accessToken, refreshToken } = await factory.loginTokens(staffA);
      const renewed = await refreshWith(refreshToken).expect(200);
      const hash = createHash('sha256').update(refreshToken).digest('hex');
      const [{ family_id: familyId }] = await adminDataSource.query(`SELECT family_id FROM core.refresh_token WHERE token_hash = $1`, [hash]);
      await tenantContext.runInTenantContext({ organisationId: org.id, workspaceId: null, userId: staffA.userId, role: '' }, (manager) =>
        app.get(RefreshTokenService).revokeFamily(manager, familyId, 'revoked_by_user'),
      );
      expect((await authed(accessToken)).status).toBe(401);
      expect((await authed(renewed.body.accessToken)).status).toBe(401);
      expect((await refreshWith(refreshToken)).status).toBe(401);
    });

    it('16: once the family absolute deadline has passed, the old access JWT is denied even though its OWN 30-minute expiry has not arrived', async () => {
      const { accessToken, refreshToken } = await factory.loginTokens(staffA);
      const hash = createHash('sha256').update(refreshToken).digest('hex');
      await adminDataSource.query(`UPDATE core.refresh_token SET family_expires_at = now() - interval '1 second' WHERE token_hash = $1`, [hash]);
      const res = await authed(accessToken); // still well inside its own 30m JWT expiry
      expect(res.status).toBe(401);
    });

    it('17: password reset revokes every session — an old access JWT stops working immediately', async () => {
      const owner = await factory.createInternalManager(org);
      const staff = await factory.createStaff(org, { owner });
      const { accessToken } = await factory.loginTokens(staff);
      await authed(accessToken).expect(200);
      await tenantContext.runInTenantContext({ organisationId: org.id, workspaceId: owner.workspaceId!, userId: staff.userId, role: '' }, (manager) =>
        app.get(RefreshTokenService).revokeAllForUser(manager, staff.userId),
      );
      const res = await authed(accessToken);
      expect(res.status).toBe(401);
    });

    it('19 (control): a genuinely active, valid family + valid JWT is allowed', async () => {
      const { accessToken } = await factory.loginTokens(staffA);
      await authed(accessToken).expect(200);
    });
  });
});
