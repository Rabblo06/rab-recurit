import 'reflect-metadata';
import { ManagerType } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { isOrganisationCeoTx } from '../../engine/core-modules/auth/two-factor/organisation-ceo';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { codeAt, secretFromOtpauth } from './helpers/mfa-test-kit';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Admin sign-in like Twenty, PR 4: the organisation's "Require two-factor" switch and issued recovery codes, on a real
 * PostgreSQL with RLS and the restricted runtime role (no mocks), over the owner-approved migrations (H68):
 * OrganisationRequireTwoFactor1786724620000 (TW-2) and MfaIssuedRecoveryCode1786724630000 (TW-5 revision 4).
 *  - the CEO definition (`isOrganisationCeoTx`, runtime SQL TW-7);
 *  - `PATCH /workspace/security/two-factor`: CEO only (a Manager gets 403, a body organisationId is 400), audited, and the
 *    next sign-in of a member without a factor is the forced set-up; sessions already signed in keep working;
 *  - H67 (1a): the switch covers a staff member on the staff app too (a build without `mfa-enrol` gets
 *    CLIENT_UPDATE_REQUIRED, a current build the set-up challenge);
 *  - the platform-admin route: an unknown organisation is 404;
 *  - issued codes: CEO-only, own organisation (404 outside), one live code, single use, the redeem turns the factor off
 *    and signs the member out elsewhere;
 *  - the table itself (TW-5): no context = zero rows, another organisation's rows invisible, WITH CHECK, the issuer must
 *    be the bound user, the composite key, the CHECKs, one live code, and no DELETE / TRUNCATE / out-of-list UPDATE.
 */
const describeIfDb = integrationTestDatabaseReady() && Boolean(process.env.REDIS_URL) ? describe : describe.skip;

