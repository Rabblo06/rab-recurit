import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { PlatformAdminService } from '../../engine/core-modules/platform-admin/platform-admin.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { codeAt, earlyInStep } from './helpers/mfa-test-kit';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * AS-12 (owner H86 = option (a) and H100, 27 Dec 2026; SQL-REVIEW §121 TW-4 rev 3, like Twenty `user.canImpersonate`,
 * impersonation-authorization.service.ts:57-80 and admin-panel-server-admin.service.ts:74-86):
 *  - Admin Inspect needs `core.platform_admin.can_impersonate = true` AND the admin's own two-factor, at start AND on every
 *    request that carries the inspect header;
 *  - a new admin starts false, and a re-grant after a revoke starts false again;
 *  - `PATCH /rest/v1/admin/platform-admins/:userId/access {canImpersonate, code, reason}` needs the actor's own two-factor
 *    and a fresh current code, never yourself; audited `platform.admin.access_changed`; off ends the open inspect sessions.
 * Real PostgreSQL with RLS (crewflow_app), real Redis, real HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('AS-12: Admin Inspect needs can_impersonate and two-factor, like Twenty (integration)', () => {
  jest.setTimeout(300_000);

  let app: INestApplication;
  let owner: DataSource;
  let appDataSource: DataSource;
  let factory: TestIdentityFactory;
  let platformAdmin: PlatformAdminService;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const sidOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
  const flagOf = async (userId: string) =>
    ((await owner.query(`SELECT can_impersonate FROM core.platform_admin WHERE user_id = $1 AND revoked_at IS NULL`, [userId]))[0]?.can_impersonate ?? null) as boolean | null;
  const setFlag = (userId: string, value: boolean) => owner.query(`UPDATE core.platform_admin SET can_impersonate = $2 WHERE user_id = $1`, [userId, value]);
  const openInspect = async (adminUserId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.admin_inspect_session WHERE admin_user_id = $1 AND ended_at IS NULL`, [adminUserId]))[0].n as number;
  const audits = async (action: string, where: { actor?: string; target?: string }) =>
    (await owner.query(
      `SELECT metadata FROM core.audit_log WHERE action = $1 AND ($2::uuid IS NULL OR actor_user_id = $2) AND ($3::uuid IS NULL OR target_user_id = $3) ORDER BY created_at`,
      [action, where.actor ?? null, where.target ?? null],
    )) as Array<{ metadata: Record<string, unknown> }>;
  const startInspect = (token: string, targetUserId: string) => http().post(`/rest/v1/admin/inspect/${targetUserId}`).set(bearer(token)).send();
  const profileAs = (token: string, sessionId: string) => http().get('/rest/v1/profile').set(bearer(token)).set('X-Inspect-Session-Id', sessionId);
  const setAccess = (token: string, userId: string, body: Record<string, unknown>) => http().patch(`/rest/v1/admin/platform-admins/${userId}/access`).set(bearer(token)).send(body);

  /** An organisation whose first manager is a platform admin, plus `extraAdmins` more admins and one plain manager. */
  async function seeded(label: string, extraAdmins = 1) {
    const result = await factory.createOrganisationWithManagers(2 + extraAdmins, { permissions: 'production', workspace: true, label, firstIsPlatformAdmin: true });
    const managers = result.managers as TestIdentity[];
    const admins = managers.slice(0, 1 + extraAdmins);
    for (const extra of admins.slice(1)) await factory.grantPlatformAdmin(extra.userId);
    return { admins, plain: managers[managers.length - 1]! };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    appDataSource = moduleRef.get(DataSource);
    platformAdmin = moduleRef.get(PlatformAdminService);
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

  // -------------------------------------------------------------------------------------------------- starting Inspect

  it('ABUSE: a new admin (granted after deploy) starts without the right and cannot start Admin Inspect: 403, nothing written', async () => {
    const { admins, plain } = await seeded('as12a', 0);
    const admin = admins[0]!;
    expect(await flagOf(admin.userId)).toBe(false);
    const token = await factory.login(admin);

    const res = await startInspect(token, plain.userId);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSPECT_NOT_ALLOWED');
    expect(res.body.sessionId).toBeUndefined();
    expect(await openInspect(admin.userId)).toBe(0);
    expect(await audits('admin.inspect_started', { actor: admin.userId })).toHaveLength(0);
    // #573 review L-3: the refusal leaves exactly one trace (ids and the reason only), and no inspect session row.
    const refused = await audits('admin.inspect_refused', { actor: admin.userId });
    expect(refused.map((r) => r.metadata)).toEqual([{ reason: 'no_right', targetUserId: plain.userId }]);
    expect((await owner.query(`SELECT count(*)::int AS n FROM core.admin_inspect_session WHERE admin_user_id = $1`, [admin.userId]))[0].n).toBe(0);
  });

  it('ABUSE: the right without two-factor is refused (403); two-factor without the right is refused too; both together work', async () => {
    const { admins, plain } = await seeded('as12b', 0);
    const admin = admins[0]!;

    await setFlag(admin.userId, true);
    const noFactor = await startInspect(await factory.login(admin), plain.userId);
    expect(noFactor.status).toBe(403);
    expect(noFactor.body.code).toBe('INSPECT_NOT_ALLOWED');
    expect(await openInspect(admin.userId)).toBe(0);
    expect((await audits('admin.inspect_refused', { actor: admin.userId })).map((r) => r.metadata.reason)).toEqual(['no_two_factor']);

    const { token } = await factory.loginInspectReady(admin); // flag true + two-factor on
    await setFlag(admin.userId, false);
    const noRight = await startInspect(token, plain.userId);
    expect(noRight.status).toBe(403);
    expect(noRight.body.code).toBe('INSPECT_NOT_ALLOWED');
    expect(await openInspect(admin.userId)).toBe(0);

    await setFlag(admin.userId, true);
    const ok = await startInspect(token, plain.userId);
    expect(ok.status).toBe(201);
    expect((await profileAs(token, ok.body.sessionId as string)).body.id).toBe(plain.userId);
  });

  it('ABUSE: the guard re-checks on every request: the right switched off makes an OPEN inspect session read as the admin again', async () => {
    const { admins, plain } = await seeded('as12c', 0);
    const admin = admins[0]!;
    const { token } = await factory.loginInspectReady(admin);
    const started = await startInspect(token, plain.userId);
    expect(started.status).toBe(201);
    const sessionId = started.body.sessionId as string;
    expect((await profileAs(token, sessionId)).body.id).toBe(plain.userId);

    await setFlag(admin.userId, false);
    const after = await profileAs(token, sessionId);
    expect(after.status).toBe(200);
    expect(after.body.id).toBe(admin.userId);
  });

  // ----------------------------------------------------------------------------------- changing the right (PATCH access)

  it('an admin with two-factor gives another admin the right with a fresh code: audited before → after; turning it off ends their open inspect session', async () => {
    await earlyInStep(10);
    const { admins, plain } = await seeded('as12d', 1);
    const [actor, other] = admins as [TestIdentity, TestIdentity];
    const { token: actorToken, secret } = await factory.loginInspectReady(actor);
    const { token: otherToken } = await factory.loginInspectReady(other);
    await setFlag(other.userId, false);

    const on = await setAccess(actorToken, other.userId, { canImpersonate: true, code: codeAt(secret, 0), reason: 'on-call this week' });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ changed: true, canImpersonate: true, endedInspectSessions: 0 });
    expect(await flagOf(other.userId)).toBe(true);
    const [onAudit] = await audits('platform.admin.access_changed', { actor: actor.userId, target: other.userId });
    expect(onAudit!.metadata).toMatchObject({ reason: 'on-call this week', canImpersonate: { before: false, after: true }, endedInspectSessions: 0 });

    const started = await startInspect(otherToken, plain.userId);
    expect(started.status).toBe(201);
    expect(await openInspect(other.userId)).toBe(1);

    // Off. The current step's code is spent, so the next step's (inside the ±1 window, newer than the last accepted
    // step): the open session ends in the same transaction, and the header stops resolving.
    const off = await setAccess(actorToken, other.userId, { canImpersonate: false, code: codeAt(secret, 1), reason: 'rota over' });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ changed: true, canImpersonate: false, endedInspectSessions: 1 });
    expect(await openInspect(other.userId)).toBe(0);
    expect((await profileAs(otherToken, started.body.sessionId as string)).body.id).toBe(other.userId);
    const all = await audits('platform.admin.access_changed', { actor: actor.userId, target: other.userId });
    expect(all).toHaveLength(2);
    expect(all[1]!.metadata).toMatchObject({ canImpersonate: { before: true, after: false }, endedInspectSessions: 1 });
  });

  it('ABUSE: no code → 403 STEP_UP_MFA_REQUIRED, a wrong or replayed code → 403 STEP_UP_MFA_INVALID; each audited, nothing changes', async () => {
    await earlyInStep(10);
    const { admins } = await seeded('as12e', 1);
    const [actor, other] = admins as [TestIdentity, TestIdentity];
    const { token, secret } = await factory.loginInspectReady(actor);
    const before = await flagOf(other.userId);

    const missing = await setAccess(token, other.userId, { canImpersonate: true, reason: 'no code given' });
    expect({ status: missing.status, code: missing.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_REQUIRED' });
    const wrongCode = codeAt(secret, 0) === '000000' ? '111111' : '000000';
    const wrong = await setAccess(token, other.userId, { canImpersonate: true, code: wrongCode, reason: 'wrong code given' });
    expect({ status: wrong.status, code: wrong.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_INVALID' });
    expect(await flagOf(other.userId)).toBe(before);
    expect(await audits('platform.admin.access_changed', { actor: actor.userId })).toHaveLength(0);
    expect((await audits('auth.step_up_failed', { target: actor.userId })).length).toBeGreaterThanOrEqual(2);

    const code = codeAt(secret, 0);
    expect((await setAccess(token, other.userId, { canImpersonate: true, code, reason: 'the real change' })).status).toBe(200);
    await setFlag(other.userId, false);
    const replay = await setAccess(token, other.userId, { canImpersonate: true, code, reason: 'replayed code' });
    expect({ status: replay.status, code: replay.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_INVALID' });
    expect(await flagOf(other.userId)).toBe(false);
  });

  it('ABUSE: an actor without two-factor is refused (403 STEP_UP_MFA_ENROLMENT_REQUIRED, audited) even with a session step-up; nothing changes', async () => {
    const { admins } = await seeded('as12f', 1);
    const [actor, other] = admins as [TestIdentity, TestIdentity];
    const token = await factory.login(actor); // fresh sign-in = a session step-up grant; it never stands in for a code
    const res = await setAccess(token, other.userId, { canImpersonate: true, code: '123456', reason: 'actor has no factor' });
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_ENROLMENT_REQUIRED' });
    expect(await flagOf(other.userId)).toBe(false);
    const failures = await audits('auth.step_up_failed', { target: actor.userId });
    expect(failures.map((f) => f.metadata.reason)).toContain('mfa_enrolment_required');
  });

  it('ABUSE: never yourself (409); a target that is not an active admin is 404; a plain manager gets 403 at the guard; the body is validated', async () => {
    await earlyInStep(10);
    const { admins, plain } = await seeded('as12g', 0);
    const actor = admins[0]!;
    const { token, secret } = await factory.loginInspectReady(actor);
    await setFlag(actor.userId, false);

    const self = await setAccess(token, actor.userId, { canImpersonate: true, code: codeAt(secret, 0), reason: 'give myself inspect' });
    expect({ status: self.status, code: self.body.code }).toEqual({ status: 409, code: 'PLATFORM_ADMIN_SELF_ACCESS_CHANGE' });
    expect(await flagOf(actor.userId)).toBe(false);

    // #573 review M-1: the actor's own id in UPPER case is still "yourself" (uuid compares case-insensitively).
    const upper = actor.userId.toUpperCase();
    expect(upper).not.toBe(actor.userId);
    const selfUpper = await setAccess(token, upper, { canImpersonate: true, code: codeAt(secret, 0), reason: 'give myself inspect' });
    expect({ status: selfUpper.status, code: selfUpper.body.code }).toEqual({ status: 409, code: 'PLATFORM_ADMIN_SELF_ACCESS_CHANGE' });
    expect(await flagOf(actor.userId)).toBe(false);
    expect(await audits('platform.admin.access_changed', { actor: actor.userId })).toHaveLength(0);
    const actorCtx = { organisationId: actor.organisationId, workspaceId: actor.workspaceId, userId: actor.userId, sessionId: sidOf(token) };
    const selfRevoke = (await platformAdmin.revoke(actorCtx, upper, { reason: 'remove myself' }).catch((e: unknown) => e)) as { getResponse?: () => unknown };
    expect(selfRevoke.getResponse?.()).toMatchObject({ code: 'PLATFORM_ADMIN_SELF_REMOVAL' });
    expect(await flagOf(actor.userId)).toBe(false); // still an active admin row (revoke refused)
    await setFlag(actor.userId, true);
    const inspectSelf = await startInspect(token, upper);
    expect(inspectSelf.status).toBe(400);
    expect(await openInspect(actor.userId)).toBe(0);
    await setFlag(actor.userId, false);

    expect((await setAccess(token, plain.userId, { canImpersonate: true, code: codeAt(secret, 0), reason: 'not an admin' })).status).toBe(404);
    expect((await setAccess(token, randomUUID(), { canImpersonate: true, code: codeAt(secret, 0), reason: 'unknown user' })).status).toBe(404);

    const plainToken = await factory.login(plain);
    expect((await setAccess(plainToken, actor.userId, { canImpersonate: true, code: '123456', reason: 'not allowed' })).status).toBe(403);

    for (const body of [
      { canImpersonate: 'yes', code: '123456', reason: 'not a boolean' },
      { canImpersonate: true, code: '12ab56', reason: 'bad code shape' },
      { canImpersonate: true, code: '123456' },
      { canImpersonate: true, code: '123456', reason: 'extra field', organisationId: randomUUID() },
    ]) {
      expect((await setAccess(token, plain.userId, body)).status).toBe(400);
    }
  });

  it('ABUSE (#573 review L-2): an actor in ANOTHER organisation turning the right off ends the target admin\'s open inspect session, so turning it back on revives nothing', async () => {
    await earlyInStep(10);
    const home = await seeded('as12j-home', 0);
    const target = home.admins[0]!;
    const away = await seeded('as12j-away', 0);
    const actor = away.admins[0]!;
    expect(actor.organisationId).not.toBe(target.organisationId);
    const { token: targetToken } = await factory.loginInspectReady(target);
    const { token: actorToken, secret } = await factory.loginInspectReady(actor);

    const started = await startInspect(targetToken, home.plain.userId);
    expect(started.status).toBe(201);
    const sessionId = started.body.sessionId as string;
    expect(await openInspect(target.userId)).toBe(1);

    const off = await setAccess(actorToken, target.userId, { canImpersonate: false, code: codeAt(secret, 0), reason: 'cross-org switch off' });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ changed: true, canImpersonate: false, endedInspectSessions: 1 });
    expect(await openInspect(target.userId)).toBe(0);
    const [offAudit] = await audits('platform.admin.access_changed', { actor: actor.userId, target: target.userId });
    expect(offAudit!.metadata).toMatchObject({ canImpersonate: { before: true, after: false }, endedInspectSessions: 1 });

    const on = await setAccess(actorToken, target.userId, { canImpersonate: true, code: codeAt(secret, 1), reason: 'cross-org switch on' });
    expect(on.status).toBe(200);
    // The old session id stays dead: the header resolves to the admin's own identity, no new start, no new audit.
    expect((await profileAs(targetToken, sessionId)).body.id).toBe(target.userId);
    expect(await audits('admin.inspect_started', { actor: target.userId })).toHaveLength(1);
  });

  // -------------------------------------------------------------------------------------------------- grant / re-grant

  it('ABUSE: a re-granted admin starts without the right again (the ON CONFLICT re-grant resets it)', async () => {
    await earlyInStep(10);
    const { admins } = await seeded('as12h', 1);
    const [actor, other] = admins as [TestIdentity, TestIdentity];
    // H100: revoke and grant need the actor's own two-factor and a fresh current code (one step each; a code is single-use).
    const { token, secret } = await factory.loginInspectReady(actor);
    const actorCtx = { organisationId: actor.organisationId, workspaceId: actor.workspaceId, userId: actor.userId, sessionId: sidOf(token) };
    await setFlag(other.userId, true);

    expect(await platformAdmin.revoke(actorCtx, other.userId, { reason: 'as12 revoke', code: codeAt(secret, 0) })).toEqual({ revoked: true });
    // SQL-REVIEW §133 §1 B: revoking clears the right too, so every re-grant path starts from false. (Read without the
    // active-row filter: flagOf() only sees active rows; #573 delta review L-5.)
    expect(await owner.query(`SELECT revoked_at IS NOT NULL AS revoked, can_impersonate FROM core.platform_admin WHERE user_id = $1`, [other.userId])).toEqual([
      { revoked: true, can_impersonate: false },
    ]);
    expect(await platformAdmin.grant(actorCtx, other.userId, { reason: 'as12 re-grant', code: codeAt(secret, 1) })).toMatchObject({ granted: true });
    expect(await flagOf(other.userId)).toBe(false);
  });

  // ------------------------------------------------------------------------------------------------------------- RLS

  it('ABUSE: with no tenant context bound, the runtime role reads no platform_admin row (the flag is not exposed)', async () => {
    await seeded('as12i', 0);
    expect(await appDataSource.query(`SELECT can_impersonate FROM core.platform_admin`)).toEqual([]);
  });
});
