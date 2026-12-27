import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { createAdminDataSource } from './helpers/admin-datasource';
import { businessTableOf } from './helpers/hws-fixtures';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

const describeIfDb = integrationTestDatabaseReady() ? describe : describe.skip;
// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const STATUS_ACTIONS = ['user.suspended', 'user.reactivated', 'manager.archived', 'manager.restored', 'staff.archived', 'staff.restored', 'profile.updated', 'file.uploaded'];

/**
 * BUG-042 (#582 review I2): a tenant-side actor (a CEO, or a workspace owner with manager.manage) must never suspend,
 * reactivate, archive or restore a platform admin's account, nor change a platform-admin Venue Manager's photo. Before the
 * fix only update / reset-password / pending-email / delete (and the staff deactivate / reactivate core) carried
 * `assertPlatformAdminTargetAllowed`; the manager status paths, the Venue Manager photo and staff archive / restore did not.
 * A platform admin can hold a staff profile: the grant (admin panel and CLI) only needs a real user, of any kind.
 * Each denial is a 404 (CLAUDE.md: a 403 would confirm the account is special) that changes nothing: user status,
 * security_version, archive state, avatar, membership, live refresh tokens, and no audit row for the target. Each denial
 * has a positive control: the same actor on the same route against an ordinary twin succeeds, so the 404 is the guard,
 * not a miss. A platform-admin actor in the same organisation still succeeds on the platform-admin target.
 */
