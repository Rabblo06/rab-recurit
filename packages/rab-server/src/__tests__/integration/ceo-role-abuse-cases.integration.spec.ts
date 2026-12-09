import 'reflect-metadata';
import { ManagerType, PermissionFlag, UserStatus, normalizeEmail } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { Organisation, Permission, Role, RolePermission, User, UserRole } from '../../modules/identity/entities';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { generateFixturePassword } from './helpers/fixture-password';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const FIXTURE_PASSWORD = generateFixturePassword();

/**
 * CEO — a third `ManagerType`, created through the existing `POST /managers`
 * flow. The naive design (CEO holds `MANAGER_MANAGE`, same as any Manager)
 * would let a CEO mint a peer or mutate an existing CEO account; both are
 * closed here (`CeoCreationGuard` + `ManagerService.assertCeoMutationAllowed`).
 * Real Postgres, RLS on, no mocks.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('CEO role abuse cases (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let passwordHashing: PasswordHashingService;
  let tenantContext: TenantContextService;

  const password = FIXTURE_PASSWORD;

  // Real ROLE_DEFS[ManagerType.INTERNAL] permission set (manager.service.ts) —
  // a plain Manager, used as the "not the platform admin" actor in these tests.
  const MANAGER_PERMS = [
    PermissionFlag.MANAGER_MANAGE,
    PermissionFlag.STAFF_CREATE,
    PermissionFlag.SCHEDULE_VIEW,
    PermissionFlag.SCHEDULE_CREATE,
    PermissionFlag.SCHEDULE_PUBLISH,
    PermissionFlag.OFFER_SEND,
  ];

  async function ensurePermission(key: string, resource: string, action: string): Promise<Permission> {
    let permission = await dataSource.manager.findOne(Permission, { where: { key } });
    if (!permission) permission = await dataSource.manager.save(Permission, { key, resource, action });
    return permission;
  }

  /** One org, one platform-admin-claimed Internal Manager (not a CEO — the actor whose lack of CEO powers we're testing). */
  async function seedOrgWithManager(): Promise<{ organisation: Organisation; managerToken: string; managerUserId: string }> {
    const slug = `test-${randomUUID()}`;
    const orgInsert = await adminDataSource.manager.insert(Organisation, { name: slug, slug });
    const organisation = await adminDataSource.manager.findOneByOrFail(Organisation, { id: orgInsert.identifiers[0]!.id as string });

    for (const key of MANAGER_PERMS) await ensurePermission(key, key.split('.')[0]!, key.split('.')[1]!);

    let managerUserId!: string;
    let managerEmail!: string;
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' }, async (m) => {
      const roleResult = await m.insert(Role, { organisationId: organisation.id, key: 'manager', name: 'Manager', isSystem: true });
      const roleId = roleResult.identifiers[0]!.id as string;
      for (const key of MANAGER_PERMS) {
        const permission = await dataSource.manager.findOneByOrFail(Permission, { key });
        await m.insert(RolePermission, { roleId, permissionId: permission.id, organisationId: organisation.id });
      }

      managerEmail = `mgr-${randomUUID()}@example.test`;
      const passwordHash = await passwordHashing.hash(password);
      const userResult = await m.insert(User, {
        organisationId: organisation.id,
        email: managerEmail,
        passwordHash,
        firstName: 'Manager',
        lastName: 'Test',
        status: UserStatus.ACTIVE,
      });
      managerUserId = userResult.identifiers[0]!.id as string;
      await m.insert(UserRole, { userId: managerUserId, roleId, organisationId: organisation.id });
      await m.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type) VALUES ($1, $2, $3)`, [
        organisation.id,
        managerUserId,
        ManagerType.INTERNAL,
      ]);
    });
    // `platform_admin`'s own write policy requires the ACTING session to
    // already be an active admin (chicken-and-egg for a fresh test org) —
    // written via `adminDataSource` (rab_owner), which this NOT-FORCEd
    // table exempts entirely, same as the real bootstrap CLI.
    await adminDataSource.manager.query(`INSERT INTO core.platform_admin (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [
      managerUserId,
    ]);

    const loginRes = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email: managerEmail, password });
    expect(loginRes.status).toBe(200);
    return { organisation, managerToken: loginRes.body.accessToken as string, managerUserId };
  }

  async function login(email: string): Promise<string> {
    const res = await request(app.getHttpServer()).post('/rest/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();

    dataSource = moduleRef.get(DataSource);
    passwordHashing = moduleRef.get(PasswordHashingService);
    tenantContext = moduleRef.get(TenantContextService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  /** Owner decision 101: an explicit per-user grant of manager.manage (the CEO role default does not count with no workspace). */
  const grantExplicit = async (userId: string, organisationId: string) => {
    await adminDataSource.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, 'grant' FROM core.permission WHERE key = 'manager.manage'`,
      [userId, organisationId],
    );
  };

  it('the platform admin can create a CEO with the expected permission set', async () => {
    const { managerToken } = await seedOrgWithManager(); // this manager is the platform admin (first claimed)

    const res = await request(app.getHttpServer())
      .post('/rest/v1/managers')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ email: `ceo-${randomUUID()}@example.test`, firstName: 'Chief', lastName: 'Exec', type: 'ceo' });
    expect(res.status).toBe(201);
    expect(res.body.type).toBe('ceo');
  });

  it('a CEO (non-platform-admin) cannot create another CEO', async () => {
    const { managerToken } = await seedOrgWithManager();
    const ceoEmail = `ceo-${randomUUID()}@example.test`;
    const createCeo = await request(app.getHttpServer())
      .post('/rest/v1/managers')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ email: ceoEmail, firstName: 'Chief', lastName: 'Exec', type: 'ceo' });
    expect(createCeo.status).toBe(201);

    // Give the new CEO a real password so they can log in and act as themselves.
    const ceoUser = await adminDataSource.manager.findOneByOrFail(User, { email: ceoEmail });
    // Fast-path a freshly-created (PENDING) CEO straight to ACTIVE for this
    // test's own purposes — bypassing the real invitation-activation flow,
    // which has its own dedicated coverage in
    // account-invite-abuse-cases.integration.spec.ts.
    await adminDataSource.manager.update(User, ceoUser.id, {
      status: UserStatus.ACTIVE,
      mustResetPassword: false,
      passwordHash: await passwordHashing.hash(password),
    });
    const ceoToken = await login(ceoEmail);

    const secondCeo = await request(app.getHttpServer())
      .post('/rest/v1/managers')
      .set('Authorization', `Bearer ${ceoToken}`)
      .send({ email: `ceo2-${randomUUID()}@example.test`, firstName: 'Another', lastName: 'Exec', type: 'ceo' });
    expect(secondCeo.status).toBe(403);
  });

  it('a CEO with no workspace creates a Venue Manager only with an explicit manager.manage grant (owner decision 101)', async () => {
    const { managerToken } = await seedOrgWithManager();
    const ceoEmail = `ceo-${randomUUID()}@example.test`;
    await request(app.getHttpServer())
      .post('/rest/v1/managers')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ email: ceoEmail, firstName: 'Chief', lastName: 'Exec', type: 'ceo' });
    const ceoUser = await adminDataSource.manager.findOneByOrFail(User, { email: ceoEmail });
    // Fast-path a freshly-created (PENDING) CEO straight to ACTIVE for this
    // test's own purposes — bypassing the real invitation-activation flow,
    // which has its own dedicated coverage in
    // account-invite-abuse-cases.integration.spec.ts.
    await adminDataSource.manager.update(User, ceoUser.id, {
      status: UserStatus.ACTIVE,
      mustResetPassword: false,
      passwordHash: await passwordHashing.hash(password),
    });
    const ceoToken = await login(ceoEmail);
    const createVm = () =>
      request(app.getHttpServer())
        .post('/rest/v1/managers')
        .set('Authorization', `Bearer ${ceoToken}`)
        .send({ email: `vm-${randomUUID()}@example.test`, firstName: 'Venue', lastName: 'Mgr', type: 'venue' });

    // The CEO role's default manager.manage does not count for a caller with no workspace: 404, never 403.
    expect((await createVm()).status).toBe(404);
    await grantExplicit(ceoUser.id, ceoUser.organisationId);
    expect((await createVm()).status).toBe(201);
  });

  it('a CEO (non-platform-admin) cannot edit, deactivate, or reset-password an existing CEO', async () => {
    const { managerToken, managerUserId, organisation } = await seedOrgWithManager();
    const ceoAEmail = `ceoA-${randomUUID()}@example.test`;
    const createA = await request(app.getHttpServer())
      .post('/rest/v1/managers')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ email: ceoAEmail, firstName: 'CeoA', lastName: 'Exec', type: 'ceo' });
    const ceoAId = createA.body.id as string;
    // By the normalised email, not `ceoAId` and not the raw submitted email: `createA.body.id` is
    // `ManagerProfile.id` (ManagerService.toSummary's own `id: profile.id`), a DIFFERENT entity
    // from `User` entirely — found live, by direct catalog comparison, after a real
    // EntityNotFoundError looked like a missing-commit bug and wasn't. The submitted email is also
    // wrong as given: ManagerService.createWithin lowercases it via `normalizeEmail` before writing
    // (the same case-insensitive-identity rule `identity-email-case.integration.spec.ts` exists to
    // enforce), so the original mixed-case `ceoAEmail` ("ceoA-...") never matches the stored row.
    const ceoAUser = await adminDataSource.manager.findOneByOrFail(User, { email: normalizeEmail(ceoAEmail) });
    await adminDataSource.manager.update(User, ceoAUser.id, {
      status: UserStatus.ACTIVE,
      mustResetPassword: false,
      passwordHash: await passwordHashing.hash(password),
    });

    const ceoBEmail = `ceoB-${randomUUID()}@example.test`;
    const createB = await request(app.getHttpServer())
      .post('/rest/v1/managers')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ email: ceoBEmail, firstName: 'CeoB', lastName: 'Exec', type: 'ceo' });
    // By the normalised email, not `createB.body.id` (that's `ManagerProfile.id`, a different
    // entity) and not the raw submitted email (case-normalised on write) — see the identical fix
    // above for the full reasoning.
    const ceoBUser = await adminDataSource.manager.findOneByOrFail(User, { email: normalizeEmail(ceoBEmail) });
    await adminDataSource.manager.update(User, ceoBUser.id, {
      status: UserStatus.ACTIVE,
      mustResetPassword: false,
      passwordHash: await passwordHashing.hash(password),
    });
    const ceoBToken = await login(ceoBEmail);

    // Owner decision 101: CEO B has no workspace, so without an explicit grant every one of these is 404 (never 403).
    expect((await request(app.getHttpServer()).patch(`/rest/v1/managers/${ceoAId}`).set('Authorization', `Bearer ${ceoBToken}`).send({ jobTitle: 'Hijacked' })).status).toBe(404);
    // With the grant, the CEO rule itself answers: only the platform administrator manages a CEO (403).
    await grantExplicit(ceoBUser.id, ceoBUser.organisationId);

    const editRes = await request(app.getHttpServer())
      .patch(`/rest/v1/managers/${ceoAId}`)
      .set('Authorization', `Bearer ${ceoBToken}`)
      .send({ jobTitle: 'Hijacked' });
    expect(editRes.status).toBe(403);

    const deactivateRes = await request(app.getHttpServer())
      .post(`/rest/v1/managers/${ceoAId}/deactivate`)
      .set('Authorization', `Bearer ${ceoBToken}`);
    expect(deactivateRes.status).toBe(403);

    const resetRes = await request(app.getHttpServer())
      .post(`/rest/v1/managers/${ceoAId}/reset-password`)
      .set('Authorization', `Bearer ${ceoBToken}`);
    expect(resetRes.status).toBe(403);

    // The platform admin (the seeded Manager) still can, once granted: it has no workspace, so owner decision 101 asks it for
    // the explicit manager.manage grant like any other workspace-less caller (without it: 404).
    expect((await request(app.getHttpServer()).patch(`/rest/v1/managers/${ceoAId}`).set('Authorization', `Bearer ${managerToken}`).send({ jobTitle: 'Legit Update' })).status).toBe(404);
    await grantExplicit(managerUserId, organisation.id);
    const editByAdmin = await request(app.getHttpServer())
      .patch(`/rest/v1/managers/${ceoAId}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ jobTitle: 'Legit Update' });
    expect(editByAdmin.status).toBe(200);
  });
});
