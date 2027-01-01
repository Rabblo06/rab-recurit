import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { STEP_UP_PASSWORD_LIMIT, STEP_UP_PASSWORD_USER_CEILING } from '../../engine/core-modules/auth/services/step-up-reauth.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { codeAt, earlyInStep, secretFromOtpauth } from './helpers/mfa-test-kit';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner rules §R.4 (admin sign-in like Twenty): which actions need the per-action two-factor code. This file covers:
 *  - Generating new backup codes needs a fresh CURRENT authenticator code and nothing else (owner rules 26 Dec 21:00, R.2,
 *    like Twenty's generateTwoFactorAuthenticationBackupCodes): no password, no backup code, no session grant.
 *  - Step-up password attempts are limited per user AND session (STEP_UP_PASSWORD_LIMIT): the next wrong guess on that
 *    session gets 429, and another session of the same user is not locked (owner H114 b); across all sessions a per-user
 *    ceiling (STEP_UP_PASSWORD_USER_CEILING) still bounds guessing.
 * Changing another person's email is gone (H103, see h103-no-email-change-for-others.integration.spec.ts); changing your
 * own email arrives in its own PR with its own tests.
 * Real PostgreSQL with RLS, real Redis, real HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';

describeIfDb('Step-up scope: new backup codes take a fresh current code; the step-up password limit (integration)', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let redis: AuthCacheRedisClientProvider;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const loginWeb = (who: Pick<TestIdentity, 'email' | 'password'>) =>
    http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: who.email, password: who.password });
  const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
  const stepUpFailures = async (userId: string, reason: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'auth.step_up_failed' AND target_user_id = $1 AND metadata->>'reason' = $2`, [userId, reason]))[0]
      .n as number;

  /** This user's step-up password buckets: the ceiling and every per-session bucket under it. */
  async function clearStepUpBuckets(userId: string): Promise<void> {
    const ceiling = `crewflow:test:login-rate:step-up-password:{${sha256(userId)}}`;
    const keys = [ceiling, ...(await redis.client.keys(`${ceiling}:session:*`))];
    await redis.client.del(...keys);
  }

  async function seededManager(label: string): Promise<{ who: TestIdentity; organisationId: string }> {
    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label });
    return { who: seeded.managers[0]!, organisationId: seeded.organisation.id };
  }

  async function plainToken(who: TestIdentity): Promise<string> {
    const res = await loginWeb(who);
    if (res.status !== 200) throw new Error(`setup login returned ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.accessToken as string;
  }

  /** Enrols with the code of step -1, then signs in again through the challenge with a recovery code (step 0 stays unused). */
  async function enrolledSession(who: TestIdentity): Promise<{ token: string; secret: Buffer; recoveryCodes: string[] }> {
    const first = await plainToken(who);
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set(bearer(first)).send({ currentPassword: who.password });
    expect(started.status).toBe(200);
    const secret = secretFromOtpauth(started.body.otpauthUri);
    const confirmed = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set(bearer(first)).send({ code: codeAt(secret, -1) });
    expect(confirmed.status).toBe(200);
    const recoveryCodes = confirmed.body.recoveryCodes as string[];
    const challenged = await loginWeb(who);
    expect(challenged.status).toBe(409);
    const verified = await http().post('/rest/v1/auth/mfa/challenge/verify').set('Origin', ORIGIN).send({ challengeToken: challenged.body.challengeToken, code: recoveryCodes[0] });
    expect(verified.status).toBe(200);
    return { token: verified.body.accessToken as string, secret, recoveryCodes };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it(`ABUSE (#525 review): after ${STEP_UP_PASSWORD_LIMIT.capacity} wrong step-up passwords the next attempt is 429, even with the right password`, async () => {
    const { who } = await seededManager('h64lim');
    const token = await plainToken(who);
    try {
      for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity; i++) {
        const res = await http().post('/rest/v1/auth/step-up').set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: `wrong-${i}` });
        expect(res.status).toBe(403);
      }
      const limited = await http().post('/rest/v1/auth/step-up').set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: who.password });
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ code: 'STEP_UP_RATE_LIMITED', retryAfter: expect.any(Number) });
      expect(await stepUpFailures(who.userId, 'password_rate_limited')).toBe(1);
    } finally {
      await clearStepUpBuckets(who.userId);
    }
  });

  it('ABUSE (owner H114 b): a session that spent its step-up passwords locks only itself; the same user\'s other session steps up, and its success never unlocks the first', async () => {
    const { who } = await seededManager('h114ses');
    const stolen = await plainToken(who);
    const victim = await plainToken(who);
    const stepUp = (token: string, currentPassword: string) => http().post('/rest/v1/auth/step-up').set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword });
    try {
      for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity; i++) expect((await stepUp(stolen, `wrong-${i}`)).status).toBe(403);
      expect((await stepUp(stolen, who.password)).status).toBe(429);
      const own = await stepUp(victim, who.password);
      expect(own.status).toBe(200);
      const again = await stepUp(stolen, who.password);
      expect(again.status).toBe(429);
      expect(again.body).toMatchObject({ code: 'STEP_UP_RATE_LIMITED' });
    } finally {
      await clearStepUpBuckets(who.userId);
    }
  });

  it('ABUSE (owner H114 b): with the per-user ceiling empty, a fresh session of that user is refused 429 before the password is checked, and its own count is not spent', async () => {
    const { who } = await seededManager('h114ceil');
    const fresh = await plainToken(who);
    const ceiling = `crewflow:test:login-rate:step-up-password:{${sha256(who.userId)}}`;
    try {
      // The ceiling as many sessions' wrong guesses leave it: empty, as of Redis' own clock (the script's clock).
      const [seconds, micros] = (await redis.client.time()) as [string | number, string | number];
      const nowMs = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
      await redis.client.hset(ceiling, 'level', '0', 'at', String(nowMs));
      await redis.client.pexpire(ceiling, STEP_UP_PASSWORD_USER_CEILING.windowMs);
      const res = await http().post('/rest/v1/auth/step-up').set(bearer(fresh)).set('Origin', ORIGIN).send({ currentPassword: who.password });
      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ code: 'STEP_UP_RATE_LIMITED', retryAfter: expect.any(Number) });
      expect(await redis.client.keys(`${ceiling}:session:*`)).toEqual([]);
    } finally {
      await clearStepUpBuckets(who.userId);
    }
  });

  // ---------------------------------------------------------------- backup codes: a fresh authenticator code (owner R.2)

  it('new backup codes: a fresh current authenticator code alone (no password) gives 10 new codes, and the old set stops working', async () => {
    await earlyInStep(10);
    const { who } = await seededManager('h64r');
    const { token, secret, recoveryCodes } = await enrolledSession(who);

    const res = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({ code: codeAt(secret, 0) });
    expect(res.status).toBe(200);
    expect(res.body.recoveryCodes).toHaveLength(10);
    const [audit] = await owner.query(
      `SELECT metadata FROM core.audit_log WHERE action = 'user.mfa_recovery_codes_regenerated' AND target_user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [who.userId],
    );
    expect(audit.metadata.provedWith).toBe('totp');

    const challenged = await loginWeb(who);
    const old = await http().post('/rest/v1/auth/mfa/challenge/verify').set('Origin', ORIGIN).send({ challengeToken: challenged.body.challengeToken, code: recoveryCodes[2] });
    expect(old.status).toBe(401);
  });

  it('ABUSE: new backup codes are refused without a code, with the password alone, with a backup code instead, and with a replayed code', async () => {
    await earlyInStep(10);
    const { who } = await seededManager('h64n');
    const { token, secret, recoveryCodes } = await enrolledSession(who);
    const regenerated = async () =>
      (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'user.mfa_recovery_codes_regenerated' AND target_user_id = $1`, [who.userId]))[0].n as number;
    const regenerate = (body: Record<string, string>) => http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send(body);

    const none = await regenerate({});
    expect({ status: none.status, code: none.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_REQUIRED' });
    const passwordOnly = await regenerate({ currentPassword: who.password });
    expect({ status: passwordOnly.status, code: passwordOnly.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_REQUIRED' });
    const backupCode = await regenerate({ code: recoveryCodes[1]! });
    expect({ status: backupCode.status, code: backupCode.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_INVALID' });
    expect(await regenerated()).toBe(0);

    // The current code works once; the same code again is a replay.
    const code = codeAt(secret, 0);
    expect((await regenerate({ code })).status).toBe(200);
    const replay = await regenerate({ code });
    expect({ status: replay.status, code: replay.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_INVALID' });
    expect(await regenerated()).toBe(1);
  });

  it('ABUSE (#525 review): a fresh /auth/step-up grant is not enough for new backup codes, so "grant → new codes → disable with one" is refused', async () => {
    await earlyInStep(10);
    const { who } = await seededManager('h64g');
    const { token, secret } = await enrolledSession(who);
    const stepUp = await http().post('/rest/v1/auth/step-up').set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: who.password, code: codeAt(secret, 0) });
    expect(stepUp.status).toBe(200);
    const remainingBefore = (await http().get('/rest/v1/auth/mfa').set(bearer(token))).body.recoveryCodesRemaining;
    const res = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('STEP_UP_MFA_REQUIRED');
    expect(res.body.recoveryCodes).toBeUndefined();
    // Nothing generated, so there is no new code to disable the factor with; the factor stays on.
    expect(await owner.query(`SELECT 1 FROM core.audit_log WHERE action = 'user.mfa_recovery_codes_regenerated' AND target_user_id = $1`, [who.userId])).toEqual([]);
    expect((await http().get('/rest/v1/auth/mfa').set(bearer(token))).body.recoveryCodesRemaining).toBe(remainingBefore);
    const [user] = await owner.query(`SELECT totp_enabled FROM core."user" WHERE id = $1`, [who.userId]);
    expect(user.totp_enabled).toBe(true);
  });

  it('new backup codes for an account with two-factor off: 409, nothing generated', async () => {
    const { who } = await seededManager('h64o');
    const token = await plainToken(who);
    const res = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({ currentPassword: who.password });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MFA_NOT_ENABLED');
  });
});
