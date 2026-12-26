import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PasswordResetTokenPurpose } from '@rab/shared';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { MfaManagementService } from '../../engine/core-modules/auth/services/mfa-management.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { PasswordSessionRevocationService } from '../../engine/core-modules/auth/services/password-session-revocation.service';
import { PasswordResetTokenService } from '../../engine/core-modules/auth/token/services/password-reset-token.service';
import { RefreshTokenService } from '../../engine/core-modules/auth/token/services/refresh-token.service';
import { AdminUsersService } from '../../engine/core-modules/platform-admin/admin-users.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * #499 security review (2026-12-26), lane tw-be. tw-be-SQL-DRAFT.md TW-1 revision 2.
 *
 * M1 — lock order. `RefreshTokenService.renew()` locks the refresh_token row, then the user_session row (both FOR SHARE).
 * Three revoke paths used to write user_session FIRST and refresh_token second (admin "sign out everywhere", admin MFA
 * reset, password sign-in disabled): a renewal holding the token row and a revoke holding the session row each waited
 * for the other → 40P01, often aborting the security action. Every path now writes refresh_token first.
 *
 * Each interleaving test reproduces the exact race deterministically on two connections:
 *   A (a real renew(), on its own transaction) takes the token row FOR SHARE and is paused just before the session lock;
 *   B (the real revoke path, on another transaction) starts and is observed WAITING on A's transaction (pg_locks);
 *   A is released. With the old order B already held the session row, A blocked on it and PostgreSQL raised 40P01.
 *   With one order, B's first write is the one waiting, A takes the session lock and commits, then B commits.
 * Then: no 40P01, the revoke committed, and the very next renewal of that token is refused (401).
 *
 * L1 — renew decides expiry by the DATABASE clock, and refuses a token with no session row once the cutover is on.
 * L2 — a password-reset link's deadline is set and checked by the database clock (5-minute forgot-password link).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

