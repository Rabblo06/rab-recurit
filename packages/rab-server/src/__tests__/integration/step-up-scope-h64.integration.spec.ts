import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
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
 *  - Generating new backup codes no longer needs a code, but still needs "it is really you, now": the password inline,
 *    or a fresh password step-up grant of this session.
 * Real PostgreSQL with RLS, real Redis, real HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';

describeIfDb('H64 step-up scope: email change keeps the code, backup codes do not (integration)', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const freshEmail = (label: string) => `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const loginWeb = (who: Pick<TestIdentity, 'email' | 'password'>) =>
    http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: who.email, password: who.password });
  const pendingRequests = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.email_change_request WHERE user_id = $1`, [userId]))[0].n as number;
  const emailOf = async (userId: string) => (await owner.query(`SELECT email FROM core."user" WHERE id = $1`, [userId]))[0].email as string;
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

  // ---------------------------------------------------------------- backup codes: proof yes, code no

  it('new backup codes: the password alone is enough with two-factor on (no code), and the old set stops working', async () => {
    const { who } = await seededManager('h64r');
    const { token, recoveryCodes } = await enrolledSession(who);

    const res = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({ currentPassword: who.password });
    expect(res.status).toBe(200);
    expect(res.body.recoveryCodes).toHaveLength(10);
    const [audit] = await owner.query(
      `SELECT metadata FROM core.audit_log WHERE action = 'user.mfa_recovery_codes_regenerated' AND target_user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [who.userId],
    );
    expect(audit.metadata.provedWith).toBe('password');

    const challenged = await loginWeb(who);
    const old = await http().post('/rest/v1/auth/mfa/challenge/verify').set('Origin', ORIGIN).send({ challengeToken: challenged.body.challengeToken, code: recoveryCodes[2] });
    expect(old.status).toBe(401);
  });

  it('ABUSE: new backup codes without the password or a fresh password step-up are refused (403), and a wrong password too', async () => {
    const { who } = await seededManager('h64n');
    const { token } = await enrolledSession(who);
    const before = (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'user.mfa_recovery_codes_regenerated' AND target_user_id = $1`, [who.userId]))[0].n;

    // A young session is not proof by itself: its sign-in grant does not count for a password account.
    const none = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({});
    expect(none.status).toBe(403);
    expect(none.body.code).toBe('STEP_UP_REQUIRED');
    const wrong = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({ currentPassword: 'not-the-password' });
    expect(wrong.status).toBe(403);

    const after = (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'user.mfa_recovery_codes_regenerated' AND target_user_id = $1`, [who.userId]))[0].n;
    expect(after).toBe(before);
  });

  it('new backup codes: a fresh password step-up grant of this session still counts as the proof', async () => {
    await earlyInStep(10);
    const { who } = await seededManager('h64g');
    const { token, secret } = await enrolledSession(who);
    const stepUp = await http().post('/rest/v1/auth/step-up').set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: who.password, code: codeAt(secret, 0) });
    expect(stepUp.status).toBe(200);
    const res = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({});
    expect(res.status).toBe(200);
    expect(res.body.recoveryCodes).toHaveLength(10);
  });

  it('new backup codes for an account with two-factor off: 409, nothing generated', async () => {
    const { who } = await seededManager('h64o');
    const token = await plainToken(who);
    const res = await http().post('/rest/v1/auth/mfa/recovery-codes').set(bearer(token)).send({ currentPassword: who.password });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('MFA_NOT_ENABLED');
  });
});
