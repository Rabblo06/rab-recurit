import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { STEP_UP_PASSWORD_LIMIT } from '../../engine/core-modules/auth/services/step-up-reauth.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { codeAt, earlyInStep, secretFromOtpauth } from './helpers/mfa-test-kit';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner decision H64 (admin sign-in like Twenty): which actions need the per-action two-factor code.
 *  - Changing an email keeps it, and now actually asks for it: the actor's current password AND, when the actor has
 *    two-factor on, the actor's current authenticator code in the same request (Twenty: user.resolver.ts:799-806,
 *    `assertStepUpAuthenticationIfEnabledOrThrow` on updateEmail). A recovery code or a session grant does not count.
 *  - #525 review / H99 proposal: the same inline proof for the INVITED direct correction and the pending-email routes,
 *    with no session step-up window (a session older than the window still succeeds with the password and code).
 *  - Generating new backup codes needs a fresh CURRENT authenticator code and nothing else (owner rules 26 Dec 21:00, R.2,
 *    like Twenty's generateTwoFactorAuthenticationBackupCodes): no password, no backup code, no session grant.
 *  - Step-up password attempts are limited per user (STEP_UP_PASSWORD_LIMIT): the next wrong guess gets 429.
 * Real PostgreSQL with RLS, real Redis, real HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';

describeIfDb('H64 step-up scope: email change and new backup codes take the current code (integration)', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let redis: AuthCacheRedisClientProvider;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const freshEmail = (label: string) => `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const loginWeb = (who: Pick<TestIdentity, 'email' | 'password'>) =>
    http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: who.email, password: who.password });
  const pendingRequests = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.email_change_request WHERE user_id = $1`, [userId]))[0].n as number;
  const emailOf = async (userId: string) => (await owner.query(`SELECT email FROM core."user" WHERE id = $1`, [userId]))[0].email as string;
  const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
  const sidOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
  /** Ends this session's step-up window (the grant a fresh sign-in records), as if the session were older than it. */
  const makeStale = async (token: string) => redis.client.del(`crewflow:test:step-up:${sha256(sidOf(token))}`);
  const stepUpFailures = async (userId: string, reason: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'auth.step_up_failed' AND target_user_id = $1 AND metadata->>'reason' = $2`, [userId, reason]))[0]
      .n as number;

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

  // ---------------------------------------------------------------- email change keeps the code

  it('ABUSE: an actor with two-factor on cannot start an email change with the password alone, a wrong code or a recovery code', async () => {
    await earlyInStep(10);
    const { who, organisationId } = await seededManager('h64e');
    const { token, secret, recoveryCodes } = await enrolledSession(who);
    const staff = await factory.createStaff({ id: organisationId } as never, { owner: who, label: 'h64es' });
    const before = await emailOf(staff.userId);
    const change = (body: Record<string, string>) =>
      http().patch(`/rest/v1/staff/${staff.profileId}/email`).set(bearer(token)).send({ email: freshEmail('h64-new'), ...body });

    const passwordOnly = await change({ currentPassword: who.password });
    expect(passwordOnly.status).toBe(403);
    expect(passwordOnly.body.code).toBe('STEP_UP_MFA_REQUIRED');
    expect(await stepUpFailures(who.userId, 'mfa_code_missing')).toBe(1);

    const wrongCode = await change({ currentPassword: who.password, code: codeAt(secret, 5) });
    expect(wrongCode.status).toBe(403);
    expect(wrongCode.body.code).toBe('STEP_UP_MFA_INVALID');

    const recoveryCode = await change({ currentPassword: who.password, code: recoveryCodes[1]! });
    expect(recoveryCode.status).toBe(403);
    expect(recoveryCode.body.code).toBe('STEP_UP_MFA_INVALID');

    // The code never replaces the password.
    const wrongPassword = await change({ currentPassword: 'not-the-password', code: codeAt(secret, 0) });
    expect(wrongPassword.status).toBe(403);

    expect(await pendingRequests(staff.userId)).toBe(0);
    expect(await emailOf(staff.userId)).toBe(before);

    // Password AND the current code: the change starts (pending until the new address confirms it).
    const ok = await change({ currentPassword: who.password, code: codeAt(secret, 0) });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('pending_verification');
    expect(await pendingRequests(staff.userId)).toBe(1);

    // Replay of the same code is refused (the step is burned).
    const replay = await change({ currentPassword: who.password, code: codeAt(secret, 0) });
    expect(replay.status).toBe(403);
    expect(replay.body.code).toBe('STEP_UP_MFA_INVALID');
  });

  it('an actor with two-factor off still needs only the password, as before', async () => {
    const { who, organisationId } = await seededManager('h64f');
    const token = await plainToken(who);
    const staff = await factory.createStaff({ id: organisationId } as never, { owner: who, label: 'h64fs' });
    const change = (body: Record<string, string>) =>
      http().patch(`/rest/v1/staff/${staff.profileId}/email`).set(bearer(token)).send({ email: freshEmail('h64-off'), ...body });

    const none = await change({});
    expect(none.status).toBe(403);
    expect(none.body.code).toBe('STEP_UP_REQUIRED');
    const ok = await change({ currentPassword: who.password });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('pending_verification');
  });

  // ---------------------------------------------------------------- #525 review / H99 proposal: no window, both paths

  it('a session older than the step-up window changes an email on /staff, /venue-managers and /managers with the password and code (no window needed)', async () => {
    await earlyInStep(10);
    const seeded = await factory.createOrganisationWithManagers(2, { permissions: 'production', workspace: true, label: 'h64w' });
    const [mgr, target] = seeded.managers as [TestIdentity, TestIdentity];
    const ceo = await factory.createCeo(seeded.organisation, { permissions: 'production' });
    const staff = await factory.createStaff(seeded.organisation, { owner: mgr, label: 'h64ws' });
    const vm = await factory.createVenueManager(seeded.organisation, { owner: mgr, label: 'h64wv' });
    const asMgr = await enrolledSession(mgr);
    const asCeo = await enrolledSession(ceo);
    await makeStale(asMgr.token);
    await makeStale(asCeo.token);
    const routes = [
      { token: asMgr.token, path: `/rest/v1/staff/${staff.profileId}/email`, secret: asMgr.secret, step: 0, userId: staff.userId },
      { token: asMgr.token, path: `/rest/v1/venue-managers/${vm.profileId}/email`, secret: asMgr.secret, step: 1, userId: vm.userId },
      { token: asCeo.token, path: `/rest/v1/managers/${target.profileId}/email`, secret: asCeo.secret, step: 0, userId: target.userId },
    ];
    for (const r of routes) {
      // The code is required on every route (password alone: 403), and nothing is written.
      const passwordOnly = await http().patch(r.path).set(bearer(r.token)).send({ email: freshEmail('h64w-x'), currentPassword: r.token === asMgr.token ? mgr.password : ceo.password });
      expect({ path: r.path, status: passwordOnly.status, code: passwordOnly.body.code }).toEqual({ path: r.path, status: 403, code: 'STEP_UP_MFA_REQUIRED' });
      expect(await pendingRequests(r.userId)).toBe(0);
    }
    for (const r of routes) {
      const ok = await http()
        .patch(r.path)
        .set(bearer(r.token))
        .send({ email: freshEmail('h64w'), currentPassword: r.token === asMgr.token ? mgr.password : ceo.password, code: codeAt(r.secret, r.step) });
      expect({ path: r.path, status: ok.status, state: ok.body.status }).toEqual({ path: r.path, status: 200, state: 'pending_verification' });
      expect(await pendingRequests(r.userId)).toBe(1);
    }
  });

  it('ABUSE: an actor with two-factor on corrects an INVITED account (email and pending-email) only with the current code', async () => {
    await earlyInStep(10);
    const { who } = await seededManager('h64i');
    const { token, secret } = await enrolledSession(who);
    const invite = async () => {
      const created = await http().post('/rest/v1/staff').set(bearer(token)).send({ email: freshEmail('h64i-inv'), firstName: 'Pending', lastName: 'Person' });
      expect(created.status).toBe(201);
      return { profileId: created.body.id as string, email: created.body.email as string };
    };
    const direct = await invite();
    const pending = await invite();

    const directNoCode = await http().patch(`/rest/v1/staff/${direct.profileId}/email`).set(bearer(token)).send({ email: freshEmail('h64i-d'), currentPassword: who.password });
    expect(directNoCode.status).toBe(403);
    expect(directNoCode.body.code).toBe('STEP_UP_MFA_REQUIRED');
    const pendingNoCode = await http().patch(`/rest/v1/staff/${pending.profileId}/pending-email`).set(bearer(token)).send({ email: freshEmail('h64i-p'), currentPassword: who.password });
    expect(pendingNoCode.status).toBe(403);
    expect(pendingNoCode.body.code).toBe('STEP_UP_MFA_REQUIRED');
    // Nothing changed for either invite.
    expect(await owner.query(`SELECT count(*)::int AS n FROM core."user" WHERE email = ANY($1)`, [[direct.email, pending.email]])).toEqual([{ n: 2 }]);

    const corrected = freshEmail('h64i-ok');
    const directOk = await http().patch(`/rest/v1/staff/${direct.profileId}/email`).set(bearer(token)).send({ email: corrected, currentPassword: who.password, code: codeAt(secret, 0) });
    expect(directOk.status).toBe(200);
    expect(directOk.body).toEqual({ email: corrected });
    const pendingOk = await http().patch(`/rest/v1/staff/${pending.profileId}/pending-email`).set(bearer(token)).send({ email: freshEmail('h64i-pok'), currentPassword: who.password, code: codeAt(secret, 1) });
    expect(pendingOk.status).toBe(200);
  });

  it('ABUSE: an actor with two-factor off still needs the password for an INVITED correction and a pending-email change', async () => {
    const { who } = await seededManager('h64p');
    const token = await plainToken(who);
    const created = await http().post('/rest/v1/staff').set(bearer(token)).send({ email: freshEmail('h64p-inv'), firstName: 'Pending', lastName: 'Person' });
    expect(created.status).toBe(201);
    for (const path of [`/rest/v1/staff/${created.body.id}/email`, `/rest/v1/staff/${created.body.id}/pending-email`]) {
      const res = await http().patch(path).set(bearer(token)).send({ email: freshEmail('h64p') });
      expect({ path, status: res.status, code: res.body.code }).toEqual({ path, status: 403, code: 'STEP_UP_REQUIRED' });
    }
    expect(await owner.query(`SELECT 1 FROM core."user" WHERE email = $1`, [created.body.email])).toHaveLength(1);
  });

  it('ABUSE: the same code sent twice at once starts at most one email change (replay protection under a race)', async () => {
    await earlyInStep(10);
    const { who, organisationId } = await seededManager('h64race');
    const { token, secret } = await enrolledSession(who);
    const s1 = await factory.createStaff({ id: organisationId } as never, { owner: who, label: 'h64r1' });
    const s2 = await factory.createStaff({ id: organisationId } as never, { owner: who, label: 'h64r2' });
    const code = codeAt(secret, 0);
    const [a, b] = await Promise.all(
      [s1, s2].map((s) => http().patch(`/rest/v1/staff/${s.profileId}/email`).set(bearer(token)).send({ email: freshEmail('h64race'), currentPassword: who.password, code })),
    );
    expect([a!.status, b!.status].sort()).toEqual([200, 403]);
    expect([a!, b!].find((r) => r.status === 403)!.body.code).toBe('STEP_UP_MFA_INVALID');
    expect((await pendingRequests(s1.userId)) + (await pendingRequests(s2.userId))).toBe(1);
  });

  it(`ABUSE (#525 review): after ${STEP_UP_PASSWORD_LIMIT.capacity} wrong step-up passwords the next attempt is 429, even with the right password`, async () => {
    const { who } = await seededManager('h64lim');
    const token = await plainToken(who);
    const bucket = `crewflow:test:login-rate:step-up-password:${sha256(who.userId)}`;
    try {
      for (let i = 0; i < STEP_UP_PASSWORD_LIMIT.capacity; i++) {
        const res = await http().post('/rest/v1/auth/step-up').set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: `wrong-${i}` });
        expect(res.status).toBe(403);
      }
      const limited = await http().post('/rest/v1/auth/step-up').set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: who.password });
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ code: 'STEP_UP_RATE_LIMITED', retryAfter: expect.any(Number) });
      expect(await stepUpFailures(who.userId, 'password_rate_limited')).toBe(1);
      // The same bucket covers the inline proofs (an email change here), not only POST /auth/step-up.
      const staff = await factory.createStaff({ id: who.organisationId } as never, { owner: who, label: 'h64lims' });
      const change = await http().patch(`/rest/v1/staff/${staff.profileId}/email`).set(bearer(token)).send({ email: freshEmail('h64lim'), currentPassword: who.password });
      expect(change.status).toBe(429);
    } finally {
      await redis.client.del(bucket);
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
