import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { Organisation } from '../../modules/identity/entities';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * P0 finalization (FULL-ARCHITECTURE-UPGRADE-PLAN.md §8.3, item 2 — refresh reuse retention).
 * Proves, against real Postgres, exactly the scenario the finalization instruction specified:
 *
 *   "A 90-day mobile family exists. An earlier token in that family was rotated/revoked. More
 *    than 30 days pass. Cleanup runs. The security evidence still exists. Replay of that old
 *    token still triggers reuse detection and family revocation. Also test cleanup after the
 *    new retention boundary."
 *
 * `core.worker_cleanup_auth_tokens` (migration `RefreshReuseRetentionExtension1786677900000`) is
 * invoked directly via SQL — exactly how `rab-worker`'s token-cleanup job calls it in production —
 * rather than waiting 31+ real days. Real time cannot be fast-forwarded, so rows are backdated by
 * direct UPDATE (the same technique `session-auth-correctness.integration.spec.ts` already uses
 * for `expires_at`/`family_expires_at`), then the REAL cleanup function and the REAL
 * `RefreshTokenService.rotate()` reuse-detection path (exercised end-to-end through the actual
 * `/rest/v1/auth/refresh` HTTP endpoint, not a unit mock) run against that backdated state.
 *
 * A10 (owner 2026-12-26, Twenty parity): refresh no longer rotates, so there is no reuse detection. What this file still
 * proves is the retention half: a REVOKED row (signed out, admin revoke, password change, or a pre-A10 rotated row) is kept
 * as evidence for 181 days, stays refused for the whole time, and is deleted only after that; a live session beside it is
 * never touched. The "rotate once" steps became "revoke one session, keep another live".
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

describeIfDb('refresh token reuse-detection evidence retention (P0 finalization §8.3)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;

  const http = () => request(app.getHttpServer());
  const refreshWith = (token: string) => http().post('/rest/v1/auth/refresh').set('x-client-platform', 'mobile').send({ refreshToken: token });
  const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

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

  let org: Organisation;
  let staff: TestIdentity;

  beforeAll(async () => {
    org = await factory.createOrganisation('p0-retention');
    const owner = await factory.createInternalManager(org);
    staff = await factory.createStaff(org, { owner });

    // `core.worker_cleanup_auth_tokens` operates table-wide, not scoped to this org — the same way
    // rab-worker's real cleanup job runs it in production. On a long-lived local test database, earlier
    // suite runs can leave already-past-retention rows behind (e.g. from this file's own 92-day-old
    // fixtures). Drain those here so the "nothing eligible is deleted yet" assertion below reflects THIS
    // test's fixtures only, deterministically, rather than depending on whatever stale rows happen to be
    // lying around from previous runs.
    await adminDataSource.query(`SELECT * FROM core.worker_cleanup_auth_tokens($1)`, [100000]);
  });

  /** Runs the REAL worker cleanup function exactly as rab-worker's cleanup job calls it. */
  async function runCleanup(): Promise<{ refresh_tokens_deleted: number; password_reset_tokens_deleted: number }> {
    const [row] = await adminDataSource.query(`SELECT * FROM core.worker_cleanup_auth_tokens($1)`, [1000]);
    return row;
  }

  async function tokenRowExists(token: string): Promise<boolean> {
    const rows = await adminDataSource.query(`SELECT 1 FROM core.refresh_token WHERE token_hash = $1`, [hashOf(token)]);
    return rows.length > 0;
  }

  const revokeRow = (token: string, ago: string) =>
    adminDataSource.query(`UPDATE core.refresh_token SET revoked_at = now() - $2::interval, created_at = now() - $2::interval WHERE token_hash = $1`, [hashOf(token), ago]);

  it('a revoked token survives cleanup past 30 days (the evidence still exists), stays refused, and a live session beside it is untouched', async () => {
    const { refreshToken: revoked } = await factory.loginTokens(staff);
    const { refreshToken: live } = await factory.loginTokens(staff);

    // "More than 30 days pass" since the revocation — past the OLD 30-day window, well inside the 181-day one.
    await revokeRow(revoked, '40 days');

    const result = await runCleanup();

    expect(await tokenRowExists(revoked)).toBe(true);
    expect(await tokenRowExists(live)).toBe(true);
    // Nothing in this org should have been eligible for deletion yet — 40 days is well inside 181.
    expect(result.refresh_tokens_deleted).toBe(0);

    // Replaying the revoked token is refused and does not move its revocation time (so it cannot extend retention).
    const [{ revoked_at: before }] = await adminDataSource.query(`SELECT revoked_at FROM core.refresh_token WHERE token_hash = $1`, [hashOf(revoked)]);
    expect((await refreshWith(revoked)).status).toBe(401);
    const [{ revoked_at: after }] = await adminDataSource.query(`SELECT revoked_at FROM core.refresh_token WHERE token_hash = $1`, [hashOf(revoked)]);
    expect(after).toEqual(before);
    // No family-wide side effect any more: the other session still renews, with its own token.
    const renewed = await refreshWith(live);
    expect(renewed.status).toBe(200);
    expect(renewed.body.refreshToken).toBe(live);
  });

  it('cleanup DOES eventually delete a revoked token once it passes the 181-day retention boundary (WebSessionRetention1786717100000) — retention is not forever', async () => {
    const { refreshToken: revoked } = await factory.loginTokens(staff);
    const { refreshToken: live } = await factory.loginTokens(staff);

    // Past the 181-day boundary.
    await revokeRow(revoked, '182 days');

    const result = await runCleanup();

    expect(await tokenRowExists(revoked)).toBe(false);
    expect(result.refresh_tokens_deleted).toBeGreaterThanOrEqual(1);
    // The still-live session must survive even though another row of the same user was just deleted.
    expect(await tokenRowExists(live)).toBe(true);
    expect((await refreshWith(live)).status).toBe(200);
  });

  it('an EXPIRED (never revoked) token is retained past 30 days and deleted only once its own 181-day boundary passes', async () => {
    const { refreshToken } = await factory.loginTokens(staff);

    // Simulate a dead-but-never-revoked row (e.g. simply timed out) 40 days old — must survive.
    await adminDataSource.query(`UPDATE core.refresh_token SET expires_at = now() - interval '40 days', created_at = now() - interval '40 days' WHERE token_hash = $1`, [
      hashOf(refreshToken),
    ]);
    await runCleanup();
    expect(await tokenRowExists(refreshToken)).toBe(true);

    // Past the boundary — now eligible.
    await adminDataSource.query(`UPDATE core.refresh_token SET expires_at = now() - interval '182 days' WHERE token_hash = $1`, [hashOf(refreshToken)]);
    const result = await runCleanup();
    expect(await tokenRowExists(refreshToken)).toBe(false);
    expect(result.refresh_tokens_deleted).toBeGreaterThanOrEqual(1);
  });
});
