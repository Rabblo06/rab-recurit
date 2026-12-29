import 'reflect-metadata';
import { PasswordResetTokenPurpose } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuditAction } from '../../engine/core-modules/audit/audit.service';
import { AccountLifecycleService } from '../../engine/core-modules/auth/services/account-lifecycle.service';
import { LoginSecondFactorPolicyService } from '../../engine/core-modules/auth/services/login-second-factor-policy.service';
import { PasswordResetTokenService } from '../../engine/core-modules/auth/token/services/password-reset-token.service';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { CONFIRM_ENROLMENT_REQUIRED_MESSAGE } from '../../modules/identity/services/email-change.service';
import { OWN_EMAIL_CHANGE_DAILY_LIMIT, OwnEmailChangeService } from '../../modules/identity/services/own-email-change.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { codeAt, earlyInStep, secretFromOtpauth } from './helpers/mfa-test-kit';
import { insertMembership, TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner H103 / §R.7 (27 Dec 2026 04:15 and 04:30), like Twenty: a signed-in user changes THEIR OWN sign-in email.
 * Twenty: user.resolver.ts:785 updateUserEmail (editableProfileFields :790, step-up if enabled :799-806),
 * user.service.ts:662 updateUserEmail (different, single workspace, not in use) and :624 updateEmailFromVerificationToken.
 *  - POST /rest/v1/profile/email {newEmail, code?} → 202; nothing changes until the 1-hour link is used.
 *  - The organisation setting `self_email_change_roles` (default managers only) decides who may.
 *  - Two-factor on: a fresh current code (missing / wrong / replayed → 403). Two-factor off: no code and no password.
 *  - In use by another account, here or in another organisation: 409 EMAIL_ALREADY_IN_USE "This email is already in use."
 *    (owner H118, like Twenty), behind the daily limit; "the same as now" keeps the generic 409 EMAIL_UNAVAILABLE.
 *  - Refused while impersonating, for a platform administrator, and for a member of more than one workspace.
 *  - 1 minute between sends, 5 a day per user and per recipient; a new request supersedes the open one.
 *  - Audited, and the old address gets a notice when it is requested and when it changes.
 * Real PostgreSQL with RLS, real Redis, real HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';
const VERIFY_SUBJECT = 'Confirm your new Crewflow sign-in email';
const REQUESTED_SUBJECT = 'A change to your Crewflow sign-in email was requested';
const CHANGED_SUBJECT = 'Your Crewflow sign-in email was changed';

describeIfDb('H103: change your own email, like Twenty (integration)', () => {
  jest.setTimeout(300_000);

  let app: INestApplication;
  let owner: DataSource;
  let appDataSource: DataSource;
  let factory: TestIdentityFactory;
  let redis: AuthCacheRedisClientProvider;
  let service: OwnEmailChangeService;
  let secondFactor: LoginSecondFactorPolicyService;
  let lifecycle: AccountLifecycleService;
  let resetTokens: PasswordResetTokenService;
  let tenantContext: TenantContextService;

  const http = () => request(app.getHttpServer());
  const sidOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
  const freshEmail = (label: string) => `${label}-${randomUUID().slice(0, 8)}@example.test`;
  const changeEmail = (token: string, body: Record<string, unknown>) => http().post('/rest/v1/profile/email').set(bearer(token)).send(body);
  const resend = (token: string) => http().post('/rest/v1/profile/email/resend').set(bearer(token)).send({});
  const profile = (token: string) => http().get('/rest/v1/profile').set(bearer(token));
  const confirm = (token: string) => http().post('/rest/v1/email-change/confirm').send({ token });

  const userRow = async (userId: string) =>
    (await owner.query(`SELECT email, security_version::int AS v FROM core."user" WHERE id = $1`, [userId]))[0] as { email: string; v: number };
  const openRequests = async (userId: string) =>
    (await owner.query(
      `SELECT id, new_email, token_hash, created_at, expires_at FROM core.email_change_request
        WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL ORDER BY created_at`,
      [userId],
    )) as Array<{ id: string; new_email: string; token_hash: string; created_at: Date; expires_at: Date }>;
  const allRequests = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.email_change_request WHERE user_id = $1`, [userId]))[0].n as number;
  const outboxTo = async (recipient: string, subject: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.email_outbox WHERE recipient_email = $1 AND rendered_subject = $2`, [recipient, subject]))[0].n as number;
  const audits = async (userId: string, action: string) =>
    (await owner.query(`SELECT metadata FROM core.audit_log WHERE target_user_id = $1 AND action = $2 ORDER BY created_at`, [userId, action])) as Array<{
      metadata: Record<string, unknown>;
    }>;
  /** Replaces the open request's token with one the test knows (only the SHA-256 is stored; the real one is only in the email). */
  const knownToken = async (userId: string): Promise<string> => {
    const token = randomBytes(32).toString('hex');
    if ((await openRequests(userId)).length !== 1) throw new Error('knownToken: expected exactly one open request');
    await owner.query(
      `UPDATE core.email_change_request SET token_hash = $2 WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`,
      [userId, sha256(token)],
    );
    return token;
  };
  const setRoles = (organisationId: string, roles: string[]) =>
    owner.query(`UPDATE core.organisation SET self_email_change_roles = $2::text[] WHERE id = $1`, [organisationId, roles]);
  const redisKey = (kind: string, value: string) => `crewflow:test:login-rate:own-email-${kind}:${sha256(value)}`;
  const clearCooldown = (userId: string) => redis.client.del(redisKey('cooldown', userId));

  async function seededOrg(label: string, managers = 1, opts: { firstIsPlatformAdmin?: boolean } = {}) {
    const seeded = await factory.createOrganisationWithManagers(managers, { permissions: 'production', workspace: true, label, ...opts });
    return { organisationId: seeded.organisation.id, organisation: seeded.organisation, managers: seeded.managers as TestIdentity[] };
  }

  async function webToken(who: TestIdentity): Promise<string> {
    const res = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: who.email, password: who.password });
    if (res.status !== 200) throw new Error(`setup login returned ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.accessToken as string;
  }

  /** Enrols with the code of step -1, then signs in again through the challenge with a backup code (step 0 stays unused). */
  async function enrolledSession(who: TestIdentity): Promise<{ token: string; secret: Buffer }> {
    const first = await webToken(who);
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set(bearer(first)).send({ currentPassword: who.password });
    expect(started.status).toBe(200);
    const secret = secretFromOtpauth(started.body.otpauthUri);
    const confirmed = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set(bearer(first)).send({ code: codeAt(secret, -1) });
    expect(confirmed.status).toBe(200);
    const challenged = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: who.email, password: who.password });
    expect(challenged.status).toBe(409);
    const verified = await http()
      .post('/rest/v1/auth/mfa/challenge/verify')
      .set('Origin', ORIGIN)
      .send({ challengeToken: challenged.body.challengeToken, code: (confirmed.body.recoveryCodes as string[])[0] });
    expect(verified.status).toBe(200);
    return { token: verified.body.accessToken as string, secret };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    appDataSource = moduleRef.get(DataSource);
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    service = moduleRef.get(OwnEmailChangeService);
    secondFactor = moduleRef.get(LoginSecondFactorPolicyService, { strict: false });
    lifecycle = moduleRef.get(AccountLifecycleService, { strict: false });
    resetTokens = moduleRef.get(PasswordResetTokenService, { strict: false });
    tenantContext = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({
      app,
      dataSource: appDataSource,
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  // ------------------------------------------------------------------------------------------------ the whole journey

  it('a manager with two-factor off: no code and no password; a 1-hour link; nothing changes until it is used; audited; the old address is told twice', async () => {
    const { managers } = await seededOrg('own1');
    const me = managers[0]!;
    const token = await webToken(me);
    const before = await userRow(me.userId);
    const target = freshEmail('own1-new');

    const view = await profile(token);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ canChangeEmail: true, emailChangeBlockedReason: null, pendingEmailChange: null });

    const res = await changeEmail(token, { newEmail: `  ${target.toUpperCase()} ` });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ pendingEmail: target, resendAvailableAt: expect.any(String), expiresAt: expect.any(String) });

    // Nothing changed yet; one open request for exactly 1 hour; the verification went to the NEW address only.
    expect(await userRow(me.userId)).toEqual(before);
    const [open] = await openRequests(me.userId);
    expect(open!.new_email).toBe(target);
    expect(new Date(open!.expires_at).getTime() - new Date(open!.created_at).getTime()).toBeGreaterThan(59 * 60_000);
    expect(new Date(open!.expires_at).getTime() - new Date(open!.created_at).getTime()).toBeLessThanOrEqual(60 * 60_000 + 5_000);
    expect(await outboxTo(target, VERIFY_SUBJECT)).toBe(1);
    expect(await outboxTo(before.email, VERIFY_SUBJECT)).toBe(0);
    expect(await outboxTo(before.email, REQUESTED_SUBJECT)).toBe(1);
    const [requested] = await audits(me.userId, 'user.email_change_requested');
    expect(requested!.metadata).toMatchObject({ from: before.email, to: target, self: true });

    const pending = await profile(token);
    expect(pending.body.pendingEmailChange).toMatchObject({ email: target, expiresAt: expect.any(String), resendAvailableAt: expect.any(String) });

    // The link: the email changes now, every session ends, and the old address is told.
    const done = await confirm(await knownToken(me.userId));
    expect(done.status).toBe(200);
    const after = await userRow(me.userId);
    expect(after.email).toBe(target);
    expect(after.v).toBe(before.v + 1);
    expect((await profile(token)).status).toBe(401);
    expect(await audits(me.userId, 'user.email_change_confirmed')).toHaveLength(1);
    expect(await outboxTo(before.email, CHANGED_SUBJECT)).toBe(1);
    expect((await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: target, password: me.password })).status).toBe(200);
  });

  // ------------------------------------------------------------------------------------------- the organisation setting

  it('ABUSE: staff may not by default; the organisation can allow staff, and can stop managers; every refusal writes nothing', async () => {
    const { organisationId, organisation, managers } = await seededOrg('own2');
    const manager = managers[0]!;
    const staff = await factory.createStaff(organisation, { owner: manager, label: 'own2s' });
    const staffToken = await factory.login(staff);
    const managerToken = await webToken(manager);

    const view = await profile(staffToken);
    expect(view.body).toMatchObject({ canChangeEmail: false, emailChangeBlockedReason: 'ORGANISATION_SETTING' });
    const target = freshEmail('own2-staff');
    const refused = await changeEmail(staffToken, { newEmail: target });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'EMAIL_CHANGE_NOT_ALLOWED', reason: 'ORGANISATION_SETTING' });
    expect(await allRequests(staff.userId)).toBe(0);
    expect(await outboxTo(target, VERIFY_SUBJECT)).toBe(0);
    expect(await audits(staff.userId, 'user.email_change_requested')).toHaveLength(0);

    await setRoles(organisationId, ['manager', 'staff']);
    expect((await profile(staffToken)).body).toMatchObject({ canChangeEmail: true, emailChangeBlockedReason: null });
    expect((await changeEmail(staffToken, { newEmail: target })).status).toBe(202);

    await setRoles(organisationId, []);
    const managerRefused = await changeEmail(managerToken, { newEmail: freshEmail('own2-mgr') });
    expect(managerRefused.status).toBe(403);
    expect(managerRefused.body).toMatchObject({ code: 'EMAIL_CHANGE_NOT_ALLOWED', reason: 'ORGANISATION_SETTING' });
    expect(await allRequests(manager.userId)).toBe(0);
    // An open request does not survive a switch-off for resend either.
    await clearCooldown(staff.userId);
    expect((await resend(staffToken)).status).toBe(403);
  });

  it('ABUSE: with no tenant context bound, the runtime role reads no organisation setting at all (fail closed)', async () => {
    const rows = await appDataSource.query(`SELECT self_email_change_roles FROM core.organisation`);
    expect(rows).toEqual([]);
  });

  // ----------------------------------------------------------------------------------------------------- two-factor on

  it('ABUSE: two-factor on: a missing, wrong or replayed code is 403 and writes nothing; a fresh current code is accepted', async () => {
    const { managers } = await seededOrg('own3');
    const me = managers[0]!;
    const { token, secret } = await enrolledSession(me);

    const missing = await changeEmail(token, { newEmail: freshEmail('own3-a') });
    expect(missing.status).toBe(403);
    expect(missing.body.code).toBe('STEP_UP_MFA_REQUIRED');
    const wrong = await changeEmail(token, { newEmail: freshEmail('own3-b'), code: codeAt(secret, 0) === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.code).toBe('STEP_UP_MFA_INVALID');
    expect(await allRequests(me.userId)).toBe(0);

    await earlyInStep(10);
    const code = codeAt(secret, 0);
    expect((await changeEmail(token, { newEmail: freshEmail('own3-c'), code })).status).toBe(202);
    const replayed = await changeEmail(token, { newEmail: freshEmail('own3-d'), code });
    expect(replayed.status).toBe(403);
    expect(replayed.body.code).toBe('STEP_UP_MFA_INVALID');
    expect(await allRequests(me.userId)).toBe(1);
  });

  it('ABUSE (#543 review, HIGH): two-factor on, called on the SERVICE directly (no route, no DTO): no code or a wrong code is refused, nothing written', async () => {
    const { managers } = await seededOrg('own3s');
    const me = managers[0]!;
    const { token, secret } = await enrolledSession(me);
    // The enrolled user's own signed-in context (layer 2: a job or another service calling OwnEmailChangeService).
    const ctx = { organisationId: me.organisationId, workspaceId: me.workspaceId ?? null, userId: me.userId, role: '', sessionId: sidOf(token), applicationTarget: 'manager_web' } as unknown as AuthContext;

    await expect(service.request(ctx, { newEmail: freshEmail('own3s-a') })).rejects.toMatchObject({ response: { code: 'STEP_UP_MFA_REQUIRED' } });
    await expect(service.request(ctx, { newEmail: freshEmail('own3s-b'), code: '' })).rejects.toMatchObject({ response: { code: 'STEP_UP_MFA_REQUIRED' } });
    const wrong = codeAt(secret, 0) === '000000' ? '111111' : '000000';
    await expect(service.request(ctx, { newEmail: freshEmail('own3s-c'), code: wrong })).rejects.toMatchObject({ response: { code: 'STEP_UP_MFA_INVALID' } });
    expect(await allRequests(me.userId)).toBe(0);
    expect(await audits(me.userId, 'user.email_change_requested')).toHaveLength(0);

    // A fresh code through the service works once; the same code again is a replay.
    await earlyInStep(10);
    const code = codeAt(secret, 0);
    await expect(service.request(ctx, { newEmail: freshEmail('own3s-d'), code })).resolves.toMatchObject({ pendingEmail: expect.any(String) });
    await expect(service.request(ctx, { newEmail: freshEmail('own3s-e'), code })).rejects.toMatchObject({ response: { code: 'STEP_UP_MFA_INVALID' } });
    expect(await allRequests(me.userId)).toBe(1);
  });

  it('ABUSE: the body cannot carry anything else (organisationId, userId, a password): 400, nothing written', async () => {
    const { organisationId, managers } = await seededOrg('own4');
    const me = managers[0]!;
    const token = await webToken(me);
    for (const extra of [{ organisationId }, { userId: randomUUID() }, { currentPassword: me.password }]) {
      expect((await changeEmail(token, { newEmail: freshEmail('own4'), ...extra })).status).toBe(400);
    }
    expect((await changeEmail(token, { newEmail: 'not-an-email' })).status).toBe(400);
    expect((await changeEmail(token, { newEmail: freshEmail('own4'), code: '12ab56' })).status).toBe(400);
    expect(await allRequests(me.userId)).toBe(0);
  });

  // ------------------------------------------------------------------------------- in use (H118) / the same as now

  it('"in use here" and "in use in another organisation" are 409 EMAIL_ALREADY_IN_USE (owner H118, like Twenty); nothing written', async () => {
    const { managers } = await seededOrg('own5', 2);
    const [me, colleague] = managers as [TestIdentity, TestIdentity];
    const elsewhere = (await seededOrg('own5x')).managers[0]!;
    const token = await webToken(me);
    try {
      for (const newEmail of [colleague.email, elsewhere.email, elsewhere.email.toUpperCase()]) {
        const res = await changeEmail(token, { newEmail });
        expect({ status: res.status, code: res.body.code, message: res.body.message }).toEqual({
          status: 409,
          code: 'EMAIL_ALREADY_IN_USE',
          message: 'This email is already in use.',
        });
      }
      expect(await allRequests(me.userId)).toBe(0);
      expect(await audits(me.userId, 'user.email_change_requested')).toHaveLength(0);
      // #557 review L3: every probe leaves one refusal row of its own, and none of them carries the address probed.
      const refusals = await audits(me.userId, 'user.email_change_refused');
      expect(refusals).toHaveLength(3);
      for (const r of refusals) {
        expect(r.metadata).toEqual({ self: true, operation: 'request', reason: 'EMAIL_ALREADY_IN_USE' });
        expect(JSON.stringify(r.metadata)).not.toContain('@');
      }
    } finally {
      await redis.client.del(redisKey('user', me.userId), redisKey('cooldown', me.userId), redisKey('recipient', colleague.email.toLowerCase()), redisKey('recipient', elsewhere.email.toLowerCase()));
    }
  });

  it('ABUSE: "the same as now" keeps the generic 409 EMAIL_UNAVAILABLE (not opened up by H118); nothing written', async () => {
    const { managers } = await seededOrg('own5s');
    const me = managers[0]!;
    const token = await webToken(me);
    try {
      for (const newEmail of [me.email, me.email.toUpperCase()]) {
        const res = await changeEmail(token, { newEmail });
        expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: 'EMAIL_UNAVAILABLE' });
      }
      expect(await allRequests(me.userId)).toBe(0);
      const refusals = await audits(me.userId, 'user.email_change_refused');
      expect(refusals.map((r) => r.metadata)).toEqual([
        { self: true, operation: 'request', reason: 'EMAIL_UNAVAILABLE' },
        { self: true, operation: 'request', reason: 'EMAIL_UNAVAILABLE' },
      ]);
    } finally {
      await redis.client.del(redisKey('user', me.userId), redisKey('cooldown', me.userId));
    }
  });

  it(`ABUSE (H118 enumeration cap): each in-use probe spends the daily limit; after ${OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity} the next probe is 429 and says nothing about the address`, async () => {
    const { managers } = await seededOrg('own5e', 2);
    const [me, colleague] = managers as [TestIdentity, TestIdentity];
    const token = await webToken(me);
    try {
      for (let i = 0; i < OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity; i++) {
        const probe = await changeEmail(token, { newEmail: i % 2 === 0 ? colleague.email : freshEmail(`own5e-${i}`) });
        expect(probe.status).toBe(i % 2 === 0 ? 409 : 202);
        await clearCooldown(me.userId);
      }
      // The limit answers before the availability check: an address in use and a free one get the same 429.
      for (const newEmail of [colleague.email, freshEmail('own5e-free')]) {
        const limited = await changeEmail(token, { newEmail });
        expect(limited.status).toBe(429);
        expect(limited.body).toMatchObject({ code: 'RATE_LIMITED' });
        expect(JSON.stringify(limited.body)).not.toContain('IN_USE');
      }
    } finally {
      await redis.client.del(redisKey('user', me.userId), redisKey('cooldown', me.userId), redisKey('recipient', colleague.email.toLowerCase()));
    }
  });

  // ------------------------------------------------------------------------------------------- who can never do it

  it('ABUSE: a member of more than one workspace is refused with Twenty\'s message (owner 04:30)', async () => {
    const { organisationId, managers } = await seededOrg('own6', 2);
    const [me, other] = managers as [TestIdentity, TestIdentity];
    // A second membership row in another workspace. The database allows at most ONE active membership per user
    // (workspace_membership_one_active_per_user), so the other row is a suspended one; R3 counts every row, like Twenty's
    // countUserWorkspaces counts every userWorkspace.
    await owner.transaction((m) => insertMembership(m, organisationId, me.userId, other.workspaceId!, 'suspended'));
    const token = await webToken(me);

    expect((await profile(token)).body).toMatchObject({ canChangeEmail: false, emailChangeBlockedReason: 'MULTIPLE_WORKSPACES' });
    const res = await changeEmail(token, { newEmail: freshEmail('own6') });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'EMAIL_CHANGE_MULTIPLE_WORKSPACES', message: 'Email can only be updated when you belong to a single workspace.' });
    expect(await allRequests(me.userId)).toBe(0);
  });

  it('ABUSE: a platform administrator cannot change their own email here (owner Q1, the same rule as the confirm step)', async () => {
    const { managers } = await seededOrg('own7');
    const me = managers[0]!;
    await factory.grantPlatformAdmin(me.userId);
    const token = await factory.login(me);

    expect((await profile(token)).body).toMatchObject({ canChangeEmail: false, emailChangeBlockedReason: 'PLATFORM_ADMIN' });
    const res = await changeEmail(token, { newEmail: freshEmail('own7') });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'EMAIL_CHANGE_NOT_ALLOWED', reason: 'PLATFORM_ADMIN' });
    expect(await allRequests(me.userId)).toBe(0);
  });

  it('ABUSE: while impersonating (Admin Inspect) it is refused at the route AND in the service (layer 2); nothing is written', async () => {
    const { managers } = await seededOrg('own8', 2, { firstIsPlatformAdmin: true });
    const [admin, target] = managers as [TestIdentity, TestIdentity];
    const adminToken = await factory.login(admin);
    const started = await http().post(`/rest/v1/admin/inspect/${target.userId}`).set(bearer(adminToken));
    expect(started.status).toBe(201);
    const sessionId = started.body.sessionId as string;

    const view = await profile(adminToken).set('X-Inspect-Session-Id', sessionId);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ id: target.userId, canChangeEmail: false, emailChangeBlockedReason: 'IMPERSONATING', pendingEmailChange: null });
    const viaRoute = await http().post('/rest/v1/profile/email').set(bearer(adminToken)).set('X-Inspect-Session-Id', sessionId).send({ newEmail: freshEmail('own8') });
    expect(viaRoute.status).toBe(403);
    // #543 review (INFO): resend is refused while impersonating too, at the route.
    const resendViaRoute = await http().post('/rest/v1/profile/email/resend').set(bearer(adminToken)).set('X-Inspect-Session-Id', sessionId).send({});
    expect(resendViaRoute.status).toBe(403);

    // Layer 2: a job or another service calling the service directly with an inspecting context gets the same refusal.
    const ctx = { ...(await factory.signedInContext(target)), inspectedBy: admin.userId } as unknown as AuthContext;
    await expect(service.request(ctx, { newEmail: freshEmail('own8b') })).rejects.toMatchObject({ response: { code: 'IMPERSONATION_NOT_ALLOWED' } });
    await expect(service.resend(ctx)).rejects.toMatchObject({ response: { code: 'IMPERSONATION_NOT_ALLOWED' } });
    expect(await allRequests(target.userId)).toBe(0);
  });

  // ---------------------------------------------------------------------------------------------------------- limits

  it('resend: 1 minute between sends; then a new link and the old one stops working; with nothing open it is 404', async () => {
    const { managers } = await seededOrg('own9');
    const me = managers[0]!;
    const token = await webToken(me);

    const nothingOpen = await resend(token);
    expect(nothingOpen.status).toBe(404);
    expect(nothingOpen.body.code).toBe('EMAIL_CHANGE_NOT_PENDING');
    await clearCooldown(me.userId);
    const target = freshEmail('own9');
    const oldToken = await (async () => {
      expect((await changeEmail(token, { newEmail: target })).status).toBe(202);
      return knownToken(me.userId);
    })();

    const tooSoon = await resend(token);
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body).toMatchObject({ code: 'EMAIL_CHANGE_RESEND_TOO_SOON', retryAfter: expect.any(Number) });
    expect(await audits(me.userId, 'user.email_change_refused')).toEqual([
      { metadata: { self: true, operation: 'resend', reason: 'EMAIL_CHANGE_RESEND_TOO_SOON' } },
    ]);

    await clearCooldown(me.userId);
    expect(await audits(me.userId, 'user.email_change_requested')).toHaveLength(1);
    const again = await resend(token);
    expect(again.status).toBe(202);
    // #557 review L3: the resend issued a new live link, so it has its own audit row.
    const requested = await audits(me.userId, 'user.email_change_requested');
    expect(requested).toHaveLength(2);
    expect(requested[1]!.metadata).toEqual({ to: target, self: true, resend: true });
    expect(again.body).toMatchObject({ resendAvailableAt: expect.any(String) });
    expect(await outboxTo(target, VERIFY_SUBJECT)).toBe(2);
    const [open] = await openRequests(me.userId);
    expect(open!.token_hash).not.toBe(sha256(oldToken));
    expect((await confirm(oldToken)).status).toBe(400);
    expect((await userRow(me.userId)).email).toBe(me.email);
  });

  it('a new request supersedes the open one: the first link stops working; the newer link works, once', async () => {
    const { managers } = await seededOrg('own10');
    const me = managers[0]!;
    const token = await webToken(me);
    expect((await changeEmail(token, { newEmail: freshEmail('own10a') })).status).toBe(202);
    const first = await knownToken(me.userId);
    const second = freshEmail('own10b');
    expect((await changeEmail(token, { newEmail: second })).status).toBe(202);
    const open = await openRequests(me.userId);
    expect(open.map((r) => r.new_email)).toEqual([second]);
    expect((await confirm(first)).status).toBe(400);
    expect((await userRow(me.userId)).email).toBe(me.email);
    // Restored from #525's removed request() test ("a newer request supersedes an older one", #504/#526 review): the
    // superseding request is the live one. Its link applies the NEWER address, and only once.
    const newer = await knownToken(me.userId);
    expect((await confirm(newer)).status).toBe(200);
    expect((await userRow(me.userId)).email).toBe(second);
    expect((await confirm(newer)).status).toBe(400);
  });

  it('the confirmation link lasts 1 hour: used 61 minutes after it was issued it is refused (400, the uniform invalid-link answer) and nothing changes', async () => {
    // Replaces #499's "row 10 ... refused after 61 minutes" check, which lived on the manager route #525 removed.
    const { managers } = await seededOrg('own10x');
    const me = managers[0]!;
    const token = await webToken(me);
    const before = await userRow(me.userId);
    const target = freshEmail('own10x');
    expect((await changeEmail(token, { newEmail: target })).status).toBe(202);
    const link = await knownToken(me.userId);
    await owner.query(
      `UPDATE core.email_change_request SET created_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute' WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`,
      [me.userId],
    );
    const refused = await confirm(link);
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe('This confirmation link is invalid or has expired.');
    // Nothing changed: same email and security version, nothing confirmed or audited, no "changed" notice, and the
    // session still works.
    expect(await userRow(me.userId)).toEqual(before);
    expect(await audits(me.userId, 'user.email_change_confirmed')).toHaveLength(0);
    expect(await outboxTo(before.email, CHANGED_SUBJECT)).toBe(0);
    expect((await profile(token)).status).toBe(200);
  });

  it('a pending change does nothing until it is confirmed: the old address stays the sign-in, the old address is told without the new one, a reset asked at the new address issues nothing, the session keeps working', async () => {
    // Restored from #525's removed request() test ("the takeover chain is broken: the change is only pending…",
    // #504/#526 review), against the own-email flow. Same statements as main's email-change-takeover spec.
    const { managers } = await seededOrg('own34');
    const me = managers[0]!;
    const token = await webToken(me);
    const before = await userRow(me.userId);
    const target = freshEmail('own34-new');
    expect((await changeEmail(token, { newEmail: target })).status).toBe(202);
    expect(await userRow(me.userId)).toEqual(before); // the old address stays authoritative
    expect((await openRequests(me.userId)).map((r) => r.new_email)).toEqual([target]);

    // The old address is told, and the notice never discloses the new address.
    const [notice] = await owner.query(
      `SELECT rendered_text FROM core.email_outbox WHERE recipient_email = $1 AND rendered_subject LIKE 'A change to your Crewflow sign-in email%' ORDER BY created_at DESC LIMIT 1`,
      [before.email],
    );
    expect(notice).toBeDefined();
    expect(notice.rendered_text).not.toContain(target);

    // A password reset asked for at the NEW address issues no reset token for this account.
    const resetTokenCount = async () =>
      (await owner.query(`SELECT count(*)::int AS n FROM core.password_reset_token WHERE user_id = $1`, [me.userId]))[0].n as number;
    const tokensBefore = await resetTokenCount();
    await http().post('/rest/v1/auth/forgot-password').set('x-client-platform', 'mobile').send({ email: target });
    expect(await resetTokenCount()).toBe(tokensBefore);

    // The new address cannot sign in yet (the uniform 401), and the current session is untouched.
    expect((await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: target, password: me.password })).status).toBe(401);
    expect((await profile(token)).status).toBe(200);
    expect(await userRow(me.userId)).toEqual(before);
  });

  it(`ABUSE: at most ${OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity} sends a day per user; the next one is 429 and writes nothing`, async () => {
    const { managers } = await seededOrg('own11');
    const me = managers[0]!;
    const token = await webToken(me);
    try {
      for (let i = 0; i < OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity; i++) {
        expect((await changeEmail(token, { newEmail: freshEmail(`own11-${i}`) })).status).toBe(202);
      }
      const beforeRows = await allRequests(me.userId);
      const limited = await changeEmail(token, { newEmail: freshEmail('own11-x') });
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ code: 'RATE_LIMITED', retryAfter: expect.any(Number) });
      expect(await allRequests(me.userId)).toBe(beforeRows);
      expect(await audits(me.userId, 'user.email_change_refused')).toEqual([{ metadata: { self: true, operation: 'request', reason: 'RATE_LIMITED' } }]);
    } finally {
      await redis.client.del(redisKey('user', me.userId), redisKey('cooldown', me.userId));
    }
  });

  it(`ABUSE (#557 review L2): at most ${OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity} sends a day to one RECIPIENT, across users; the next is 429 though that user's own budget is not spent`, async () => {
    const { managers } = await seededOrg('own12', 2);
    const [a, b] = managers as [TestIdentity, TestIdentity];
    const [tokenA, tokenB] = [await webToken(a), await webToken(b)];
    const shared = freshEmail('own12-shared');
    const fromA = OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity - 2;
    try {
      for (let i = 0; i < fromA; i++) expect((await changeEmail(tokenA, { newEmail: shared })).status).toBe(202);
      for (let i = fromA; i < OWN_EMAIL_CHANGE_DAILY_LIMIT.capacity; i++) expect((await changeEmail(tokenB, { newEmail: shared })).status).toBe(202);
      const sentToShared = await outboxTo(shared, VERIFY_SUBJECT);
      const rowsB = await allRequests(b.userId);

      const limited = await changeEmail(tokenB, { newEmail: shared });
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ code: 'RATE_LIMITED' });
      expect(await outboxTo(shared, VERIFY_SUBJECT)).toBe(sentToShared);
      expect(await allRequests(b.userId)).toBe(rowsB);
      // B's own budget still has sends left: it is the recipient's budget that refused.
      expect((await changeEmail(tokenB, { newEmail: freshEmail('own12-other') })).status).toBe(202);
    } finally {
      await redis.client.del(
        redisKey('user', a.userId),
        redisKey('user', b.userId),
        redisKey('recipient', shared),
        redisKey('cooldown', a.userId),
        redisKey('cooldown', b.userId),
      );
    }
  });

  it('ABUSE (#557 review L2): Redis down → request and resend are 503 and write nothing (fail closed, never unlimited)', async () => {
    const { managers } = await seededOrg('own13');
    const me = managers[0]!;
    const ctx = (await factory.signedInContext(me)) as unknown as AuthContext;
    const target = freshEmail('own13');
    await expect(service.request(ctx, { newEmail: target })).resolves.toMatchObject({ pendingEmail: target });
    const [openBefore] = await openRequests(me.userId);
    const rowsBefore = await allRequests(me.userId);
    const sentBefore = await outboxTo(target, VERIFY_SUBJECT);

    const down = () => Promise.reject(new Error('connect ECONNREFUSED (test)'));
    const spies = [
      jest.spyOn(redis.client, 'eval').mockImplementation(down as never),
      jest.spyOn(redis.client, 'set').mockImplementation(down as never),
      jest.spyOn(redis.client, 'pttl').mockImplementation(down as never),
    ];
    try {
      await expect(service.request(ctx, { newEmail: freshEmail('own13-b') })).rejects.toMatchObject({ status: 503 });
      await expect(service.resend(ctx)).rejects.toMatchObject({ status: 503 });
    } finally {
      for (const spy of spies) spy.mockRestore();
      await redis.client.del(redisKey('user', me.userId), redisKey('recipient', target), redisKey('cooldown', me.userId));
    }
    expect(await allRequests(me.userId)).toBe(rowsBefore);
    const [openAfter] = await openRequests(me.userId);
    expect(openAfter!.token_hash).toBe(openBefore!.token_hash);
    expect(await outboxTo(target, VERIFY_SUBJECT)).toBe(sentBefore);
    expect(await audits(me.userId, 'user.email_change_refused')).toHaveLength(0);
  });

  it('ABUSE (#557 review L4): called on the SERVICE directly, a malformed address is 400 and writes nothing (layer 2)', async () => {
    const { managers } = await seededOrg('own14');
    const me = managers[0]!;
    const ctx = (await factory.signedInContext(me)) as unknown as AuthContext;
    for (const newEmail of ['', '   ', 'not-an-email', 'a@b.com\r\nBcc: c@d.com', 'a b@example.test', '"x"@example.test', `${'a'.repeat(250)}@example.test`, undefined, 42]) {
      await expect(service.request(ctx, { newEmail: newEmail as unknown as string })).rejects.toMatchObject({ status: 400, response: { code: 'EMAIL_INVALID' } });
    }
    expect(await allRequests(me.userId)).toBe(0);
    expect(await audits(me.userId, 'user.email_change_requested')).toHaveLength(0);
  });
  // ------------------------------------------------------------------------- owner H123: "Require two-factor" on, not enrolled

  /**
   * Owner H123 (27 Dec 22:40): the one exception to "no two-factor needed": while the organisation's "Require two-factor"
   * switch is on and the member is not enrolled, refuse until they enrol. The switch itself is #512; until it merges the
   * policy's answer for this one account is pinned to `enroll` (every other account keeps the real policy), so this test
   * proves the email-change side on its own.
   */
  const requireEnrolmentFor = (userId: string) => {
    const real = secondFactor.requirementFor.bind(secondFactor);
    return jest.spyOn(secondFactor, 'requirementFor').mockImplementation(async (subject) => (subject.userId === userId ? 'enroll' : real(subject)));
  };

  it('ABUSE (owner H123): "Require two-factor" on and not enrolled: request, resend AND confirm are refused (403 STEP_UP_MFA_ENROLMENT_REQUIRED); nothing changes; with the switch off again the open link works', async () => {
    const { managers } = await seededOrg('own20');
    const me = managers[0]!;
    const token = await webToken(me);
    const target = freshEmail('own20-new');
    // A change opened BEFORE the switch went on.
    expect((await changeEmail(token, { newEmail: target })).status).toBe(202);
    const link = await knownToken(me.userId);
    const before = await userRow(me.userId);
    const [opened] = await openRequests(me.userId);

    const spy = requireEnrolmentFor(me.userId);
    try {
      expect((await profile(token)).body).toMatchObject({ canChangeEmail: false, emailChangeBlockedReason: 'TWO_FACTOR_ENROLMENT_REQUIRED' });

      const other = freshEmail('own20-other');
      const requested = await changeEmail(token, { newEmail: other });
      expect(requested.status).toBe(403);
      expect(requested.body).toMatchObject({ code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', reason: 'ORGANISATION_REQUIRES_TWO_FACTOR' });
      expect(await outboxTo(other, VERIFY_SUBJECT)).toBe(0);
      const refusals = await audits(me.userId, 'user.email_change_refused');
      expect(refusals[refusals.length - 1]!.metadata).toMatchObject({ operation: 'request', reason: 'STEP_UP_MFA_ENROLMENT_REQUIRED:ORGANISATION_REQUIRES_TWO_FACTOR' });

      await clearCooldown(me.userId);
      const resent = await resend(token);
      expect(resent.status).toBe(403);
      expect(resent.body).toMatchObject({ code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', reason: 'ORGANISATION_REQUIRES_TWO_FACTOR' });
      expect(await outboxTo(target, VERIFY_SUBJECT)).toBe(1);

      // The link opened before the switch went on does not complete either (fail closed), with a plain message.
      const confirmed = await confirm(link);
      expect(confirmed.status).toBe(403);
      expect(confirmed.body).toMatchObject({ code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', reason: 'ORGANISATION_REQUIRES_TWO_FACTOR', message: CONFIRM_ENROLMENT_REQUIRED_MESSAGE });
      expect(JSON.stringify(confirmed.body)).not.toContain(target);
      expect(JSON.stringify(confirmed.body)).not.toContain(before.email);
      expect(JSON.stringify(confirmed.body)).not.toContain(link);

      // Nothing written: same email and security version, the same single open request, the session still works.
      expect(await userRow(me.userId)).toEqual(before);
      const still = await openRequests(me.userId);
      expect(still).toHaveLength(1);
      expect(still[0]!.id).toBe(opened!.id);
      expect((await profile(token)).status).toBe(200);
      expect(await audits(me.userId, 'user.email_change_confirmed')).toHaveLength(0);
      expect(await outboxTo(before.email, CHANGED_SUBJECT)).toBe(0);

      // No oracle: a link that is not open still answers the ordinary invalid-link 400, not the 403.
      expect((await confirm(randomBytes(32).toString('hex'))).status).toBe(400);
    } finally {
      spy.mockRestore();
    }

    // The switch off again: the same open link now completes. (Enrolling instead cancels it: owner H148 (a), below.)
    expect((await confirm(link)).status).toBe(200);
    expect((await userRow(me.userId)).email).toBe(target);
    // And a used link stays a plain 400 even while enrolment would be required.
    const again = requireEnrolmentFor(me.userId);
    try {
      expect((await confirm(link)).status).toBe(400);
    } finally {
      again.mockRestore();
    }
  });

  // ------------------------------------- owner H124 A1: a password / session reset cancels the open own-email change

  const latestAudit = async (userId: string, action: string) =>
    ((await owner.query(
      `SELECT metadata FROM core.audit_log WHERE action = $2 AND (target_user_id = $1 OR actor_user_id = $1) ORDER BY created_at DESC LIMIT 1`,
      [userId, action],
    )) as Array<{ metadata: Record<string, unknown> }>)[0];

  /** Opens a change for `who` and returns a link the test knows. */
  async function openChange(who: TestIdentity, token: string): Promise<string> {
    expect((await changeEmail(token, { newEmail: freshEmail('a1') })).status).toBe(202);
    return knownToken(who.userId);
  }

  async function expectCancelledBySecurityReset(who: TestIdentity, link: string, emailBefore: string, action: string): Promise<void> {
    expect((await confirm(link)).status).toBe(400);
    expect((await userRow(who.userId)).email).toBe(emailBefore);
    expect(await openRequests(who.userId)).toHaveLength(0);
    const [last] = (await owner.query(
      `SELECT cancel_reason FROM core.email_change_request WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [who.userId],
    )) as Array<{ cancel_reason: string }>;
    expect(last!.cancel_reason).toBe('security_reset');
    expect((await latestAudit(who.userId, action))!.metadata).toMatchObject({ emailChangeCancelled: 1 });
    expect(await audits(who.userId, 'user.email_change_confirmed')).toHaveLength(0);
  }

  const A1_PASSWORD = 'An entirely new S3cret, owner H124!';

  it('owner H124 A1: a completed password reset (pre-auth, by link) cancels the open change; its link is then 400 and the email is unchanged', async () => {
    const { organisationId, managers } = await seededOrg('own21');
    const me = managers[0]!;
    const link = await openChange(me, await webToken(me));
    const before = await userRow(me.userId);
    const { token: resetToken } = await tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: me.userId, role: '' }, (manager) =>
      resetTokens.issue(manager, { organisationId, userId: me.userId, purpose: PasswordResetTokenPurpose.FORGOT_PASSWORD }),
    );
    expect((await http().post('/rest/v1/auth/reset-password').send({ token: resetToken, newPassword: A1_PASSWORD })).status).toBe(200);
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.PASSWORD_RESET_COMPLETED);
  });

  it('owner H124 A1: "sign out everywhere" cancels the open change; its link is then 400 and the email is unchanged', async () => {
    const { managers } = await seededOrg('own22');
    const me = managers[0]!;
    const token = await webToken(me);
    const link = await openChange(me, token);
    const before = await userRow(me.userId);
    const out = await http().post('/rest/v1/profile/sessions/logout-all').set(bearer(token)).send({});
    expect(out.status).toBeLessThan(300);
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.SESSION_REVOKED);
  });

  it('owner H124 A1: the forced password change (set-password) cancels the open change; its link is then 400 and the email is unchanged', async () => {
    const { managers } = await seededOrg('own23');
    const me = managers[0]!;
    const link = await openChange(me, await webToken(me));
    const before = await userRow(me.userId);
    await owner.query(`UPDATE core."user" SET must_reset_password = true WHERE id = $1`, [me.userId]);
    const forced = await webToken(me);
    expect((await http().post('/rest/v1/auth/set-password').set(bearer(forced)).send({ newPassword: A1_PASSWORD })).status).toBe(204);
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.PASSWORD_CHANGED);
  });

  it('owner H124 A1: an administrator password reset cancels the open change (layer 2: AccountLifecycleService itself); its link is then 400', async () => {
    const { organisationId, managers } = await seededOrg('own24', 2);
    const [admin, me] = [managers[0]!, managers[1]!];
    const link = await openChange(me, await webToken(me));
    const before = await userRow(me.userId);
    await tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: admin.userId, role: '' }, (manager) =>
      lifecycle.adminResetPassword(manager, { organisationId, workspaceId: null, userId: admin.userId, role: '' }, {
        targetUserId: me.userId,
        targetEmail: before.email,
        targetFirstName: 'Pat',
        organisationName: 'Own24',
      }),
    );
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.ADMIN_PASSWORD_RESET);
  });
  it('ABUSE (#557 delta review I5): A1 cancels only the reset user\'s own request: another user\'s open change, and the administrator\'s own, stay open', async () => {
    const { organisationId, managers } = await seededOrg('own25', 2);
    const [a, b] = [managers[0]!, managers[1]!];
    const aToken = await webToken(a);
    await openChange(a, aToken);
    await openChange(b, await webToken(b));

    // A signs out everywhere: only A's request is cancelled.
    expect((await http().post('/rest/v1/profile/sessions/logout-all').set(bearer(aToken)).send({})).status).toBeLessThan(300);
    expect(await openRequests(a.userId)).toHaveLength(0);
    expect(await openRequests(b.userId)).toHaveLength(1);

    // B, as the administrator, has an open change of their own and resets A's password: B's request stays open.
    await openChange(a, await webToken(a));
    const bEmail = (await userRow(b.userId)).email;
    const aEmail = (await userRow(a.userId)).email;
    await tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: b.userId, role: '' }, (manager) =>
      lifecycle.adminResetPassword(manager, { organisationId, workspaceId: null, userId: b.userId, role: '' }, {
        targetUserId: a.userId,
        targetEmail: aEmail,
        targetFirstName: 'Pat',
        organisationName: 'Own25',
      }),
    );
    expect(await openRequests(a.userId)).toHaveLength(0);
    expect(await openRequests(b.userId)).toHaveLength(1);
    expect((await userRow(b.userId)).email).toBe(bEmail);
  });

  // ------------- owner H148 (a), 28 Dec 09:00 (#557 delta review L1): the same §127 cancel at three more security reactions

  it('owner H148 (a): "sign out all other devices" (DELETE /profile/sessions, the web button) cancels the open change; the caller stays signed in', async () => {
    const { managers } = await seededOrg('own26');
    const me = managers[0]!;
    const other = await webToken(me); // the session this ends (e.g. a stolen one)
    const token = await webToken(me);
    const link = await openChange(me, other);
    const before = await userRow(me.userId);
    expect((await http().delete('/rest/v1/profile/sessions').set(bearer(token))).status).toBeLessThan(300);
    expect((await profile(token)).status).toBe(200);
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.SESSION_REVOKED);
    expect((await latestAudit(me.userId, AuditAction.SESSION_REVOKED))!.metadata).toMatchObject({ bulk: 'all_other_sessions' });
  });

  it('owner H148 (a): turning two-factor on in Settings cancels the open change; a refused code cancels nothing (the cancel rolls back)', async () => {
    const { managers } = await seededOrg('own27');
    const me = managers[0]!;
    const token = await webToken(me);
    const link = await openChange(me, token);
    const before = await userRow(me.userId);
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set(bearer(token)).send({ currentPassword: me.password });
    expect(started.status).toBe(200);
    const secret = secretFromOtpauth(started.body.otpauthUri);

    const wrong = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set(bearer(token)).send({ code: codeAt(secret, 0) === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('MFA_CODE_INVALID');
    expect(await openRequests(me.userId)).toHaveLength(1);

    expect((await http().post('/rest/v1/auth/mfa/enrolment/confirm').set(bearer(token)).send({ code: codeAt(secret, -1) })).status).toBe(200);
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.MFA_ENABLED);
  });

  it('owner H148 (a): enrolling at sign-in (the enrolment challenge) cancels the open change; a refused code cancels nothing', async () => {
    const { managers } = await seededOrg('own28');
    const me = managers[0]!;
    const link = await openChange(me, await webToken(me));
    const before = await userRow(me.userId);
    const spy = requireEnrolmentFor(me.userId);
    try {
      const challenged = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: me.email, password: me.password });
      expect(challenged.status).toBe(409);
      const challengeToken = challenged.body.challengeToken as string;
      const started = await http().post('/rest/v1/auth/mfa/challenge/enrolment').set('Origin', ORIGIN).send({ challengeToken });
      expect(started.status).toBe(200);
      const secret = secretFromOtpauth(started.body.otpauthUri);

      const wrong = await http()
        .post('/rest/v1/auth/mfa/challenge/enrolment/confirm')
        .set('Origin', ORIGIN)
        .send({ challengeToken, code: codeAt(secret, 0) === '000000' ? '111111' : '000000' });
      expect(wrong.status).toBe(401);
      expect(await openRequests(me.userId)).toHaveLength(1);

      const enrolled = await http().post('/rest/v1/auth/mfa/challenge/enrolment/confirm').set('Origin', ORIGIN).send({ challengeToken, code: codeAt(secret, -1) });
      expect(enrolled.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.MFA_ENABLED);
    expect((await latestAudit(me.userId, AuditAction.MFA_ENABLED))!.metadata).toMatchObject({ during: 'sign_in' });
  });

  it('owner H148 (a): turning two-factor off cancels the open change', async () => {
    const { managers } = await seededOrg('own29');
    const me = managers[0]!;
    const { token, secret } = await enrolledSession(me);
    await earlyInStep(10);
    expect((await changeEmail(token, { newEmail: freshEmail('own29-new'), code: codeAt(secret, 0) })).status).toBe(202);
    const link = await knownToken(me.userId);
    const before = await userRow(me.userId);
    expect((await http().post('/rest/v1/auth/mfa/disable').set(bearer(token)).send({ currentPassword: me.password, code: codeAt(secret, 1) })).status).toBe(200);
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.MFA_DISABLED);
  });

  // #557 delta review L2: the same H123 refusal with the REAL "Require two-factor" switch (#512), turned on and off by the
  // organisation's CEO through its own route. No spy, so the policy, the store and the confirm path are all real.
  it('ABUSE (owner H123, real switch): the CEO turns "Require two-factor" on → request and confirm 403 STEP_UP_MFA_ENROLMENT_REQUIRED, nothing changes; switched off again, the open link works', async () => {
    const { organisation, managers } = await seededOrg('own30');
    const me = managers[0]!;
    const ceo = await factory.createCeo(organisation);
    const ceoToken = await webToken(ceo);
    const setSwitch = async (on: boolean) => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set(bearer(ceoToken)).send({ twoFactorRequired: on });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ twoFactorRequired: on });
    };
    // Signed in and the change opened BEFORE the switch goes on (turning it on revokes no session).
    const token = await webToken(me);
    const target = freshEmail('own30-new');
    expect((await changeEmail(token, { newEmail: target })).status).toBe(202);
    const link = await knownToken(me.userId);
    const before = await userRow(me.userId);
    const [opened] = await openRequests(me.userId);

    await setSwitch(true);
    try {
      expect((await profile(token)).body).toMatchObject({ canChangeEmail: false, emailChangeBlockedReason: 'TWO_FACTOR_ENROLMENT_REQUIRED' });

      const other = freshEmail('own30-other');
      const requested = await changeEmail(token, { newEmail: other });
      expect(requested.status).toBe(403);
      expect(requested.body).toMatchObject({ code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', reason: 'ORGANISATION_REQUIRES_TWO_FACTOR' });
      expect(await outboxTo(other, VERIFY_SUBJECT)).toBe(0);

      const confirmed = await confirm(link);
      expect(confirmed.status).toBe(403);
      expect(confirmed.body).toMatchObject({ code: 'STEP_UP_MFA_ENROLMENT_REQUIRED', reason: 'ORGANISATION_REQUIRES_TWO_FACTOR', message: CONFIRM_ENROLMENT_REQUIRED_MESSAGE });
      expect(JSON.stringify(confirmed.body)).not.toContain(target);

      // Nothing written: same email and security version, the same single open request, no confirmation audit.
      expect(await userRow(me.userId)).toEqual(before);
      const still = await openRequests(me.userId);
      expect(still).toHaveLength(1);
      expect(still[0]!.id).toBe(opened!.id);
      expect(await audits(me.userId, 'user.email_change_confirmed')).toHaveLength(0);
      // No oracle: a link that is not open is still the ordinary 400.
      expect((await confirm(randomBytes(32).toString('hex'))).status).toBe(400);
    } finally {
      await setSwitch(false);
    }

    expect((await confirm(link)).status).toBe(200);
    expect((await userRow(me.userId)).email).toBe(target);
  });

  // #557 delta review I2: turning two-factor off is refused (403) while the REAL switch is on; the refusal cancels nothing.
  // (This is the refusal from the read BEFORE the transaction, so the cancel never runs. The in-transaction refusal rolling
  // the cancel back is proven in mfa-management-disable.spec.ts: #557 delta review I4.)
  it('ABUSE (owner H148 (a) + R.1, real switch): two-factor off refused while "Require two-factor" is on → 403, the open change is NOT cancelled; it still confirms', async () => {
    const { organisation, managers } = await seededOrg('own31');
    const me = managers[0]!;
    const ceo = await factory.createCeo(organisation);
    const ceoToken = await webToken(ceo);
    const setSwitch = async (on: boolean) => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set(bearer(ceoToken)).send({ twoFactorRequired: on });
      expect(res.status).toBe(200);
    };
    const { token, secret } = await enrolledSession(me);
    await earlyInStep(10);
    const target = freshEmail('own31-new');
    expect((await changeEmail(token, { newEmail: target, code: codeAt(secret, 0) })).status).toBe(202);
    const link = await knownToken(me.userId);
    const [opened] = await openRequests(me.userId);

    await setSwitch(true);
    try {
      const refused = await http().post('/rest/v1/auth/mfa/disable').set(bearer(token)).send({ currentPassword: me.password, code: codeAt(secret, 1) });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ code: 'MFA_REQUIRED_BY_ORGANISATION' });
      const still = await openRequests(me.userId);
      expect(still).toHaveLength(1);
      expect(still[0]!.id).toBe(opened!.id);
      expect(await audits(me.userId, AuditAction.MFA_DISABLED)).toHaveLength(0);
      // The session lives (a refusal signs nobody out).
      expect((await profile(token)).status).toBe(200);
    } finally {
      await setSwitch(false);
    }
    expect((await confirm(link)).status).toBe(200);
    expect((await userRow(me.userId)).email).toBe(target);
  });

  // ------------------------------------- owner H169 (29 Dec 13:30): two more reactions that turn two-factor off

  it('owner H169: signing in with a recovery code the CEO issued (two-factor off) cancels the open change', async () => {
    const { organisation, managers } = await seededOrg('own32');
    const me = managers[0]!;
    const ceo = await factory.createCeo(organisation);
    const { token: ceoToken, secret: ceoSecret } = await enrolledSession(ceo);
    const { token, secret } = await enrolledSession(me);
    await earlyInStep(10);
    expect((await changeEmail(token, { newEmail: freshEmail('own32-new'), code: codeAt(secret, 0) })).status).toBe(202);
    const link = await knownToken(me.userId);
    const before = await userRow(me.userId);

    const issued = await http().post(`/rest/v1/members/${me.userId}/two-factor/recovery-code`).set(bearer(ceoToken)).send({ code: codeAt(ceoSecret, 0) });
    expect(issued.status).toBe(200);
    const challenged = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: me.email, password: me.password });
    expect(challenged.status).toBe(409);
    expect(challenged.body.requirement).toBe('verify');
    // A code that is not the issued one is refused and cancels nothing.
    const wrong = await http().post('/rest/v1/auth/mfa/challenge/verify').set('Origin', ORIGIN).send({ challengeToken: challenged.body.challengeToken, code: 'ZZZZZ-YYYYY-XXXXX-WWWWW' });
    expect(wrong.status).toBe(401);
    expect(await openRequests(me.userId)).toHaveLength(1);
    const again = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email: me.email, password: me.password });
    expect(again.status).toBe(409);
    const redeemed = await http().post('/rest/v1/auth/mfa/challenge/verify').set('Origin', ORIGIN).send({ challengeToken: again.body.challengeToken, code: issued.body.recoveryCode });
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.twoFactorTurnedOff).toBe(true);

    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.MFA_DISABLED);
    expect((await latestAudit(me.userId, AuditAction.MFA_DISABLED))!.metadata).toMatchObject({ via: 'issued_recovery_code' });
  });

  it('owner H169: a platform administrator from ANOTHER organisation resets the member\'s two-factor → the member\'s open change (in the member\'s organisation) is really cancelled', async () => {
    const { organisationId, managers } = await seededOrg('own33');
    const me = managers[0]!;
    const { managers: admins } = await seededOrg('own33-admin', 1, { firstIsPlatformAdmin: true });
    const platformAdmin = admins[0]!;
    const adminToken = await webToken(platformAdmin);
    const { token, secret } = await enrolledSession(me);
    await earlyInStep(10);
    expect((await changeEmail(token, { newEmail: freshEmail('own33-new'), code: codeAt(secret, 0) })).status).toBe(202);
    const link = await knownToken(me.userId);
    const before = await userRow(me.userId);
    const [opened] = (await owner.query(`SELECT id, organisation_id FROM core.email_change_request WHERE user_id = $1 AND confirmed_at IS NULL AND cancelled_at IS NULL`, [me.userId])) as Array<{
      id: string;
      organisation_id: string;
    }>;
    expect(opened!.organisation_id).toBe(organisationId);

    const reset = await http().post(`/rest/v1/admin/users/${me.userId}/mfa/reset`).set(bearer(adminToken)).send({ reason: 'lost phone', currentPassword: platformAdmin.password });
    expect(reset.status).toBe(200);
    expect(reset.body).toMatchObject({ reset: true });

    // The row itself is cancelled (not silently skipped by RLS under the administrator's own organisation).
    const [row] = (await owner.query(`SELECT cancelled_at, cancel_reason FROM core.email_change_request WHERE id = $1`, [opened!.id])) as Array<{ cancelled_at: Date | null; cancel_reason: string | null }>;
    expect(row!.cancelled_at).not.toBeNull();
    expect(row!.cancel_reason).toBe('security_reset');
    await expectCancelledBySecurityReset(me, link, before.email, AuditAction.MFA_RESET_BY_ADMIN);
    // Both audit rows (the member's organisation and the administrator's) carry the count.
    const rows = (await owner.query(`SELECT organisation_id, metadata FROM core.audit_log WHERE action = $2 AND target_user_id = $1 ORDER BY created_at`, [me.userId, AuditAction.MFA_RESET_BY_ADMIN])) as Array<{
      organisation_id: string;
      metadata: Record<string, unknown>;
    }>;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.metadata).toMatchObject({ emailChangeCancelled: 1 });
    expect(rows.map((r) => r.organisation_id)).toContain(organisationId);
  });
});