describeIfDb('PR 4: two-factor switch and issued recovery codes (integration)', () => {
  jest.setTimeout(300_000);
  let app: INestApplication;
  let admin: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;
  let orgA: { id: string };
  let orgB: { id: string };
  let ceoA: TestIdentity;
  let managerA: TestIdentity;
  let ceoB: TestIdentity;
  let memberB: TestIdentity;
  let ceoToken: string;
  let managerToken: string;
  let runtime: DataSource;
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  /** Enrols `who` through the real settings flow; returns its secret. */
  async function enrol(who: TestIdentity): Promise<Buffer> {
    return (await enrolKeepingSession(who)).secret;
  }

  /** The same, also returning the access token of the session that enrolled (enrolment keeps that session signed in). */
  async function enrolKeepingSession(who: TestIdentity): Promise<{ secret: Buffer; token: string }> {
    const token = await factory.login(who);
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set(bearer(token)).send({ currentPassword: who.password });
    expect(started.status).toBe(200);
    const secret = secretFromOtpauth(started.body.otpauthUri);
    const confirmed = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set(bearer(token)).send({ code: codeAt(secret, -1) });
    expect(confirmed.status).toBe(200);
    return { secret, token };
  }

  const passwordLogin = (who: TestIdentity, headers: Record<string, string> = {}) =>
    http().post('/rest/v1/auth/login').set(headers).send({ email: who.email, password: who.password });

  /** Runs `fn` as the runtime role in ONE transaction with the given GUCs bound (empty = none), always rolled back. */
  async function asRuntime<T>(bind: { organisationId?: string; userId?: string }, fn: (q: (sql: string, params?: unknown[]) => Promise<any>) => Promise<T>): Promise<T> {
    const runner = runtime.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true)`, [bind.organisationId ?? '', bind.userId ?? '']);
      return await fn((sql, params) => runner.query(sql, params));
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  }
  const sqlState = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string; driverError?: { code?: string } }) => e.driverError?.code ?? e.code ?? 'error');
  const HASH = (n: number) => n.toString(16).padStart(64, '0');

  const isCeo = (who: { userId: string }, organisationId: string) =>
    tenantContext.runInTenantContext({ organisationId, workspaceId: null, userId: who.userId, role: '' }, (m) => isOrganisationCeoTx(m, who.userId, organisationId));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    admin = createAdminDataSource();
    await admin.initialize();
    tenantContext = moduleRef.get(TenantContextService);
    runtime = moduleRef.get(DataSource);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    orgA = await factory.createOrganisation('pr4a');
    orgB = await factory.createOrganisation('pr4b');
    ceoA = await factory.createInternalManager(orgA, { type: ManagerType.CEO, label: 'pr4-ceo-a' });
    managerA = await factory.createInternalManager(orgA, { label: 'pr4-mgr-a' });
    ceoB = await factory.createInternalManager(orgB, { type: ManagerType.CEO, label: 'pr4-ceo-b' });
    memberB = await factory.createInternalManager(orgB, { label: 'pr4-member-b' });
    ceoToken = await factory.login(ceoA);
    managerToken = await factory.login(managerA);
  });

  afterAll(async () => {
    await app.close();
    await admin.destroy();
  });

  describe('the CEO definition (TW-7)', () => {
    it('a live CEO of the bound organisation is the CEO; a Manager is not', async () => {
      expect(await isCeo(ceoA, orgA.id)).toBe(true);
      expect(await isCeo(managerA, orgA.id)).toBe(false);
    });

    it('ABUSE: a CEO of another organisation is not this organisation’s CEO (its rows are invisible under RLS)', async () => {
      expect(await isCeo(ceoB, orgA.id)).toBe(false);
    });

    it('ABUSE: with no tenant context bound the check answers false (zero rows)', async () => {
      const runtime = app.get(DataSource);
      expect(await isOrganisationCeoTx(runtime.manager, ceoA.userId, orgA.id)).toBe(false);
    });

    it('ABUSE: a role-key mismatch (CEO profile, but the role key is not ceo) is refused', async () => {
      const mismatch = await factory.createInternalManager(orgA, { label: 'pr4-mismatch' });
      await admin.query(`UPDATE core.manager_profile SET type = 'ceo' WHERE user_id = $1`, [mismatch.userId]);
      expect(await isCeo(mismatch, orgA.id)).toBe(false);
    });

    it('ABUSE: an archived CEO profile is refused', async () => {
      const archived = await factory.createInternalManager(orgA, { type: ManagerType.CEO, label: 'pr4-archived' });
      expect(await isCeo(archived, orgA.id)).toBe(true);
      await admin.query(`UPDATE core.manager_profile SET archived_at = now(), archived_by = user_id WHERE user_id = $1`, [archived.userId]);
      expect(await isCeo(archived, orgA.id)).toBe(false);
    });
  });

  describe('PATCH /workspace/security/two-factor (CEO only)', () => {
    it('ABUSE: a Manager holding settings.view and role.manage gets 403 FORBIDDEN', async () => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set('Authorization', `Bearer ${managerToken}`).send({ twoFactorRequired: true });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(res.body.message).toMatch(/Only the CEO/);
    });

    it('ABUSE: an organisationId in the body is a 400, never a target', async () => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set('Authorization', `Bearer ${ceoToken}`).send({ twoFactorRequired: true, organisationId: orgB.id });
      expect(res.status).toBe(400);
    });

    it('GET /workspace/security: canChangeTwoFactorRequirement for the CEO only', async () => {
      const asCeo = await http().get('/rest/v1/workspace/security').set(bearer(ceoToken));
      const asManager = await http().get('/rest/v1/workspace/security').set(bearer(managerToken));
      expect(asCeo.status).toBe(200);
      expect(asCeo.body).toMatchObject({ twoFactorRequired: false, canChangeTwoFactorRequirement: true });
      expect(asManager.body).toMatchObject({ twoFactorRequired: false, canChangeTwoFactorRequirement: false });
      expect(asCeo.body.password).toEqual(expect.objectContaining({ organisationEnabled: expect.any(Boolean) }));
    });

    it('the CEO turns it on: stored, audited with old and new values; signed-in sessions keep working; the next sign-in of a member without a factor is the set-up', async () => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set(bearer(ceoToken)).send({ twoFactorRequired: true });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ twoFactorRequired: true });
      const [row] = await admin.query(`SELECT require_two_factor FROM core.organisation WHERE id = $1`, [orgA.id]);
      expect(row.require_two_factor).toBe(true);
      const audits = await admin.query(`SELECT metadata FROM core.audit_log WHERE organisation_id = $1 AND action = 'organisation.two_factor_requirement_changed'`, [orgA.id]);
      expect(audits).toHaveLength(1);
      // Turning it on revokes no session (Twenty: PROVISION_REQUIRED at sign-in only).
      expect((await http().get('/rest/v1/workspace/security').set(bearer(managerToken))).body).toMatchObject({ twoFactorRequired: true });
      const next = await passwordLogin(managerA);
      expect(next.status).toBe(409);
      expect(next.body).toMatchObject({ code: 'SECOND_FACTOR_REQUIRED', requirement: 'enroll' });
      expect(next.body.accessToken).toBeUndefined();
    });

    it('H67 (1a): the switch covers a staff member on the staff app — an old build is told to update, a current one gets the set-up', async () => {
      const staff = await factory.createStaff(orgA, { owner: ceoA });
      const mobile = { 'x-client-platform': 'mobile', 'x-client-capabilities': 'mfa-verify' };
      const old = await http().post('/rest/v1/auth/login').set(mobile).send({ email: staff.email, password: staff.password });
      expect(old.status).toBe(409);
      expect(old.body.code).toBe('CLIENT_UPDATE_REQUIRED');
      const current = await http().post('/rest/v1/auth/login').set({ ...mobile, 'x-client-capabilities': 'mfa-verify,mfa-enrol' }).send({ email: staff.email, password: staff.password });
      expect(current.status).toBe(409);
      expect(current.body).toMatchObject({ code: 'SECOND_FACTOR_REQUIRED', requirement: 'enroll' });
    });

    it('the CEO turns it off again: the member signs in with no challenge', async () => {
      const res = await http().patch('/rest/v1/workspace/security/two-factor').set(bearer(ceoToken)).send({ twoFactorRequired: false });
      expect(res.status).toBe(200);
      expect((await passwordLogin(managerA)).status).toBe(200);
    });

    it('ABUSE: the platform-admin route answers 404 for an unknown organisation, and a CEO is refused there', async () => {
      const adminUser = await factory.createInternalManager(orgB, { platformAdmin: true, label: 'pr4-pa' });
      const adminToken = await factory.login(adminUser);
      const unknown = await http().patch('/rest/v1/admin/organisations/00000000-0000-4000-8000-000000000000/settings/security').set(bearer(adminToken)).send({ twoFactorRequired: true });
      expect(unknown.status).toBe(404);
      const asCeo = await http().patch(`/rest/v1/admin/organisations/${orgA.id}/settings/security`).set(bearer(ceoToken)).send({ twoFactorRequired: true });
      expect([403, 404]).toContain(asCeo.status);
      const [row] = await admin.query(`SELECT require_two_factor FROM core.organisation WHERE id = $1`, [orgA.id]);
      expect(row.require_two_factor).toBe(false);
    });

    it('ABUSE: with no tenant context bound the runtime role sees no organisation row, so the switch cannot be read as "off"', async () => {
      expect(await asRuntime({}, (q) => q('SELECT require_two_factor FROM core.organisation WHERE id = $1', [orgA.id]))).toEqual([]);
    });
  });

  describe('POST /members/:userId/two-factor/recovery-code (CEO only, own organisation)', () => {
    const issue = (token: string, userId: string, body: Record<string, unknown> = {}) =>
      http().post(`/rest/v1/members/${userId}/two-factor/recovery-code`).set('Authorization', `Bearer ${token}`).send(body);

    it('ABUSE: a Manager with role.manage (not the CEO) gets 403', async () => {
      const res = await issue(managerToken, ceoA.userId);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/Only the CEO/) });
    });

    it('ABUSE: a CEO targeting another organisation’s member gets 404, not 403', async () => {
      const res = await issue(ceoToken, memberB.userId);
      expect(res.status).toBe(404);
    });

    it('a member of the CEO’s own organisation without a factor: 409 MFA_NOT_ENABLED', async () => {
      const res = await issue(ceoToken, managerA.userId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('MFA_NOT_ENABLED');
    });

    it('self → 400 MFA_RECOVERY_SELF; any body field → 400', async () => {
      expect((await issue(ceoToken, ceoA.userId)).body.code).toBe('MFA_RECOVERY_SELF');
      expect((await issue(ceoToken, managerA.userId, { organisationId: orgA.id })).status).toBe(400);
    });

    it('issue → one live code (a new issue revokes the earlier one) → the member redeems it ONCE: factor off, other sessions ended, notice and audit', async () => {
      const member = await factory.createInternalManager(orgA, { label: 'pr4-holder' });
      // L-D (a): the session that enrolled stays signed in; it is the "other session" the redeem must end.
      const { token: otherSession } = await enrolKeepingSession(member);
      expect((await http().get('/rest/v1/auth/mfa').set(bearer(otherSession))).status).toBe(200);
      const first = await issue(ceoToken, member.userId);
      expect(first.status).toBe(200);
      expect(first.body.recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
      const second = await issue(ceoToken, member.userId);
      expect(second.status).toBe(200);
      const live = await admin.query(`SELECT count(*)::int AS n FROM core.mfa_issued_recovery_code WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`, [member.userId]);
      expect(live[0].n).toBe(1);

      const challenge = async () => {
        const res = await passwordLogin(member);
        expect(res.status).toBe(409);
        expect(res.body.requirement).toBe('verify');
        return res.body.challengeToken as string;
      };
      // The superseded code is dead.
      const stale = await http().post('/rest/v1/auth/mfa/challenge/verify').send({ challengeToken: await challenge(), code: first.body.recoveryCode });
      expect(stale.status).toBe(401);
      expect(stale.body.code).toBe('MFA_CODE_INVALID');
      const ok = await http().post('/rest/v1/auth/mfa/challenge/verify').send({ challengeToken: await challenge(), code: second.body.recoveryCode });
      expect(ok.status).toBe(200);
      expect(ok.body.twoFactorTurnedOff).toBe(true);
      const [user] = await admin.query(`SELECT totp_enabled FROM core."user" WHERE id = $1`, [member.userId]);
      expect(user.totp_enabled).toBe(false);
      const [used] = await admin.query(`SELECT used_at FROM core.mfa_issued_recovery_code WHERE user_id = $1 AND revoked_at IS NULL`, [member.userId]);
      expect(used.used_at).not.toBeNull();
      expect((await http().get('/rest/v1/auth/mfa').set(bearer(otherSession))).status).toBe(401);
      const redeemed = await admin.query(`SELECT 1 FROM core.audit_log WHERE target_user_id = $1 AND action = 'mfa.issued_recovery_code_redeemed'`, [member.userId]);
      expect(redeemed).toHaveLength(1);
      // Single use: with the factor off there is no challenge left to replay it into, and the row stays used.
      expect((await passwordLogin(member)).status).toBe(200);
    });

    it('ABUSE: a code from a CEO who is no longer the CEO is dead at redeem (401), and the factor stays on', async () => {
      // The redeem re-checks the issuer as the issuer (the member's RLS view cannot see another user's CEO profile).
      const issuer = await factory.createInternalManager(orgA, { type: ManagerType.CEO, label: 'pr4-exceo' });
      const issuerToken = await factory.login(issuer);
      const member = await factory.createInternalManager(orgA, { label: 'pr4-exceo-member' });
      await enrol(member);
      const issued = await issue(issuerToken, member.userId);
      expect(issued.status).toBe(200);
      await admin.query(`UPDATE core.manager_profile SET archived_at = now(), archived_by = user_id WHERE user_id = $1`, [issuer.userId]);
      const login = await passwordLogin(member);
      expect(login.status).toBe(409);
      const res = await http().post('/rest/v1/auth/mfa/challenge/verify').send({ challengeToken: login.body.challengeToken, code: issued.body.recoveryCode });
      expect(res.status).toBe(401);
      const [user] = await admin.query(`SELECT totp_enabled FROM core."user" WHERE id = $1`, [member.userId]);
      expect(user.totp_enabled).toBe(true);
      const [row] = await admin.query(`SELECT used_at FROM core.mfa_issued_recovery_code WHERE user_id = $1 AND revoked_at IS NULL`, [member.userId]);
      expect(row.used_at).toBeNull();
      const [failed] = await admin.query(`SELECT metadata FROM core.audit_log WHERE target_user_id = $1 AND action = 'user.mfa_challenge_failed' ORDER BY created_at DESC LIMIT 1`, [member.userId]);
      expect(failed?.metadata).toMatchObject({ reason: 'issuer_no_longer_allowed' });
    });

    it('ABUSE (H76): a platform administrator is never a target: 409 on the CEO route and on the admin route, no code row, refusal audited', async () => {
      const pa = await factory.createInternalManager(orgA, { platformAdmin: true, label: 'pr4-h76-target' });
      await enrol(pa);
      const issuerAdmin = await factory.createInternalManager(orgB, { platformAdmin: true, label: 'pr4-h76-issuer' });
      const viaCeo = await issue(ceoToken, pa.userId);
      expect(viaCeo.status).toBe(409);
      expect(viaCeo.body.code).toBe('MFA_RECOVERY_NOT_AVAILABLE');
      const viaAdmin = await http().post(`/rest/v1/admin/users/${pa.userId}/two-factor/recovery-code`).set(bearer(await factory.login(issuerAdmin))).send({});
      expect(viaAdmin.status).toBe(409);
      expect(viaAdmin.body.code).toBe('MFA_RECOVERY_REQUIRES_SECOND_ADMIN');
      expect(await admin.query(`SELECT 1 FROM core.mfa_issued_recovery_code WHERE user_id = $1`, [pa.userId])).toEqual([]);
      const refusals = await admin.query(`SELECT metadata FROM core.audit_log WHERE target_user_id = $1 AND action = 'mfa.issued_recovery_code_refused'`, [pa.userId]);
      expect(refusals.map((r: { metadata: { refusal: string; via: string } }) => `${r.metadata.via}:${r.metadata.refusal}`).sort()).toEqual(['ceo:target_is_platform_admin', 'platform_admin:target_is_platform_admin']);
    });

    it('ABUSE (H76 at redeem): a member who became a platform administrator after the issue cannot redeem (401), the factor stays on', async () => {
      const member = await factory.createInternalManager(orgA, { label: 'pr4-h76-late' });
      await enrol(member);
      const issued = await issue(ceoToken, member.userId);
      expect(issued.status).toBe(200);
      await factory.grantPlatformAdmin(member.userId);
      const login = await passwordLogin(member);
      expect(login.status).toBe(409);
      const res = await http().post('/rest/v1/auth/mfa/challenge/verify').send({ challengeToken: login.body.challengeToken, code: issued.body.recoveryCode });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('MFA_CODE_INVALID');
      const [user] = await admin.query(`SELECT totp_enabled FROM core."user" WHERE id = $1`, [member.userId]);
      expect(user.totp_enabled).toBe(true);
      const [failed] = await admin.query(`SELECT metadata FROM core.audit_log WHERE target_user_id = $1 AND action = 'user.mfa_challenge_failed' ORDER BY created_at DESC LIMIT 1`, [member.userId]);
      expect(failed?.metadata).toMatchObject({ reason: 'target_is_platform_admin' });
    });
  });

  describe('POST /admin/users/:userId/two-factor/recovery-code (platform administrator), end to end', () => {
    const adminIssue = (token: string, userId: string) => http().post(`/rest/v1/admin/users/${userId}/two-factor/recovery-code`).set(bearer(token)).send({});

    it('L-D (c): a platform administrator issues a member of another organisation a code; the member redeems it: factor off, signed in', async () => {
      const pa = await factory.createInternalManager(orgB, { platformAdmin: true, label: 'pr4-pa-issuer' });
      const member = await factory.createInternalManager(orgA, { label: 'pr4-pa-member' });
      await enrol(member);
      const issued = await adminIssue(await factory.login(pa), member.userId);
      expect(issued.status).toBe(200);
      const [row] = await admin.query(`SELECT organisation_id, issued_by FROM core.mfa_issued_recovery_code WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`, [member.userId]);
      // The code lives in the MEMBER's organisation, issued by the administrator.
      expect(row).toEqual({ organisation_id: orgA.id, issued_by: pa.userId });
      const login = await passwordLogin(member);
      expect(login.status).toBe(409);
      const ok = await http().post('/rest/v1/auth/mfa/challenge/verify').send({ challengeToken: login.body.challengeToken, code: issued.body.recoveryCode });
      expect(ok.status).toBe(200);
      expect(ok.body.twoFactorTurnedOff).toBe(true);
      const [user] = await admin.query(`SELECT totp_enabled FROM core."user" WHERE id = $1`, [member.userId]);
      expect(user.totp_enabled).toBe(false);
    });

    it('ABUSE (L-D c): a code from an administrator whose claim was revoked after the issue is dead at redeem (401), the factor stays on', async () => {
      const pa = await factory.createInternalManager(orgB, { platformAdmin: true, label: 'pr4-pa-revoked' });
      const member = await factory.createInternalManager(orgA, { label: 'pr4-pa-revoked-member' });
      await enrol(member);
      const issued = await adminIssue(await factory.login(pa), member.userId);
      expect(issued.status).toBe(200);
      await admin.query(`UPDATE core.platform_admin SET revoked_at = now(), security_version = security_version + 1 WHERE user_id = $1`, [pa.userId]);
      const login = await passwordLogin(member);
      expect(login.status).toBe(409);
      const res = await http().post('/rest/v1/auth/mfa/challenge/verify').send({ challengeToken: login.body.challengeToken, code: issued.body.recoveryCode });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('MFA_CODE_INVALID');
      const [user] = await admin.query(`SELECT totp_enabled FROM core."user" WHERE id = $1`, [member.userId]);
      expect(user.totp_enabled).toBe(true);
      const [code] = await admin.query(`SELECT used_at FROM core.mfa_issued_recovery_code WHERE user_id = $1 AND revoked_at IS NULL`, [member.userId]);
      expect(code.used_at).toBeNull();
    });
  });

  describe('deleting the account (TW-5 §5.4 revision 4, §5.3)', () => {
    it('ABUSE: an invite with a live issued code is soft-deleted (the code row RESTRICTs the hard delete), and the row survives, revoked', async () => {
      const created = await http().post('/rest/v1/managers').set(bearer(ceoToken)).send({ email: `pr4-inv-${randomUUID()}@example.test`, firstName: 'Inv', lastName: 'Ite', type: 'internal' });
      expect(created.status).toBe(201);
      const [invitee] = await admin.query(`SELECT id, status FROM core."user" WHERE email = $1`, [created.body.email]);
      expect(invitee.status).toBe('invited');
      // Fixture: a live code for the invite (the issue route refuses a member without a factor; the row is what matters).
      await admin.query(`INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')`, [orgA.id, invitee.id, ceoA.userId, HASH(11)]);
      const del = await http().delete(`/rest/v1/managers/${created.body.id}`).set(bearer(ceoToken)).send({ currentPassword: ceoA.password });
      expect(del.status).toBe(204);
      const [user] = await admin.query(`SELECT deleted_at FROM core."user" WHERE id = $1`, [invitee.id]);
      expect(user?.deleted_at).not.toBeNull(); // soft: a never-activated invite would otherwise be hard-deleted
      const rows = await admin.query(`SELECT used_at, revoked_at FROM core.mfa_issued_recovery_code WHERE user_id = $1`, [invitee.id]);
      expect(rows).toHaveLength(1);
      expect(rows[0].used_at).toBeNull();
      expect(rows[0].revoked_at).not.toBeNull();
    });
  });

  describe('core.mfa_issued_recovery_code itself (TW-5, as the runtime role)', () => {
    it('ABUSE: no tenant context bound → zero rows, and an insert is refused', async () => {
      expect(await asRuntime({}, (q) => q('SELECT id FROM core.mfa_issued_recovery_code'))).toEqual([]);
      const state = await asRuntime({ userId: ceoA.userId }, (q) =>
        sqlState(q(`INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')`, [orgA.id, managerA.userId, ceoA.userId, HASH(1)])),
      );
      expect(state).toBe('42501');
    });

    it('ABUSE: an insert for another organisation fails WITH CHECK; a row naming someone else as issuer fails the restrictive policy', async () => {
      const otherOrg = await asRuntime({ organisationId: orgA.id, userId: ceoA.userId }, (q) =>
        sqlState(q(`INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')`, [orgB.id, memberB.userId, ceoA.userId, HASH(2)])),
      );
      expect(otherOrg).toBe('42501');
      const wrongIssuer = await asRuntime({ organisationId: orgA.id, userId: ceoA.userId }, (q) =>
        sqlState(q(`INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')`, [orgA.id, ceoA.userId, managerA.userId, HASH(3)])),
      );
      expect(wrongIssuer).toBe('42501');
    });

    it('ABUSE: the composite key refuses a member of another organisation (23503); self-issue (23514); over 1 hour (23514); a bad hash (23514)', async () => {
      const bound = { organisationId: orgA.id, userId: ceoA.userId };
      const insert = (userId: string, hash: string, interval = '1 hour') => (q: (sql: string, p?: unknown[]) => Promise<unknown>) =>
        sqlState(q(`INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES (core.current_org(), $1, core.current_uid(), $2, now() + $3::interval)`, [userId, hash, interval]));
      expect(await asRuntime(bound, insert(memberB.userId, HASH(4)))).toBe('23503');
      expect(await asRuntime(bound, insert(ceoA.userId, HASH(5)))).toBe('23514');
      expect(await asRuntime(bound, insert(managerA.userId, HASH(6), '61 minutes'))).toBe('23514');
      expect(await asRuntime(bound, insert(managerA.userId, 'not-a-hash'))).toBe('23514');
    });

    it('ABUSE: a second live code for the same member is refused (23505); a row of organisation A is invisible from B', async () => {
      const outcome = await asRuntime({ organisationId: orgA.id, userId: ceoA.userId }, async (q) => {
        const ins = (hash: string) => q(`INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES (core.current_org(), $1, core.current_uid(), $2, now() + interval '1 hour')`, [managerA.userId, hash]);
        await ins(HASH(7));
        await q('SAVEPOINT s');
        const dup = await sqlState(ins(HASH(8)));
        await q('ROLLBACK TO SAVEPOINT s');
        await q(`SELECT set_config('rab.organisation_id', $1, true)`, [orgB.id]);
        const fromB = await q('SELECT id FROM core.mfa_issued_recovery_code WHERE user_id = $1', [managerA.userId]);
        return { dup, fromB };
      });
      expect(outcome).toEqual({ dup: '23505', fromB: [] });
    });

    it('ABUSE: DELETE (with and without a matching row), TRUNCATE and an UPDATE outside used_at / revoked_at are refused with 42501', async () => {
      const outcome = await asRuntime({ organisationId: orgA.id, userId: ceoA.userId }, async (q) => {
        await q(`INSERT INTO core.mfa_issued_recovery_code (organisation_id, user_id, issued_by, code_hash, expires_at) VALUES (core.current_org(), $1, core.current_uid(), $2, now() + interval '1 hour')`, [managerA.userId, HASH(9)]);
        const step = async (sql: string, withUser = true) => {
          await q('SAVEPOINT s');
          const st = await sqlState(q(sql, withUser ? [managerA.userId] : []));
          await q('ROLLBACK TO SAVEPOINT s');
          return st;
        };
        return {
          deleteRow: await step('DELETE FROM core.mfa_issued_recovery_code WHERE user_id = $1'),
          deleteNone: await step('DELETE FROM core.mfa_issued_recovery_code WHERE false AND user_id = $1'),
          truncate: await step('TRUNCATE core.mfa_issued_recovery_code', false),
          updateHash: await step(`UPDATE core.mfa_issued_recovery_code SET code_hash = '${HASH(10)}' WHERE user_id = $1`),
          updateExpiry: await step(`UPDATE core.mfa_issued_recovery_code SET expires_at = created_at + interval '1 minute' WHERE user_id = $1`),
          revoke: await step('UPDATE core.mfa_issued_recovery_code SET revoked_at = now() WHERE user_id = $1'),
        };
      });
      expect(outcome).toEqual({ deleteRow: '42501', deleteNone: '42501', truncate: '42501', updateHash: '42501', updateExpiry: '42501', revoke: 'ok' });
    });
  });
});