describeIfDb('refresh renew: one lock order with every revoke path; database clock for expiry (TW-1 rev 2)', () => {
  let app: INestApplication;
  let owner: DataSource;
  let tenantContext: TenantContextService;
  let refreshTokens: RefreshTokenService;
  let adminUsers: AdminUsersService;
  let mfa: MfaManagementService;
  let passwordRevocation: PasswordSessionRevocationService;
  let resetTokens: PasswordResetTokenService;
  let factory: TestIdentityFactory;
  let admin: TestIdentity;

  const http = () => request(app.getHttpServer());
  const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
  const refreshWith = (token: string) => http().post('/rest/v1/auth/refresh').set('x-client-platform', 'mobile').send({ refreshToken: token });
  const ctxOf = (who: Pick<TestIdentity, 'organisationId' | 'userId'>) => ({ organisationId: who.organisationId, workspaceId: null, userId: who.userId, role: '' });
  const familyOf = async (token: string) =>
    (await owner.query<Array<{ family_id: string }>>(`SELECT family_id FROM core.refresh_token WHERE token_hash = $1`, [hashOf(token)]))[0]!.family_id;
  const sessionRevokedAt = async (familyId: string) =>
    (await owner.query<Array<{ revoked_at: Date | null }>>(`SELECT revoked_at FROM core.user_session WHERE id = $1`, [familyId]))[0]?.revoked_at ?? null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    tenantContext = moduleRef.get(TenantContextService);
    refreshTokens = moduleRef.get(RefreshTokenService);
    adminUsers = moduleRef.get(AdminUsersService);
    mfa = moduleRef.get(MfaManagementService);
    passwordRevocation = moduleRef.get(PasswordSessionRevocationService);
    resetTokens = moduleRef.get(PasswordResetTokenService);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: owner, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    const adminOrg = await factory.createOrganisation('lockorder-admin');
    admin = await factory.createInternalManager(adminOrg, { permissions: 'all', label: 'lockadm', platformAdmin: true });
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  async function freshTarget(label: string): Promise<{ target: TestIdentity; token: string; familyId: string }> {
    const org = await factory.createOrganisation(`lockorder-${label}`);
    const target = await factory.createInternalManager(org, { permissions: 'production', label: `lock${label}` });
    const { refreshToken } = await factory.loginTokens(target);
    return { target, token: refreshToken, familyId: await familyOf(refreshToken) };
  }

  /**
   * Runs the REAL renew() on its own transaction, paused after its token-row lock and before its session-row lock, starts
   * `revoke` on another transaction, waits until that revoke is blocked behind the renewal, then lets the renewal go on.
   */
  async function interleave(target: TestIdentity, token: string, revoke: () => Promise<unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let paused!: (xid: string) => void;
    const atGate = new Promise<string>((resolve) => (paused = resolve));
    const gated = (manager: EntityManager): EntityManager =>
      new Proxy(manager, {
        get(real, prop, receiver) {
          if (prop === 'query') {
            return async (sql: string, params?: unknown[]) => {
              if (/FROM core\.user_session/.test(sql) && /FOR SHARE/.test(sql)) {
                const [{ xid }] = await real.query(`SELECT txid_current()::text AS xid`);
                paused(xid);
                await gate;
              }
              return real.query(sql, params);
            };
          }
          const value = Reflect.get(real, prop, receiver);
          return typeof value === 'function' ? value.bind(real) : value;
        },
      });

    const renewing = tenantContext.runInTenantContext(ctxOf(target), (m) => refreshTokens.renew(gated(m), token));
    const renewXid = await atGate;
    const revoking = revoke();
    // B must be WAITING on A (a row lock held by A's transaction) before A continues — the deadlock's precondition.
    const deadline = Date.now() + 15_000;
    let waiting = 0;
    while (Date.now() < deadline) {
      [{ waiting }] = await owner.query<Array<{ waiting: number }>>(
        `SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'transactionid' AND transactionid::text = $1 AND NOT granted`,
        [renewXid],
      );
      if (waiting > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    release();
    const [renewOutcome, revokeOutcome] = await Promise.allSettled([renewing, revoking]);
    return { waiting, renewOutcome, revokeOutcome };
  }

  const expectNoDeadlock = (outcome: PromiseSettledResult<unknown>) => {
    if (outcome.status === 'rejected') {
      const error = outcome.reason as { code?: string; driverError?: { code?: string }; message?: string };
      throw new Error(`expected success, got ${error.code ?? error.driverError?.code ?? ''} ${error.message ?? String(error)}`);
    }
  };

  it('admin "sign out everywhere" racing a refresh: no 40P01, the revoke commits, the next refresh is 401', async () => {
    const { target, token, familyId } = await freshTarget('signout');
    const actor = await factory.signedInContext(admin); // sign-in records this session's step-up grant
    const { waiting, renewOutcome, revokeOutcome } = await interleave(target, token, () => adminUsers.revokeSessions(actor, target.userId, 'lock-order race test'));
    expect(waiting).toBeGreaterThan(0);
    expectNoDeadlock(renewOutcome);
    expectNoDeadlock(revokeOutcome);
    expect(await sessionRevokedAt(familyId)).not.toBeNull();
    expect((await refreshWith(token)).status).toBe(401);
  });

  it('admin MFA reset racing a refresh: no 40P01, the reset commits, the next refresh is 401', async () => {
    const { target, token, familyId } = await freshTarget('mfareset');
    // An enrolled factor (fixture: the state the reset checks; the secret itself is never read by the reset). The value is a
    // shape-only RAB2 envelope (magic, a one-byte kid, zero IV/tag) so user_totp_secret_envelope_check accepts it.
    await owner.query(`UPDATE core."user" SET totp_enabled = true, totp_secret_encrypted = decode('52414232016b' || repeat('00', 28), 'hex'), mfa_enabled_at = now() WHERE id = $1`, [target.userId]);
    const actor = await factory.signedInContext(admin);
    const { waiting, renewOutcome, revokeOutcome } = await interleave(target, token, () => mfa.adminReset(actor, target.userId, { reason: 'lock-order race test' }));
    expect(waiting).toBeGreaterThan(0);
    expectNoDeadlock(renewOutcome);
    expectNoDeadlock(revokeOutcome);
    expect(await sessionRevokedAt(familyId)).not.toBeNull();
    expect((await refreshWith(token)).status).toBe(401);
  });

  it('password sign-in disabled racing a refresh: no 40P01, the revocation commits, the next refresh is 401', async () => {
    const { target, token, familyId } = await freshTarget('pwdoff');
    const { waiting, renewOutcome, revokeOutcome } = await interleave(target, token, () =>
      tenantContext.runInTenantContext(ctxOf(target), (m) => passwordRevocation.revokeForPasswordSignInDisabled(m, ctxOf(target), target.organisationId)),
    );
    expect(waiting).toBeGreaterThan(0);
    expectNoDeadlock(renewOutcome);
    expectNoDeadlock(revokeOutcome);
    expect(revokeOutcome.status === 'fulfilled' && revokeOutcome.value).toBe(1);
    expect(await sessionRevokedAt(familyId)).not.toBeNull();
    expect((await refreshWith(token)).status).toBe(401);
  });

  it('L1: the refresh token\'s own deadline is decided by the database clock (−1 s refused, +60 s renews)', async () => {
    const { token } = await freshTarget('dbclock');
    await owner.query(`UPDATE core.refresh_token SET expires_at = now() - interval '1 second' WHERE token_hash = $1`, [hashOf(token)]);
    expect((await refreshWith(token)).status).toBe(401);
    await owner.query(`UPDATE core.refresh_token SET expires_at = now() + interval '60 seconds' WHERE token_hash = $1`, [hashOf(token)]);
    expect((await refreshWith(token)).status).toBe(200);
  });

  it('L1: a token whose session row is missing is refused once the cutover is on (and only then)', async () => {
    const { target } = await freshTarget('nosession');
    const raw = randomBytes(32).toString('hex');
    const familyId = randomUUID();
    await owner.query(
      `INSERT INTO core.refresh_token (organisation_id, user_id, token_hash, application_target, family_id, expires_at, family_expires_at)
       VALUES ($1, $2, $3, 'manager_web', $4, now() + interval '1 day', now() + interval '1 day')`,
      [target.organisationId, target.userId, hashOf(raw), familyId],
    );
    expect(await sessionRevokedAt(familyId)).toBeNull();
    expect((await owner.query(`SELECT 1 FROM core.user_session WHERE id = $1`, [familyId])).length).toBe(0);
    const renew = (requireSessionRow?: boolean) =>
      tenantContext.runInTenantContext(ctxOf(target), (m) => refreshTokens.renew(m, raw, requireSessionRow === undefined ? undefined : { requireSessionRow }));
    await expect(renew(true)).rejects.toThrow('Please sign in again.');
    await expect(renew()).rejects.toThrow('Please sign in again.'); // the default fails closed
    await expect(renew(false)).resolves.toMatchObject({ familyId });
  });

  it('L2: a 5-minute reset link is checked by the database clock (−1 s refused, +60 s accepted), set by it at issue', async () => {
    const { target } = await freshTarget('reset');
    const issue = () =>
      tenantContext.runInTenantContext(ctxOf(target), (m) =>
        resetTokens.issue(m, { organisationId: target.organisationId, userId: target.userId, purpose: PasswordResetTokenPurpose.FORGOT_PASSWORD, ttlMs: 5 * 60 * 1000 }),
      );
    const consume = (token: string) => tenantContext.runInTenantContext(ctxOf(target), (m) => resetTokens.consume(m, token));

    const issued = await issue();
    const [{ ttl_s }] = await owner.query<Array<{ ttl_s: number }>>(`SELECT extract(epoch FROM expires_at - created_at)::float AS ttl_s FROM core.password_reset_token WHERE id = $1`, [issued.id]);
    expect(ttl_s).toBeGreaterThan(299);
    expect(ttl_s).toBeLessThanOrEqual(300.5);

    await owner.query(`UPDATE core.password_reset_token SET expires_at = now() - interval '1 second' WHERE id = $1`, [issued.id]);
    expect(await consume(issued.token)).toBeNull();

    const second = await issue();
    await owner.query(`UPDATE core.password_reset_token SET expires_at = now() + interval '60 seconds' WHERE id = $1`, [second.id]);
    const consumed = await consume(second.token);
    expect(consumed).toMatchObject({ id: second.id, userId: target.userId, organisationId: target.organisationId, purpose: PasswordResetTokenPurpose.FORGOT_PASSWORD });
    expect(await consume(second.token)).toBeNull(); // single use
  });
});