describeIfDb('BUG-042: manager status and avatar paths refuse a platform-admin target (integration)', () => {
  jest.setTimeout(180_000);

  let app: INestApplication;
  let owner: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;
  const grantedUserIds: string[] = [];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    tenantContext = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext,
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    if (grantedUserIds.length) await owner?.query(`DELETE FROM core.platform_admin WHERE user_id = ANY($1::uuid[])`, [grantedUserIds]);
    await owner?.destroy();
    await app?.close();
  });

  async function staffSnapshot(target: TestIdentity) {
    const table = await businessTableOf(owner, 'staff_profile', target.profileId);
    const [profile] = await owner.query(`SELECT employment_status, archived_at, archived_by FROM ${table} WHERE id = $1`, [target.profileId]);
    const [user] = await owner.query(`SELECT status, security_version, avatar_file_id, first_name, last_name FROM core."user" WHERE id = $1`, [target.userId]);
    const memberships = await owner.query(`SELECT workspace_id, status FROM core.workspace_membership WHERE user_id = $1 ORDER BY workspace_id`, [target.userId]);
    const [{ n: liveTokens }] = await owner.query(`SELECT count(*)::int AS n FROM core.refresh_token WHERE user_id = $1 AND revoked_at IS NULL`, [target.userId]);
    const [{ n: files }] = await owner.query(`SELECT count(*)::int AS n FROM core.stored_file WHERE resource_id = $1`, [target.userId]);
    return { user, profile, memberships, liveTokens, files, table };
  }

  /** A fixture Staff starts in the column's default state; the deactivate cases need an employed member. */
  async function activateEmployment(...who: TestIdentity[]): Promise<void> {
    for (const w of who) await owner.query(`UPDATE ${await businessTableOf(owner, 'staff_profile', w.profileId)} SET employment_status = 'active' WHERE id = $1`, [w.profileId]);
  }

  async function snapshot(target: TestIdentity) {
    const [user] = await owner.query(`SELECT status, security_version, avatar_file_id FROM core."user" WHERE id = $1`, [target.userId]);
    const [profile] = await owner.query(`SELECT archived_at, archived_by FROM core.manager_profile WHERE id = $1`, [target.profileId]);
    const memberships = await owner.query(`SELECT workspace_id, status FROM core.workspace_membership WHERE user_id = $1 ORDER BY workspace_id`, [target.userId]);
    const [{ n: liveTokens }] = await owner.query(`SELECT count(*)::int AS n FROM core.refresh_token WHERE user_id = $1 AND revoked_at IS NULL`, [target.userId]);
    return { user, profile, memberships, liveTokens };
  }

  async function auditRowsFor(target: TestIdentity): Promise<unknown[]> {
    return tenantContext.runInTenantContext({ organisationId: target.organisationId, workspaceId: null, userId: target.userId, role: '' }, (m) =>
      m.query(`SELECT action FROM core.audit_log WHERE organisation_id = $1 AND target_user_id = $2 AND action = ANY($3::text[])`, [
        target.organisationId,
        target.userId,
        STATUS_ACTIONS,
      ]),
    );
  }

  async function newOrg(label: string) {
    const { organisation, managers } = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label });
    return { organisation, workspaceOwner: managers[0]! };
  }

  it('/managers deactivate, reactivate, archive and restore: a CEO gets 404 on a platform admin and nothing changes; the twin succeeds', async () => {
    const { organisation } = await newOrg('b042m');
    const ceo = await factory.createCeo(organisation, { permissions: 'production' });
    const target = await factory.createInternalManager(organisation, { permissions: 'production', platformAdmin: true, label: 'b042pa' });
    grantedUserIds.push(target.userId);
    const twin = await factory.createInternalManager(organisation, { permissions: 'production', label: 'b042twin' });
    await factory.loginTokens(target); // a live refresh token that a real suspend would revoke
    const ceoToken = await factory.login(ceo);
    const post = (who: TestIdentity, action: string) => http().post(`/rest/v1/managers/${who.profileId}/${action}`).set('Authorization', `Bearer ${ceoToken}`).send({});

    // Deactivate (the target is ACTIVE).
    let before = await snapshot(target);
    expect(before.user.status).toBe('active');
    expect(before.liveTokens).toBeGreaterThan(0);
    expect((await post(target, 'deactivate')).status).toBe(404);
    expect(await snapshot(target)).toEqual(before);
    expect((await post(twin, 'deactivate')).status).toBe(201); // positive control

    // Archive (precondition: suspended). Put the target in that state directly, so only the guard can refuse it.
    await owner.query(`UPDATE core."user" SET status = 'suspended' WHERE id = $1`, [target.userId]);
    before = await snapshot(target);
    expect((await post(target, 'archive')).status).toBe(404);
    expect(await snapshot(target)).toEqual(before);
    expect((await post(twin, 'archive')).status).toBe(201);

    // Restore (precondition: archived).
    await owner.query(`UPDATE core.manager_profile SET archived_at = now(), archived_by = $2 WHERE id = $1`, [target.profileId, ceo.userId]);
    before = await snapshot(target);
    expect((await post(target, 'restore')).status).toBe(404);
    expect(await snapshot(target)).toEqual(before);
    expect((await post(twin, 'restore')).status).toBe(201);

    // Reactivate (precondition: suspended, not archived).
    await owner.query(`UPDATE core.manager_profile SET archived_at = NULL, archived_by = NULL WHERE id = $1`, [target.profileId]);
    before = await snapshot(target);
    expect((await post(target, 'reactivate')).status).toBe(404);
    expect(await snapshot(target)).toEqual(before);
    expect((await post(twin, 'reactivate')).status).toBe(201);

    expect(await auditRowsFor(target)).toEqual([]);
    expect((await auditRowsFor(twin)).length).toBeGreaterThanOrEqual(4);
  });

  it('a platform-admin actor in the same organisation still deactivates, archives, restores and reactivates the platform admin', async () => {
    const { organisation } = await newOrg('b042ok');
    const adminCeo = await factory.createCeo(organisation, { permissions: 'production', platformAdmin: true });
    grantedUserIds.push(adminCeo.userId);
    const target = await factory.createInternalManager(organisation, { permissions: 'production', platformAdmin: true, label: 'b042pa2' });
    grantedUserIds.push(target.userId);
    const token = await factory.login(adminCeo);
    const post = (action: string) => http().post(`/rest/v1/managers/${target.profileId}/${action}`).set('Authorization', `Bearer ${token}`).send({});

    expect((await post('deactivate')).status).toBe(201);
    expect((await snapshot(target)).user.status).toBe('suspended');
    expect((await post('archive')).status).toBe(201);
    expect((await snapshot(target)).profile.archived_at).not.toBeNull();
    expect((await post('restore')).status).toBe(201);
    expect((await snapshot(target)).profile.archived_at).toBeNull();
    expect((await post('reactivate')).status).toBe(201);
    expect((await snapshot(target)).user.status).toBe('active');
    expect((await auditRowsFor(target)).length).toBe(4);
  });

  it('/venue-managers deactivate, reactivate and avatar upload / remove: the workspace owner gets 404 on a platform admin; the twin succeeds', async () => {
    const { organisation, workspaceOwner } = await newOrg('b042v');
    const target = await factory.createVenueManager(organisation, { owner: workspaceOwner, label: 'b042vpa' });
    await factory.grantPlatformAdmin(target.userId);
    grantedUserIds.push(target.userId);
    const twin = await factory.createVenueManager(organisation, { owner: workspaceOwner, label: 'b042vtwin' });
    const token = await factory.login(workspaceOwner);
    const auth = { Authorization: `Bearer ${token}` };
    const base = (who: TestIdentity) => `/rest/v1/venue-managers/${who.profileId}`;

    let before = await snapshot(target);
    expect((await http().post(`${base(target)}/deactivate`).set(auth).send({})).status).toBe(404);
    expect(await snapshot(target)).toEqual(before);
    expect((await http().post(`${base(twin)}/deactivate`).set(auth).send({})).status).toBe(201);

    await owner.query(`UPDATE core."user" SET status = 'suspended' WHERE id = $1`, [target.userId]);
    before = await snapshot(target);
    expect((await http().post(`${base(target)}/reactivate`).set(auth).send({})).status).toBe(404);
    expect(await snapshot(target)).toEqual(before);
    expect((await http().post(`${base(twin)}/reactivate`).set(auth).send({})).status).toBe(201);
    await owner.query(`UPDATE core."user" SET status = 'active' WHERE id = $1`, [target.userId]);

    before = await snapshot(target);
    const [{ n: filesBefore }] = await owner.query(`SELECT count(*)::int AS n FROM core.stored_file WHERE resource_id = $1`, [target.userId]);
    const upload = await http().post(`${base(target)}/avatar`).set(auth).attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
    expect(upload.status).toBe(404);
    expect((await http().delete(`${base(target)}/avatar`).set(auth)).status).toBe(404);
    expect(await snapshot(target)).toEqual(before);
    const [{ n: filesAfter }] = await owner.query(`SELECT count(*)::int AS n FROM core.stored_file WHERE resource_id = $1`, [target.userId]);
    expect(filesAfter).toBe(filesBefore);
    expect((await http().post(`${base(twin)}/avatar`).set(auth).attach('file', PNG, { filename: 'a.png', contentType: 'image/png' })).status).toBe(201);
    expect((await http().delete(`${base(twin)}/avatar`).set(auth)).status).toBe(200);

    expect(await auditRowsFor(target)).toEqual([]);
  });

  it('/staff deactivate, reactivate, archive, restore, edit and photo: the owning manager gets 404 on a platform admin and nothing changes; the twin succeeds', async () => {
    const { organisation, workspaceOwner } = await newOrg('b042s');
    const target = await factory.createStaff(organisation, { owner: workspaceOwner, label: 'b042spa' });
    await factory.grantPlatformAdmin(target.userId);
    grantedUserIds.push(target.userId);
    const twin = await factory.createStaff(organisation, { owner: workspaceOwner, label: 'b042stwin' });
    await activateEmployment(target, twin);
    const token = await factory.login(workspaceOwner);
    const post = (who: TestIdentity, action: string) => http().post(`/rest/v1/staff/${who.profileId}/${action}`).set('Authorization', `Bearer ${token}`).send({});

    // Deactivate and reactivate were already guarded (setEmploymentStatus, #264 N1); pinned here with archive / restore.
    let before = await staffSnapshot(target);
    expect(before.profile.employment_status).toBe('active');
    expect((await post(target, 'deactivate')).status).toBe(404);
    expect(await staffSnapshot(target)).toEqual(before);
    expect((await post(twin, 'deactivate')).status).toBe(201);

    // Archive (precondition: employment inactive). Set directly, so only the guard can refuse it.
    await owner.query(`UPDATE ${before.table} SET employment_status = 'inactive' WHERE id = $1`, [target.profileId]);
    await owner.query(`UPDATE core."user" SET status = 'suspended' WHERE id = $1`, [target.userId]);
    before = await staffSnapshot(target);
    expect((await post(target, 'archive')).status).toBe(404);
    expect(await staffSnapshot(target)).toEqual(before);
    expect((await post(twin, 'archive')).status).toBe(201);

    // Restore (precondition: archived).
    await owner.query(`UPDATE ${before.table} SET archived_at = now(), archived_by = $2 WHERE id = $1`, [target.profileId, workspaceOwner.userId]);
    before = await staffSnapshot(target);
    expect((await post(target, 'restore')).status).toBe(404);
    expect(await staffSnapshot(target)).toEqual(before);
    expect((await post(twin, 'restore')).status).toBe(201);

    // Reactivate (precondition: inactive, not archived).
    await owner.query(`UPDATE ${before.table} SET archived_at = NULL, archived_by = NULL WHERE id = $1`, [target.profileId]);
    before = await staffSnapshot(target);
    expect((await post(target, 'reactivate')).status).toBe(404);
    expect(await staffSnapshot(target)).toEqual(before);
    expect((await post(twin, 'reactivate')).status).toBe(201);

    // L-1 (#583 review): profile edit and photo upload / remove (the staff twins of ManagerService.update and the
    // Venue Manager photo paths). The target is active again here, so only the guard can refuse.
    await owner.query(`UPDATE core."user" SET status = 'active' WHERE id = $1`, [target.userId]);
    await owner.query(`UPDATE ${before.table} SET employment_status = 'active' WHERE id = $1`, [target.profileId]);
    before = await staffSnapshot(target);
    const auth = { Authorization: `Bearer ${token}` };
    expect((await http().patch(`/rest/v1/staff/${target.profileId}`).set(auth).send({ firstName: 'Renamed' })).status).toBe(404);
    expect((await http().post(`/rest/v1/staff/${target.profileId}/avatar`).set(auth).attach('file', PNG, { filename: 'a.png', contentType: 'image/png' })).status).toBe(404);
    expect((await http().delete(`/rest/v1/staff/${target.profileId}/avatar`).set(auth)).status).toBe(404);
    expect(await staffSnapshot(target)).toEqual(before);
    expect((await http().patch(`/rest/v1/staff/${twin.profileId}`).set(auth).send({ firstName: 'Renamed' })).status).toBe(200);
    expect((await http().post(`/rest/v1/staff/${twin.profileId}/avatar`).set(auth).attach('file', PNG, { filename: 'a.png', contentType: 'image/png' })).status).toBe(201);
    expect((await http().delete(`/rest/v1/staff/${twin.profileId}/avatar`).set(auth)).status).toBe(200);

    expect(await auditRowsFor(target)).toEqual([]);
    expect((await auditRowsFor(twin)).length).toBeGreaterThanOrEqual(4);
  });

  it('a platform-admin workspace owner still deactivates, archives, restores and reactivates a platform-admin staff member', async () => {
    const { organisation, managers } = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, firstIsPlatformAdmin: true, label: 'b042sok' });
    const adminOwner = managers[0]!;
    grantedUserIds.push(adminOwner.userId);
    const target = await factory.createStaff(organisation, { owner: adminOwner, label: 'b042spa2' });
    await factory.grantPlatformAdmin(target.userId);
    grantedUserIds.push(target.userId);
    await activateEmployment(target);
    const token = await factory.login(adminOwner);
    const post = (action: string) => http().post(`/rest/v1/staff/${target.profileId}/${action}`).set('Authorization', `Bearer ${token}`).send({});

    expect((await post('deactivate')).status).toBe(201);
    expect((await staffSnapshot(target)).profile.employment_status).toBe('inactive');
    expect((await post('archive')).status).toBe(201);
    expect((await staffSnapshot(target)).profile.archived_at).not.toBeNull();
    expect((await post('restore')).status).toBe(201);
    expect((await staffSnapshot(target)).profile.archived_at).toBeNull();
    expect((await post('reactivate')).status).toBe(201);
    expect((await staffSnapshot(target)).profile.employment_status).toBe('active');
    expect((await auditRowsFor(target)).length).toBe(4);
  });
});
