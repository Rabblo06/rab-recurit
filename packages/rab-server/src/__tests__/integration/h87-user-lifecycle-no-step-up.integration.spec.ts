import 'reflect-metadata';
import { PermissionFlag, PermissionFlagType } from '@rab/shared';
import { ForbiddenException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { ManagerService } from '../../modules/manager/services/manager.service';
import { StaffService } from '../../modules/staff/services/staff.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { businessTable } from './helpers/hws-fixtures';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Owner H87 (2026-12-26): suspending / reactivating a user, the admin password reset, deleting a user and erasing a
 * deleted user's personal data no longer ask for a step-up or the caller's password, like Twenty (its user and
 * workspace-member mutations check the access policy only; its step-up is kept for your own email, your own backup
 * codes, issuing a recovery code and server-admin rights). A session older than the step-up window (its grant removed
 * from Redis, exactly what expiry does) may now act, and the delete / erase routes take no password (an older client's
 * `currentPassword` is accepted and ignored).
 *
 * Every other layer still holds, and the ABUSE cases below prove it: PermissionGuard → 403 for a caller without the
 * flag; the service's own re-check → 403 for a direct call (no guard in the path); the owner scope and the tenant /
 * workspace RLS → 404 for another organisation's user; nothing is written on a denial.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const ORIGIN = 'http://localhost:5173';
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

describeIfDb('H87 — user lifecycle actions need no step-up; the permission checks still deny (integration)', () => {
  jest.setTimeout(300_000);

  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  let redis: AuthCacheRedisClientProvider;
  let staffService: StaffService;
  let managerService: ManagerService;
  let org: { id: string };
  let managerA: TestIdentity; // Internal Manager with a workspace, production permissions
  let ceoA: TestIdentity; // CEO of the same organisation, production permissions
  let managerB: TestIdentity; // Internal Manager of ANOTHER organisation
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const sidOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
  const grantKey = (sid: string) => `crewflow:test:step-up:${sha256(sid)}`;
  const ctxOf = (who: TestIdentity): AuthContext => ({ organisationId: who.organisationId, workspaceId: who.workspaceId, userId: who.userId, role: '' }) as AuthContext;

  /** A real sign-in whose step-up window has passed (the session's grant is gone). */
  async function staleToken(who: TestIdentity): Promise<string> {
    const token = await factory.login(who, { applicationTarget: 'manager_web' });
    await redis.client.del(grantKey(sidOf(token)));
    return token;
  }

  const stepUpRefusals = async (userId: string) =>
    (await owner.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action = 'auth.step_up_failed'`, [userId]))[0].n as number;
  const employment = async (profileId: string) =>
    (await owner.query(`SELECT employment_status FROM ${businessTable(managerA.workspaceId!, 'staff_profile')} WHERE id = $1`, [profileId]))[0]?.employment_status as string | undefined;
  const account = async (userId: string) =>
    (await owner.query(`SELECT status, deleted_at IS NOT NULL AS deleted, first_name FROM core."user" WHERE id = $1`, [userId]))[0] as { status: string; deleted: boolean; first_name: string } | undefined;

  /** Runs `fn` while `flag` is revoked for `who` by a per-user override (removed afterwards, whatever happens). */
  async function withRevoked<T>(who: TestIdentity, flag: PermissionFlagType, fn: () => Promise<T>): Promise<T> {
    const inserted = (await owner.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect)
       SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = $3 RETURNING user_id`,
      [who.userId, who.organisationId, flag],
    )) as unknown[];
    if (inserted.length !== 1) throw new Error(`test setup: permission ${flag} is not in the catalogue`);
    await owner.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [who.userId]);
    try {
      return await fn();
    } finally {
      await owner.query(`DELETE FROM core.user_permission_override WHERE user_id = $1 AND permission_id = (SELECT id FROM core.permission WHERE key = $2)`, [who.userId, flag]);
      await owner.query(`UPDATE core."user" SET security_version = security_version + 1 WHERE id = $1`, [who.userId]);
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    staffService = moduleRef.get(StaffService);
    managerService = moduleRef.get(ManagerService);
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource: owner, tenantContext: moduleRef.get(TenantContextService), passwordHashing: moduleRef.get(PasswordHashingService) });
    const seededA = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h87ula' });
    org = seededA.organisation;
    managerA = seededA.managers[0]!;
    ceoA = await factory.createCeo(org, { permissions: 'production' });
    managerB = (await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'h87ulb' })).managers[0]!;
  });

  afterAll(async () => {
    await owner?.destroy();
    await app?.close();
  });

  it('a stale session deactivates, reactivates and resets the password of its own staff member; no step-up refusal is audited', async () => {
    const staff = await factory.createStaff(org, { owner: managerA, label: 'h87uls' });
    const token = await staleToken(managerA);
    const refusalsBefore = await stepUpRefusals(managerA.userId);

    expect([200, 201]).toContain((await http().post(`/rest/v1/staff/${staff.profileId}/deactivate`).set(bearer(token)).set('Origin', ORIGIN).send()).status);
    expect(await employment(staff.profileId!)).toBe('inactive');
    expect([200, 201]).toContain((await http().post(`/rest/v1/staff/${staff.profileId}/reactivate`).set(bearer(token)).set('Origin', ORIGIN).send()).status);
    expect(await employment(staff.profileId!)).toBe('active');
    expect((await http().post(`/rest/v1/staff/${staff.profileId}/reset-password`).set(bearer(token)).set('Origin', ORIGIN).send()).status).toBe(204);

    expect(await stepUpRefusals(managerA.userId)).toBe(refusalsBefore);
  });

  it('a stale session suspends and reactivates a Venue Manager (venue-manager route) and a Manager (CEO on the managers route)', async () => {
    const vm = await factory.createVenueManager(org, { owner: managerA, label: 'h87ulv' });
    const mgrToken = await staleToken(managerA);
    expect([200, 201]).toContain((await http().post(`/rest/v1/venue-managers/${vm.profileId}/deactivate`).set(bearer(mgrToken)).set('Origin', ORIGIN).send()).status);
    expect((await account(vm.userId))!.status).toBe('suspended');
    expect([200, 201]).toContain((await http().post(`/rest/v1/venue-managers/${vm.profileId}/reactivate`).set(bearer(mgrToken)).set('Origin', ORIGIN).send()).status);
    expect((await account(vm.userId))!.status).toBe('active');

    const target = await factory.createInternalManager(org, { permissions: 'production', label: 'h87ult' });
    const ceoToken = await staleToken(ceoA);
    const refusalsBefore = await stepUpRefusals(ceoA.userId);
    expect([200, 201]).toContain((await http().post(`/rest/v1/managers/${target.profileId}/deactivate`).set(bearer(ceoToken)).set('Origin', ORIGIN).send()).status);
    expect((await account(target.userId))!.status).toBe('suspended');
    expect([200, 201]).toContain((await http().post(`/rest/v1/managers/${target.profileId}/reactivate`).set(bearer(ceoToken)).set('Origin', ORIGIN).send()).status);
    expect((await account(target.userId))!.status).toBe('active');
    expect(await stepUpRefusals(ceoA.userId)).toBe(refusalsBefore);
  });

  it('delete and erasure take no password: a stale session with an empty body deletes, then erases, its own staff member', async () => {
    const staff = await factory.createStaff(org, { owner: managerA, label: 'h87ulx' });
    await factory.loginTokens(staff); // an activated account, so the delete is soft and erasure applies
    const token = await staleToken(managerA);

    expect((await http().delete(`/rest/v1/staff/${staff.profileId}`).set(bearer(token)).set('Origin', ORIGIN)).status).toBe(204);
    expect((await account(staff.userId))!.deleted).toBe(true);
    expect((await http().post(`/rest/v1/staff/${staff.profileId}/erase-personal-data`).set(bearer(token)).set('Origin', ORIGIN).send()).status).toBe(204);
    expect((await account(staff.userId))!.first_name).toBe('Deleted');
  });

  it('ABUSE: an older client\'s ignored currentPassword is still bounded: over 1024 characters is 400 and nothing is deleted', async () => {
    const staff = await factory.createStaff(org, { owner: managerA, label: 'h87ulm' });
    await factory.loginTokens(staff); // an activated account, so the delete is soft and its row can be read afterwards
    const token = await staleToken(managerA);
    const tooLong = await http().delete(`/rest/v1/staff/${staff.profileId}`).set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: 'x'.repeat(1025) });
    expect(tooLong.status).toBe(400);
    expect((await account(staff.userId))!.deleted).toBe(false);
    // At the bound it is accepted and ignored (any value, never checked).
    expect((await http().delete(`/rest/v1/staff/${staff.profileId}`).set(bearer(token)).set('Origin', ORIGIN).send({ currentPassword: 'x'.repeat(1024) })).status).toBe(204);
    expect((await account(staff.userId))!.deleted).toBe(true);
  });

  it('ABUSE: without the route flag every action is 403 over HTTP and nothing changes', async () => {
    const staff = await factory.createStaff(org, { owner: managerA, label: 'h87uld' });
    const employmentBefore = await employment(staff.profileId!);
    await withRevoked(managerA, PermissionFlag.STAFF_DEACTIVATE, async () => {
      const token = await staleToken(managerA);
      expect((await http().post(`/rest/v1/staff/${staff.profileId}/deactivate`).set(bearer(token)).set('Origin', ORIGIN).send()).status).toBe(403);
      expect((await http().delete(`/rest/v1/staff/${staff.profileId}`).set(bearer(token)).set('Origin', ORIGIN)).status).toBe(403);
      expect((await http().post(`/rest/v1/staff/${staff.profileId}/erase-personal-data`).set(bearer(token)).set('Origin', ORIGIN).send()).status).toBe(403);
    });
    await withRevoked(managerA, PermissionFlag.USER_RESET_PASSWORD, async () => {
      const token = await staleToken(managerA);
      expect((await http().post(`/rest/v1/staff/${staff.profileId}/reset-password`).set(bearer(token)).set('Origin', ORIGIN).send()).status).toBe(403);
    });
    expect(await employment(staff.profileId!)).toBe(employmentBefore);
    expect(await account(staff.userId)).toMatchObject({ status: 'active', deleted: false });
  });

  it('ABUSE: service-direct calls (no guard in the path, no session) still re-check the flag and refuse with 403', async () => {
    const staff = await factory.createStaff(org, { owner: managerA, label: 'h87ulsvc' });
    const employmentBefore = await employment(staff.profileId!);
    await withRevoked(managerA, PermissionFlag.STAFF_DEACTIVATE, async () => {
      await expect(staffService.deactivate(ctxOf(managerA), staff.profileId!)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(staffService.deleteUser(ctxOf(managerA), staff.profileId!)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(staffService.erasePersonalData(ctxOf(managerA), staff.profileId!)).rejects.toBeInstanceOf(ForbiddenException);
    });
    await withRevoked(managerA, PermissionFlag.USER_RESET_PASSWORD, async () => {
      await expect(staffService.resetPassword(ctxOf(managerA), staff.profileId!)).rejects.toBeInstanceOf(ForbiddenException);
    });
    const target = await factory.createInternalManager(org, { permissions: 'production', label: 'h87ulsvm' });
    await withRevoked(ceoA, PermissionFlag.MANAGER_MANAGE, async () => {
      await expect(managerService.setActive(ctxOf(ceoA), target.profileId!, false)).rejects.toMatchObject({ status: 403 });
      await expect(managerService.deleteUser(ctxOf(ceoA), target.profileId!)).rejects.toMatchObject({ status: 403 });
    });
    expect(await employment(staff.profileId!)).toBe(employmentBefore);
    expect(await account(staff.userId)).toMatchObject({ status: 'active', deleted: false });
    expect(await account(target.userId)).toMatchObject({ status: 'active', deleted: false });
  });

  it('ABUSE: a DIRECT service call under Admin Inspect is refused 403 INSPECT_READ_ONLY (layer 2), and nothing changes', async () => {
    // The removed H87 step-up / password re-entry also refused an inspect session; the services now refuse it first
    // (same helper and error as #539's MembersService fix). The caller's own signed-in context, as an inspecting platform
    // admin would hold it (no guard, no HTTP).
    const staff = await factory.createStaff(org, { owner: managerA, label: 'h87ulinsp' });
    const target = await factory.createInternalManager(org, { permissions: 'production', label: 'h87ulinspm' });
    const employmentBefore = await employment(staff.profileId!);
    const mgrInspect = { ...(await factory.signedInContext(managerA)), inspectedBy: randomUUID() };
    const ceoInspect = { ...(await factory.signedInContext(ceoA)), inspectedBy: randomUUID() };
    const inspectRefusal = { status: 403, response: { code: 'INSPECT_READ_ONLY' } };

    await expect(staffService.deactivate(mgrInspect, staff.profileId!)).rejects.toMatchObject(inspectRefusal);
    await expect(staffService.reactivate(mgrInspect, staff.profileId!)).rejects.toMatchObject(inspectRefusal);
    await expect(staffService.resetPassword(mgrInspect, staff.profileId!)).rejects.toMatchObject(inspectRefusal);
    await expect(staffService.deleteUser(mgrInspect, staff.profileId!)).rejects.toMatchObject(inspectRefusal);
    await expect(staffService.erasePersonalData(mgrInspect, staff.profileId!)).rejects.toMatchObject(inspectRefusal);
    await expect(managerService.setActive(ceoInspect, target.profileId!, false)).rejects.toMatchObject(inspectRefusal);
    await expect(managerService.resetPassword(ceoInspect, target.profileId!)).rejects.toMatchObject(inspectRefusal);
    await expect(managerService.deleteUser(ceoInspect, target.profileId!)).rejects.toMatchObject(inspectRefusal);
    await expect(managerService.erasePersonalData(ceoInspect, target.profileId!)).rejects.toMatchObject(inspectRefusal);

    expect(await employment(staff.profileId!)).toBe(employmentBefore);
    expect(await account(staff.userId)).toMatchObject({ status: 'active', deleted: false });
    expect(await account(target.userId)).toMatchObject({ status: 'active', deleted: false });
  });

  it('ABUSE: a manager of ANOTHER organisation gets 404 on every action and nothing changes', async () => {
    const staff = await factory.createStaff(org, { owner: managerA, label: 'h87ulxo' });
    const employmentBefore = await employment(staff.profileId!);
    const token = await staleToken(managerB);
    for (const [method, path] of [
      ['post', `/rest/v1/staff/${staff.profileId}/deactivate`],
      ['post', `/rest/v1/staff/${staff.profileId}/reactivate`],
      ['post', `/rest/v1/staff/${staff.profileId}/reset-password`],
      ['delete', `/rest/v1/staff/${staff.profileId}`],
      ['post', `/rest/v1/staff/${staff.profileId}/erase-personal-data`],
    ] as const) {
      const res = await http()[method](path).set(bearer(token)).set('Origin', ORIGIN).send();
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
    expect(await employment(staff.profileId!)).toBe(employmentBefore);
    expect(await account(staff.userId)).toMatchObject({ status: 'active', deleted: false });
  });

  it('ABUSE: another organisation gets 404 on the /venue-managers and /managers actions too, and nothing changes', async () => {
    const vm = await factory.createVenueManager(org, { owner: managerA, label: 'h87ulvo' });
    const target = await factory.createInternalManager(org, { permissions: 'production', label: 'h87ulmo' });
    const ceoB = await factory.createCeo({ id: managerB.organisationId }, { permissions: 'production' });
    const vmToken = await staleToken(managerB);
    const ceoToken = await staleToken(ceoB);
    for (const [token, method, path] of [
      [vmToken, 'post', `/rest/v1/venue-managers/${vm.profileId}/deactivate`],
      [vmToken, 'post', `/rest/v1/venue-managers/${vm.profileId}/reactivate`],
      [vmToken, 'post', `/rest/v1/venue-managers/${vm.profileId}/reset-password`],
      [vmToken, 'delete', `/rest/v1/venue-managers/${vm.profileId}`],
      [ceoToken, 'post', `/rest/v1/managers/${target.profileId}/deactivate`],
      [ceoToken, 'post', `/rest/v1/managers/${target.profileId}/reactivate`],
      [ceoToken, 'post', `/rest/v1/managers/${target.profileId}/reset-password`],
      [ceoToken, 'delete', `/rest/v1/managers/${target.profileId}`],
    ] as const) {
      const res = await http()[method](path).set(bearer(token)).set('Origin', ORIGIN).send();
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
    expect(await account(vm.userId)).toMatchObject({ status: 'active', deleted: false });
    expect(await account(target.userId)).toMatchObject({ status: 'active', deleted: false });
  });
});
