import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { MembersService } from '../../modules/membership/services/members.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner H87 (2026-12-26): Settings → Members → Team (change a member's role, suspend, reinstate) no longer asks for a
 * step-up, like Twenty (`metadata-modules/role/role.resolver.ts` `updateWorkspaceMemberRole`, `core-modules/user/
 * user.resolver.ts` `deleteUserFromWorkspace`: access policy only, no step-up). A session older than the step-up window
 * (its grant removed from Redis, exactly what expiry does) may now act.
 *
 * Every other layer still holds: PermissionGuard(ROLE_MANAGE) → 403 for a member without the flag; the service's
 * owner check and workspace-scoped target lookup → 404 for another workspace's member; nothing is written on a denial.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const STRONG = 'Correct-Horse-42-battery';
const ORIGIN = 'http://localhost:5173';
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

describeIfDb('H87 — Team member actions need no step-up; the permission checks still deny (integration)', () => {
  jest.setTimeout(240_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let redis: AuthCacheRedisClientProvider;
  let members: MembersService;
  let managerA: TestIdentity;
  let managerB: TestIdentity;
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const sidOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
  const grantKey = (sid: string) => `crewflow:test:step-up:${sha256(sid)}`;
  const definition = (name: string) => ({ name, assignableToMembers: true, readAllObjects: false, objects: [{ object: 'staff', read: 'grant' }] });

  /** A real sign-in whose step-up window has passed (the session's grant is gone). */
  async function staleToken(who: TestIdentity): Promise<string> {
    const token = await factory.login(who, { applicationTarget: 'manager_web' });
    await redis.client.del(grantKey(sidOf(token)));
    return token;
  }

  async function createRole(token: string): Promise<string> {
    const res = await http().post('/rest/v1/roles').set(bearer(token)).send(definition(`H87 ${randomUUID().slice(0, 6)}`));
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  /** Invite → accept → cookie sign-in on the manager web app: a real workspace member with a custom role. */
  async function onboardMember(token: string, roleId: string): Promise<{ userId: string; session: string }> {
    const email = `h87-${randomUUID().slice(0, 8)}@example.test`;
    expect((await http().post('/rest/v1/member-invitations').set(bearer(token)).send({ emails: [email], roleId })).status).toBe(200);
    const [inv] = await owner.query(`SELECT id FROM core.member_invitation WHERE email = $1 ORDER BY created_at DESC LIMIT 1`, [email]);
    const [mail] = await owner.query(`SELECT rendered_html FROM core.email_outbox WHERE member_invitation_id = $1 ORDER BY created_at DESC LIMIT 1`, [inv.id]);
    const raw = decodeURIComponent(/accept-invitation\?token=([A-Za-z0-9_\-%]+)/.exec(mail.rendered_html as string)![1]!);
    expect((await http().post('/rest/v1/invitations/accept').send({ token: raw, firstName: 'Hea', lastName: 'Seven', newPassword: STRONG })).status).toBe(200);
    const login = await http().post('/rest/v1/auth/login').set('Origin', ORIGIN).send({ email, password: STRONG, applicationTarget: 'manager_web' });
    expect(login.status).toBe(200);
    const session = ([] as string[]).concat(login.headers['set-cookie'] ?? []).find((c) => c.startsWith('crewflow_session='))!.split(';')[0]!.split('=')[1]!;
    const [user] = await owner.query(`SELECT id FROM core."user" WHERE email = $1`, [email]);
    return { userId: user.id as string, session };
  }

  const membership = async (userId: string, workspaceId: string) =>
    (await owner.query(`SELECT status FROM core.workspace_membership WHERE user_id = $1 AND workspace_id = $2`, [userId, workspaceId]))[0]?.status as string | undefined;
  const customRoles = async (userId: string) =>
    ((await owner.query(`SELECT r.id FROM core.user_role ur JOIN core.role r ON r.id = ur.role_id WHERE ur.user_id = $1 AND r.is_system = false ORDER BY r.id`, [userId])) as Array<{ id: string }>).map((r) => r.id);
  const audits = async (actorUserId: string, action: string, entityId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action = $2 AND entity_id = $3`, [actorUserId, action, entityId]))[0].n as number;
  const stepUpRefusals = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action = 'auth.step_up_failed'`, [userId]))[0].n as number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    members = moduleRef.get(MembersService);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: owner, tenantContext: moduleRef.get(TenantContextService), passwordHashing: moduleRef.get(PasswordHashingService) });
    const seeded = await factory.createOrganisationWithManagers(2, { permissions: 'production', workspace: true, label: 'h87mem' });
    [managerA, managerB] = seeded.managers as [TestIdentity, TestIdentity];
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('a STALE session (no step-up grant) changes a member role, suspends and reinstates; each is audited and no step-up is asked', async () => {
    // Set-up through a fresh sign-in (the role routes are not part of this PR).
    const fresh = await factory.login(managerA, { applicationTarget: 'manager_web' });
    const roleOne = await createRole(fresh);
    const roleTwo = await createRole(fresh);
    const member = await onboardMember(fresh, roleOne);

    const stale = await staleToken(managerA);
    const refusalsBefore = await stepUpRefusals(managerA.userId);

    const changed = await http().patch(`/rest/v1/members/${member.userId}/role`).set(bearer(stale)).send({ roleId: roleTwo });
    expect(changed.status).toBe(204);
    expect(await customRoles(member.userId)).toEqual([roleTwo]);
    expect(await audits(managerA.userId, 'member.role_changed', member.userId)).toBe(1);

    const suspended = await http().post(`/rest/v1/members/${member.userId}/suspend`).set(bearer(stale)).send();
    expect(suspended.status).toBe(204);
    expect(await membership(member.userId, managerA.workspaceId!)).toBe('suspended');
    expect(await audits(managerA.userId, 'member.suspended', member.userId)).toBe(1);

    const reinstated = await http().post(`/rest/v1/members/${member.userId}/reinstate`).set(bearer(stale)).send();
    expect(reinstated.status).toBe(204);
    expect(await membership(member.userId, managerA.workspaceId!)).toBe('active');
    expect(await audits(managerA.userId, 'member.reinstated', member.userId)).toBe(1);

    expect(await stepUpRefusals(managerA.userId)).toBe(refusalsBefore);
  });

  it('ABUSE: a member WITHOUT role.manage is still refused 403 (PermissionGuard), and nothing changes', async () => {
    const fresh = await factory.login(managerA, { applicationTarget: 'manager_web' });
    const roleId = await createRole(fresh);
    const other = await createRole(fresh);
    const actor = await onboardMember(fresh, roleId);
    const target = await onboardMember(fresh, roleId);
    const cookie = { Cookie: `crewflow_session=${actor.session}`, Origin: ORIGIN };

    for (const res of [
      await http().patch(`/rest/v1/members/${target.userId}/role`).set(cookie).send({ roleId: other }),
      await http().post(`/rest/v1/members/${target.userId}/suspend`).set(cookie).send(),
      await http().post(`/rest/v1/members/${target.userId}/reinstate`).set(cookie).send(),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).not.toBe('STEP_UP_REQUIRED');
    }
    expect(await customRoles(target.userId)).toEqual([roleId]);
    expect(await membership(target.userId, managerA.workspaceId!)).toBe('active');
  });

  it('ABUSE: a DIRECT service call under Admin Inspect is refused 403 INSPECT_READ_ONLY (layer 2), and nothing changes', async () => {
    const fresh = await factory.login(managerA, { applicationTarget: 'manager_web' });
    const roleId = await createRole(fresh);
    const other = await createRole(fresh);
    const target = await onboardMember(fresh, roleId);
    // The owner's own signed-in context, and the same context as an inspecting platform admin would hold it (no guard,
    // no HTTP).
    const ownerCtx = await factory.signedInContext(managerA);
    const inspectCtx = { ...ownerCtx, inspectedBy: randomUUID() };
    const inspectRefusal = { status: 403, response: { code: 'INSPECT_READ_ONLY' } };

    await expect(members.changeRole(inspectCtx, target.userId, other)).rejects.toMatchObject(inspectRefusal);
    await expect(members.suspend(inspectCtx, target.userId)).rejects.toMatchObject(inspectRefusal);
    expect(await customRoles(target.userId)).toEqual([roleId]);
    expect(await membership(target.userId, managerA.workspaceId!)).toBe('active');

    // Reinstate needs a suspended member: the same context without inspectedBy suspends (so the refusal is
    // inspect-specific), then reinstating under inspect is refused.
    await members.suspend(ownerCtx, target.userId);
    expect(await membership(target.userId, managerA.workspaceId!)).toBe('suspended');
    await expect(members.reinstate(inspectCtx, target.userId)).rejects.toMatchObject(inspectRefusal);
    expect(await membership(target.userId, managerA.workspaceId!)).toBe('suspended');
    expect(await audits(managerA.userId, 'member.suspended', target.userId)).toBe(1);
    expect(await audits(managerA.userId, 'member.role_changed', target.userId)).toBe(0);
    expect(await audits(managerA.userId, 'member.reinstated', target.userId)).toBe(0);
  });

  it('ABUSE: another workspace owner (stale session too) gets the uniform 404 for this workspace\'s member, and nothing changes', async () => {
    const fresh = await factory.login(managerA, { applicationTarget: 'manager_web' });
    const roleId = await createRole(fresh);
    const target = await onboardMember(fresh, roleId);
    const freshB = await factory.login(managerB, { applicationTarget: 'manager_web' });
    const roleOfB = await createRole(freshB);
    const staleB = await staleToken(managerB);

    for (const res of [
      await http().patch(`/rest/v1/members/${target.userId}/role`).set(bearer(staleB)).send({ roleId: roleOfB }),
      await http().post(`/rest/v1/members/${target.userId}/suspend`).set(bearer(staleB)).send(),
      await http().post(`/rest/v1/members/${target.userId}/reinstate`).set(bearer(staleB)).send(),
    ]) {
      expect(res.status).toBe(404);
    }
    expect(await customRoles(target.userId)).toEqual([roleId]);
    expect(await membership(target.userId, managerA.workspaceId!)).toBe('active');
  });
});
