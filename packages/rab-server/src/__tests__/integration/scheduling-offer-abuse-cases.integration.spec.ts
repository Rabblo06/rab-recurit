import { insertMembership, provisionFixtureWorkspace } from './helpers/test-identities';
import 'reflect-metadata';
import { EmploymentStatus, ManagerType, PermissionFlag, UserStatus } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import {
  AuditLog,
  Organisation,
  Permission,
  Role,
  RolePermission,
  User,
  UserRole,
} from '../../modules/identity/entities';
import { Notification } from '../../modules/notification/entities';
import { JobOffer } from '../../modules/offer/entities/job-offer.entity';
import { JobRole } from '../../modules/scheduling/entities/job-role.entity';
import { Shift } from '../../modules/scheduling/entities/shift.entity';
import { ShiftAssignment } from '../../modules/scheduling/entities/shift-assignment.entity';
import { StaffProfile } from '../../modules/staff/entities/staff-profile.entity';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { ManagerProfile } from '../../modules/manager/entities/manager-profile.entity';
import { ManagerWorkspace } from '../../modules/manager-workspace/entities/manager-workspace.entity';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { rowsOf } from './helpers/response-shapes';
import { TestIdentityFactory } from './helpers/test-identities';
import { generateFixturePassword } from './helpers/fixture-password';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { businessSchema, businessTable, businessTableOf, readyBusinessTables, siblingTable } from './helpers/hws-fixtures';

/**
 * Scheduling + offer abuse-case suite (rab-workforce-architecture.md §1.2,
 * §8.4, §11.1). Real Postgres, RLS on, no mocks. Needs DATABASE_URL —
 * skipped locally if unset, same convention as auth-abuse-cases.spec.ts.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('scheduling + offer abuse cases (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let factory: TestIdentityFactory;
  let passwordHashing: PasswordHashingService;
  let tenantContext: TenantContextService;

  // Per-run random password for the users this suite creates by hand. Logins pass it explicitly (see login below); the factory's own
  // private password is only for identities the factory creates itself.
  const password = generateFixturePassword();

  async function ensurePermission(key: string, resource: string, action: string): Promise<Permission> {
    let permission = await dataSource.manager.findOne(Permission, { where: { key } });
    if (!permission) {
      permission = await dataSource.manager.save(Permission, { key, resource, action });
    }
    return permission;
  }

  /** Seeds an org, an admin with the given permission set, and one venue. */
  async function seedOrg(permissionKeys: string[]) {
    const slug = `test-${randomUUID()}`;
    const adminEmail = `admin-${randomUUID()}@example.test`;

    const orgInsert = await adminDataSource.manager.insert(Organisation, { name: slug, slug });
    const organisation = await adminDataSource.manager.findOneByOrFail(Organisation, {
      id: orgInsert.identifiers[0]!.id as string,
    });

    let venue!: Venue;
    let adminUserId!: string;
    let workspaceId!: string;
    await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
      async (manager) => {
        const roleResult = await manager.insert(Role, {
          organisationId: organisation.id,
          key: 'org_admin',
          name: 'Org Admin',
          isSystem: true,
        });
        const roleId = roleResult.identifiers[0]!.id as string;

        for (const key of permissionKeys) {
          const permission = await ensurePermission(key, key.split('.')[0]!, key.split('.')[1]!);
          await manager.insert(RolePermission, { roleId, permissionId: permission.id, organisationId: organisation.id });
        }

        const passwordHash = await passwordHashing.hash(password);
        const userResult = await manager.insert(User, {
          organisationId: organisation.id,
          email: adminEmail,
          passwordHash,
          firstName: 'Test',
          lastName: 'Admin',
          status: UserStatus.ACTIVE,
        });
        adminUserId = userResult.identifiers[0]!.id as string;
        await manager.insert(UserRole, { userId: adminUserId, roleId, organisationId: organisation.id });

        // A real ManagerWorkspace, otherwise this admin's resolved
        // workspaceId stays NULL forever and every Venue/StaffProfile they
        // create via the real API trips the combined org+workspace RLS
        // WITH CHECK (NULL = NULL is never true) — matching the fix already
        // applied to this session's other abuse-case specs.
        // manager_workspace_write's own WITH CHECK also requires
        // owner_user_id = current_uid() — rebind it to the real new admin
        // user, not this transaction's throwaway bootstrap identity.
        await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [adminUserId]);
        const workspace = await manager.save(ManagerWorkspace, {
          organisationId: organisation.id,
          ownerUserId: adminUserId,
          name: `Test Workspace ${adminUserId}`,
          subdomain: `test-${adminUserId.slice(0, 8)}`,
          status: 'active',
        });
        await provisionFixtureWorkspace(manager, workspace.id); // Part C1: READY schema, as the product builds it
        await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSchema(workspace.id)]); // later fixture writes in this transaction land in the workspace's schema
        await insertMembership(manager, organisation.id, adminUserId, workspace.id);
        await manager.insert(ManagerProfile, {
          organisationId: organisation.id,
          userId: adminUserId,
          type: ManagerType.INTERNAL,
          workspaceId: workspace.id,
        });
        workspaceId = workspace.id;
      },
    );

    // Second transaction, bound to the now-real workspace — Venue's
    // combined org+workspace RLS WITH CHECK needs the SESSION's bound
    // workspace context to match, not just the inserted row's own value.
    await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId, userId: adminUserId, role: '' },
      async (manager) => {
        // Venue/JobRole are privately owned per Manager now — stamped to
        // this seed's own admin user so every test in this file (which
        // exclusively uses `adminToken` to create shifts) still passes the
        // new ownership check.
        venue = await manager.save(Venue, { organisationId: organisation.id, name: 'Test Venue', createdBy: adminUserId, workspaceId });
      },
    );

    return { organisation, adminEmail, venue };
  }

  /** Seeds a staff user (with OFFER_RESPOND) inside an existing org. */
  async function seedStaff(organisation: Organisation) {
    const email = `staff-${randomUUID()}@example.test`;
    let staffProfileId!: string;

    // The org's one ManagerWorkspace (created by seedOrg). staff_profile_insert requires a non-venue Manager of that workspace, so the
    // profile row is written under the workspace owner's context (the same rule as TestIdentityFactory.createStaff).
    const [{ id: workspaceId, owner_user_id: ownerUserId }] = await adminDataSource.manager.query<[{ id: string; owner_user_id: string }]>(
      `SELECT id, owner_user_id FROM core.manager_workspace WHERE organisation_id = $1`,
      [organisation.id],
    );

    await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId, userId: ownerUserId, role: '' },
      async (manager) => {
        let role = await manager.findOne(Role, { where: { organisationId: organisation.id, key: 'staff' } });
        if (!role) {
          const permission = await ensurePermission(PermissionFlag.OFFER_RESPOND, 'offer', 'respond');
          const roleResult = await manager.insert(Role, {
            organisationId: organisation.id,
            key: 'staff',
            name: 'Staff',
            isSystem: true,
          });
          role = await manager.findOneByOrFail(Role, { id: roleResult.identifiers[0]!.id as string });
          await manager.insert(RolePermission, { roleId: role.id, permissionId: permission.id, organisationId: organisation.id });
        }

        const passwordHash = await passwordHashing.hash(password);
        const userResult = await manager.insert(User, {
          organisationId: organisation.id,
          email,
          passwordHash,
          firstName: 'Staff',
          lastName: 'Member',
          status: UserStatus.ACTIVE,
        });
        const userId = userResult.identifiers[0]!.id as string;
        await manager.insert(UserRole, { userId, roleId: role.id, organisationId: organisation.id });

        // DOM-01 — `employmentStatus` must be set explicitly, matching
        // `StaffService.create()`'s real behavior (it always sets ACTIVE
        // directly, never relying on the entity column's own
        // `PENDING_COMPLIANCE` default). This fixture bypasses that real
        // creation path via a raw insert, so it has to mirror that same
        // decision itself — omitting it left every staff profile in this
        // file `pending_compliance`, invisible only because `sendOne` never
        // checked employment status before the DOM-01 canonical eligibility
        // fix.
        const profile = await manager.save(StaffProfile, {
          organisationId: organisation.id,
          userId,
          staffRef: `STF-${randomUUID().slice(0, 8)}`,
          workspaceId,
          employmentStatus: EmploymentStatus.ACTIVE,
        });
        await insertMembership(manager, organisation.id, userId, workspaceId);
        staffProfileId = profile.id;
      },
    );

    return { email, staffProfileId };
  }

  /**
   * A second Manager of an EXISTING workspace (same org_admin role and permissions as the owner, its own membership and
   * internal manager profile), who did not create the shift: the "same workspace, not the creator" abuse actor.
   */
  async function seedCoManager(organisation: Organisation): Promise<{ email: string }> {
    const email = `admin-co-${randomUUID()}@example.test`;
    const [{ id: workspaceId, owner_user_id: ownerUserId }] = await adminDataSource.manager.query<[{ id: string; owner_user_id: string }]>(
      `SELECT id, owner_user_id FROM core.manager_workspace WHERE organisation_id = $1`,
      [organisation.id],
    );
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId, userId: ownerUserId, role: '' }, async (manager) => {
      const role = await manager.findOneOrFail(Role, { where: { organisationId: organisation.id, key: 'org_admin' } });
      const userResult = await manager.insert(User, {
        organisationId: organisation.id,
        email,
        passwordHash: await passwordHashing.hash(password),
        firstName: 'Co',
        lastName: 'Manager',
        status: UserStatus.ACTIVE,
      });
      const userId = userResult.identifiers[0]!.id as string;
      await manager.insert(UserRole, { userId, roleId: role.id, organisationId: organisation.id });
      await insertMembership(manager, organisation.id, userId, workspaceId);
      await manager.insert(ManagerProfile, { organisationId: organisation.id, userId, type: ManagerType.INTERNAL, workspaceId });
    });
    return { email };
  }

  /** Accounts minted by this suite's own seeds: `staff-…` sign into the staff app like the real mobile client; `admin-…` (canonical `org_admin`) into the console. */
  async function login(email: string): Promise<string> {
    return factory.login({ kind: email.startsWith('staff-') ? 'staff' : 'org_admin', email, password }, {});
  }

  async function seedJobRole(organisation: Organisation, createdBy: string, ratePence = 1200): Promise<JobRole> {
    const [{ id: workspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(
      `SELECT id FROM core.manager_workspace WHERE organisation_id = $1`,
      [organisation.id],
    );
    return tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId, userId: createdBy, role: '' },
      (manager) =>
        manager.save(JobRole, { organisationId: organisation.id, name: `Role-${randomUUID()}`, defaultRatePence: ratePence, workspaceId, createdBy }),
    );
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
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: passwordHashing });
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  async function makeAndPublishShift(
    organisation: Organisation,
    venue: Venue,
    adminToken: string,
    opts: { requiredCount?: number; startsAt?: Date; endsAt?: Date } = {},
  ) {
    void organisation;
    // JobRole is privately owned per Manager now — created via `adminToken`'s
    // own POST (not `seedJobRole`'s throwaway seed context) so ownership
    // lines up with the caller creating the shift.
    const jobRoleRes = await request(app.getHttpServer())
      .post('/rest/v1/job-roles')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: `Role-${randomUUID()}`, defaultRatePence: 1200 });
    expect(jobRoleRes.status).toBe(201);
    const startsAt = opts.startsAt ?? new Date(Date.now() + 48 * 3600 * 1000);
    const endsAt = opts.endsAt ?? new Date(startsAt.getTime() + 8 * 3600 * 1000);

    const createRes = await request(app.getHttpServer())
      .post('/rest/v1/shifts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        venueId: venue.id,
        jobRoleId: jobRoleRes.body.id,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        requiredCount: opts.requiredCount ?? 1,
      });
    expect(createRes.status).toBe(201);

    const publishRes = await request(app.getHttpServer())
      .post(`/rest/v1/shifts/${createRes.body.id}/publish`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(publishRes.status).toBe(201);

    return createRes.body as { id: string };
  }

  const MANAGER_PERMS = [
    PermissionFlag.SCHEDULE_VIEW,
    PermissionFlag.SCHEDULE_CREATE,
    PermissionFlag.SCHEDULE_PUBLISH,
    PermissionFlag.OFFER_SEND,
    PermissionFlag.OFFER_CONFIRM,
  ];

  describe('existing shift headcount increase (sendBulk requiredCount)', () => {
    const bulk = (shiftId: string, token: string, body: object) =>
      request(app.getHttpServer()).post(`/rest/v1/shifts/${shiftId}/offers/bulk`).set('Authorization', `Bearer ${token}`).send(body);
    const shiftRow = async (shiftId: string) =>
      (await adminDataSource.query(`SELECT required_count, status FROM ${await businessTableOf(adminDataSource.manager, 'shift', shiftId)} WHERE id = $1`, [shiftId]))[0];

    it('serializes concurrent capacity changes without adding twice', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const shift = await makeAndPublishShift(own.organisation, own.venue, token);
      const staff = await seedStaff(own.organisation);
      const body = { staffProfileIds: [staff.staffProfileId], requiredCount: 2, expectedRequiredCount: 1 };
      const results = await Promise.all([bulk(shift.id, token, body), bulk(shift.id, token, body)]);
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => [400, 409].includes(r.status))).toHaveLength(1);
      expect((await shiftRow(shift.id)).required_count).toBe(2);
      const assignments = siblingTable(await businessTableOf(adminDataSource.manager, 'shift', shift.id), 'shift_assignment');
      const [{ n }] = await adminDataSource.query(`SELECT count(*)::int AS n FROM ${assignments} WHERE shift_id = $1`, [shift.id]);
      expect(n).toBe(1);
    });

    it('a stale expectedRequiredCount is a 409 and changes nothing', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const shift = await makeAndPublishShift(own.organisation, own.venue, token, { requiredCount: 2 });
      const staff = await seedStaff(own.organisation);
      expect((await bulk(shift.id, token, { staffProfileIds: [staff.staffProfileId], requiredCount: 3, expectedRequiredCount: 1 })).status).toBe(409);
      expect((await shiftRow(shift.id)).required_count).toBe(2);
    });

    it('a direct (manager-created) shift opens its pipeline for its owner only; another organisation gets 404', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const other = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const shift = await makeAndPublishShift(own.organisation, own.venue, token);
      const url = `/rest/v1/shifts/${shift.id}/pipeline`;
      expect((await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${token}`)).status).toBe(200);
      expect((await request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${await login(other.adminEmail)}`)).status).toBe(404);
    });

    it('rolls the headcount back when no staff can receive an offer', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const shift = await makeAndPublishShift(own.organisation, own.venue, token);
      expect((await bulk(shift.id, token, { staffProfileIds: [randomUUID()], requiredCount: 2, expectedRequiredCount: 1 })).status).toBe(409);
      expect((await shiftRow(shift.id)).required_count).toBe(1);
    });

    it('a second manager of the SAME workspace (not the creator) gets 404 on the resize and on the pipeline; nothing changes', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const shift = await makeAndPublishShift(own.organisation, own.venue, token);
      const staff = await seedStaff(own.organisation);
      const co = await seedCoManager(own.organisation);
      const coToken = await login(co.email);
      expect((await bulk(shift.id, coToken, { staffProfileIds: [staff.staffProfileId], requiredCount: 2, expectedRequiredCount: 1 })).status).toBe(404);
      expect((await request(app.getHttpServer()).get(`/rest/v1/shifts/${shift.id}/pipeline`).set('Authorization', `Bearer ${coToken}`)).status).toBe(404);
      expect((await shiftRow(shift.id)).required_count).toBe(1);
    });

    it('per-recipient windows on sendBulk must sit inside the shift: before its start or after its end is 400 and nothing is sent or extended', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const startsAt = new Date(Date.now() + 48 * 3600 * 1000);
      const endsAt = new Date(startsAt.getTime() + 8 * 3600 * 1000);
      const shift = await makeAndPublishShift(own.organisation, own.venue, token, { startsAt, endsAt });
      const staff = await seedStaff(own.organisation);
      const window = (from: Date, to: Date) => ({ staffProfileIds: [staff.staffProfileId], staffAssignments: [{ staffProfileId: staff.staffProfileId, startsAt: from.toISOString(), endsAt: to.toISOString() }] });
      expect((await bulk(shift.id, token, window(new Date(startsAt.getTime() - 3600_000), endsAt))).status).toBe(400);
      expect((await bulk(shift.id, token, window(startsAt, new Date(endsAt.getTime() + 3600_000)))).status).toBe(400);
      const table = await businessTableOf(adminDataSource.manager, 'shift', shift.id);
      const [row] = await adminDataSource.query(`SELECT starts_at, ends_at FROM ${table} WHERE id = $1`, [shift.id]);
      expect(new Date(row.starts_at).toISOString()).toBe(startsAt.toISOString());
      expect(new Date(row.ends_at).toISOString()).toBe(endsAt.toISOString());
      const [{ n }] = await adminDataSource.query(`SELECT count(*)::int AS n FROM ${siblingTable(table, 'shift_assignment')} WHERE shift_id = $1`, [shift.id]);
      expect(n).toBe(0);
      // Inside the shift is accepted.
      expect((await bulk(shift.id, token, window(new Date(startsAt.getTime() + 3600_000), endsAt))).status).toBe(201);
    });

    it('another organisation gets 404, a shrink or same count is 400, and replacement + headcount is 400', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const other = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const otherToken = await login(other.adminEmail);
      const shift = await makeAndPublishShift(own.organisation, own.venue, token, { requiredCount: 2 });
      const staff = await seedStaff(own.organisation);
      const body = { staffProfileIds: [staff.staffProfileId], requiredCount: 3, expectedRequiredCount: 2 };
      expect((await bulk(shift.id, otherToken, body)).status).toBe(404);
      expect((await bulk(shift.id, token, { ...body, requiredCount: 2 })).status).toBe(400);
      expect((await bulk(shift.id, token, { ...body, requiredCount: 1 })).status).toBe(400);
      expect((await bulk(shift.id, token, { ...body, mode: 'replacement' })).status).toBe(400);
      expect((await shiftRow(shift.id)).required_count).toBe(2);
    });

    it('a manager without schedule.create cannot resize (403) and nothing changes', async () => {
      const own = await seedOrg(MANAGER_PERMS.filter((p) => p !== PermissionFlag.SCHEDULE_CREATE));
      const token = await login(own.adminEmail);
      const staff = await seedStaff(own.organisation);
      // No schedule.create means no shift of their own either: any id is refused before it is read.
      expect((await bulk(randomUUID(), token, { staffProfileIds: [staff.staffProfileId], requiredCount: 2, expectedRequiredCount: 1 })).status).toBe(403);
    });
  });

  describe('create shift with offers — per-recipient windows', () => {
    it('stores each recipient window on the one new shift, and rejects duplicates and windows outside the shift', async () => {
      const own = await seedOrg(MANAGER_PERMS);
      const token = await login(own.adminEmail);
      const staffA = await seedStaff(own.organisation);
      const staffB = await seedStaff(own.organisation);
      const role = await request(app.getHttpServer()).post('/rest/v1/job-roles').set('Authorization', `Bearer ${token}`).send({ name: `Role-${randomUUID()}`, defaultRatePence: 1200 });
      expect(role.status).toBe(201);
      const start = new Date(Date.now() + 72 * 3600000);
      const end = new Date(start.getTime() + 8 * 3600000);
      const later = new Date(start.getTime() + 2 * 3600000);
      const base = { venueId: own.venue.id, jobRoleId: role.body.id, startsAt: start.toISOString(), endsAt: end.toISOString() };
      const send = (payload: object) => request(app.getHttpServer()).post('/rest/v1/shifts/with-offers').set('Authorization', `Bearer ${token}`).send(payload);

      expect((await send({ ...base, staffProfileIds: [staffA.staffProfileId, staffA.staffProfileId] })).status).toBe(400);
      const outside = new Date(end.getTime() + 3600000).toISOString();
      expect((await send({ ...base, staffProfileIds: [staffA.staffProfileId], staffAssignments: [{ staffProfileId: staffA.staffProfileId, startsAt: start.toISOString(), endsAt: outside }] })).status).toBe(400);
      expect((await send({ ...base, staffProfileIds: [staffA.staffProfileId], staffAssignments: [{ staffProfileId: staffA.staffProfileId, startsAt: new Date(start.getTime() - 3600000).toISOString(), endsAt: end.toISOString() }] })).status).toBe(400);
      expect((await send({ ...base, staffProfileIds: [staffA.staffProfileId], staffAssignments: [{ staffProfileId: staffB.staffProfileId, startsAt: start.toISOString(), endsAt: end.toISOString() }] })).status).toBe(400);
      const [{ n: none }] = await adminDataSource.query(`SELECT count(*)::int AS n FROM ${businessTable(own.venue.workspaceId!, 'shift')} WHERE venue_id = $1`, [own.venue.id]);
      expect(none).toBe(0);

      const ok = await send({ ...base, staffProfileIds: [staffA.staffProfileId, staffB.staffProfileId], staffAssignments: [{ staffProfileId: staffB.staffProfileId, startsAt: later.toISOString(), endsAt: end.toISOString() }] });
      expect(ok.status).toBe(201);
      expect(ok.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
      const rows = await adminDataSource.query(
        `SELECT staff_profile_id, lower(period) AS start FROM ${businessTable(own.venue.workspaceId!, 'shift_assignment')} WHERE shift_id = $1`,
        [ok.body.shiftId],
      );
      expect(rows).toHaveLength(2);
      const b = rows.find((r: { staff_profile_id: string }) => r.staff_profile_id === staffB.staffProfileId);
      expect(new Date(b.start).toISOString()).toBe(later.toISOString());
    });
  });

  describe('two-step acceptance — staff accepting never confirms the shift', () => {
    it('staff accepting an offer moves it to staff_accepted, not manager_confirmed, and does not claim a seat', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });

      const accept = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/accept`)
        .set('Authorization', `Bearer ${staffToken}`);
      expect(accept.status).toBe(201);
      expect(accept.body.status).toBe('staff_accepted');

      const shiftAfter = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${shift.id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(shiftAfter.body.filledCount).toBe(0);
      expect(shiftAfter.body.status).not.toBe('fully_filled');
    });

    it('staff cannot confirm their own accepted offer — the endpoint requires OFFER_CONFIRM, which staff never has', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/accept`)
        .set('Authorization', `Bearer ${staffToken}`);

      const confirmAttempt = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/confirm`)
        .set('Authorization', `Bearer ${staffToken}`);
      expect(confirmAttempt.status).toBe(403);
    });

    it('a manager cannot confirm an offer that is still pending (staff has not accepted yet)', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });

      const confirmAttempt = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/confirm`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirmAttempt.status).toBe(409);
    });

    it('manager confirm completes the flow: shift is filled only after MANAGER_CONFIRMED, not after STAFF_ACCEPTED', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/accept`)
        .set('Authorization', `Bearer ${staffToken}`);

      const confirm = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/confirm`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirm.status).toBe(201);
      expect(confirm.body.status).toBe('manager_confirmed');

      const shiftAfter = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${shift.id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(shiftAfter.body.filledCount).toBe(1);
      expect(shiftAfter.body.status).toBe('fully_filled');
    });

    it('manager reject after staff acceptance leaves the shift unfilled and the offer terminally rejected', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/accept`)
        .set('Authorization', `Bearer ${staffToken}`);

      const reject = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/reject`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Venue cancelled the shift' });
      expect(reject.status).toBe(201);
      expect(reject.body.status).toBe('manager_rejected');
      expect(reject.body.rejectionReason).toBe('Venue cancelled the shift');

      const shiftAfter = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${shift.id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(shiftAfter.body.filledCount).toBe(0);

      // Terminal — a second confirm/reject attempt must not succeed.
      const secondConfirm = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/confirm`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(secondConfirm.status).toBe(409);
    });
  });

  describe('race-safe confirm — the last-seat race', () => {
    it('two staff can both accept the same single-seat shift; exactly one manager-confirm succeeds, the loser gets a clean 409', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });

      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);

      const offerA = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffA.staffProfileId });
      const offerB = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffB.staffProfileId });

      const tokenA = await login(staffA.email);
      const tokenB = await login(staffB.email);

      // Both accept — staff-accept never checks capacity, so both succeed.
      const acceptA = await request(app.getHttpServer()).post(`/rest/v1/offers/${offerA.body.id}/accept`).set('Authorization', `Bearer ${tokenA}`);
      const acceptB = await request(app.getHttpServer()).post(`/rest/v1/offers/${offerB.body.id}/accept`).set('Authorization', `Bearer ${tokenB}`);
      expect(acceptA.status).toBe(201);
      expect(acceptB.status).toBe(201);

      // The manager races to confirm both — this is where capacity is actually claimed now.
      const [resA, resB] = await Promise.all([
        request(app.getHttpServer()).post(`/rest/v1/offers/${offerA.body.id}/confirm`).set('Authorization', `Bearer ${adminToken}`),
        request(app.getHttpServer()).post(`/rest/v1/offers/${offerB.body.id}/confirm`).set('Authorization', `Bearer ${adminToken}`),
      ]);

      const results = [resA, resB];
      const winners = results.filter((r) => r.status === 201 || r.status === 200);
      const losers = results.filter((r) => r.status === 409);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]!.body.message).toMatch(/SHIFT_FULL/);

      const finalShift = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${shift.id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(finalShift.body.status).toBe('fully_filled');
      expect(finalShift.body.filledCount).toBe(1);
    });
  });

  describe('duplicate concurrent requests on the SAME offer — double-tap / network-retry safety', () => {
    it('two simultaneous confirms of the same offer: exactly one succeeds, the loser gets 409, and filled_count increments only once', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 3 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`);

      // The same manager double-clicks Confirm — two requests racing for the SAME offer.
      const [res1, res2] = await Promise.all([
        request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/confirm`).set('Authorization', `Bearer ${adminToken}`),
        request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/confirm`).set('Authorization', `Bearer ${adminToken}`),
      ]);

      const statuses = [res1.status, res2.status].sort();
      expect(statuses).toEqual([201, 409]);
      const loser = res1.status === 409 ? res1 : res2;
      // Two valid messages depending on exact timing (see confirmOne's own
      // doc comment): if the loser's in-memory offer.status read happens
      // AFTER the winner's commit, assertTransition's generic
      // "Invalid transition" guard fires first, never reaching the atomic
      // UPDATE that produces the more specific message. Both are the same
      // correct security outcome — exactly one winner, the loser always
      // 409s, never a double-booking — the message text is timing-
      // dependent, not the behavior itself.
      expect(loser.body.message).toMatch(/already confirmed|no longer awaiting confirmation|invalid transition/i);

      // The critical assertion: filled_count must reflect exactly ONE real
      // confirmation, not two — this is the bug a missing atomic guard on
      // the offer's own status transition would otherwise allow (see
      // confirmOne's doc comment in offer.service.ts).
      const finalShift = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${shift.id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(finalShift.body.filledCount).toBe(1);
      expect(finalShift.body.status).toBe('partially_filled');
    });

    it('two simultaneous accepts of the same offer: exactly one succeeds, the loser gets 409', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });

      // Staff double-taps Accept — two requests racing for the SAME offer.
      const [res1, res2] = await Promise.all([
        request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`),
        request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`),
      ]);

      const statuses = [res1.status, res2.status].sort();
      expect(statuses).toEqual([201, 409]);
    });
  });

  describe('double-booking guard (GiST exclusion constraint)', () => {
    it('confirming an offer that overlaps an already-confirmed shift is rejected with 409, not a raw DB error', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const start1 = new Date(Date.now() + 72 * 3600 * 1000);
      const end1 = new Date(start1.getTime() + 8 * 3600 * 1000);
      const start2 = new Date(start1.getTime() + 4 * 3600 * 1000); // overlaps shift1
      const end2 = new Date(start2.getTime() + 8 * 3600 * 1000);

      const shift1 = await makeAndPublishShift(organisation, venue, adminToken, { startsAt: start1, endsAt: end1, requiredCount: 2 });
      const shift2 = await makeAndPublishShift(organisation, venue, adminToken, { startsAt: start2, endsAt: end2, requiredCount: 2 });

      const offer1 = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift1.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      const offer2 = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift2.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });

      // Staff can accept both overlapping offers — staff-accept doesn't check overlap either.
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offer1.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offer2.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`);

      const confirm1 = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer1.body.id}/confirm`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirm1.status).toBe(201);

      const confirm2 = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer2.body.id}/confirm`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirm2.status).toBe(409);
      expect(confirm2.body.message).not.toMatch(/ExclusionViolation|duplicate key|SQLSTATE/i);
    });
  });

  describe('cross-tenant isolation — 404, not 403', () => {
    it("org B cannot view org A's shift", async () => {
      const orgA = await seedOrg(MANAGER_PERMS);
      const orgB = await seedOrg([PermissionFlag.SCHEDULE_VIEW]);
      const tokenA = await login(orgA.adminEmail);
      const tokenB = await login(orgB.adminEmail);

      const shift = await makeAndPublishShift(orgA.organisation, orgA.venue, tokenA);

      const res = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${shift.id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(404);
    });

    it("org B cannot send an offer against org A's shift", async () => {
      const orgA = await seedOrg(MANAGER_PERMS);
      const orgB = await seedOrg([PermissionFlag.OFFER_SEND]);
      const tokenA = await login(orgA.adminEmail);
      const tokenB = await login(orgB.adminEmail);

      const shift = await makeAndPublishShift(orgA.organisation, orgA.venue, tokenA);
      const staffB = await seedStaff(orgB.organisation);

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ staffProfileId: staffB.staffProfileId });
      expect(res.status).toBe(404);
    });

    it("org B cannot confirm org A's staff-accepted offer", async () => {
      const orgA = await seedOrg(MANAGER_PERMS);
      const orgB = await seedOrg(MANAGER_PERMS);
      const tokenA = await login(orgA.adminEmail);
      const tokenB = await login(orgB.adminEmail);

      const shift = await makeAndPublishShift(orgA.organisation, orgA.venue, tokenA);
      const staffA = await seedStaff(orgA.organisation);
      const staffTokenA = await login(staffA.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ staffProfileId: staffA.staffProfileId });
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/accept`).set('Authorization', `Bearer ${staffTokenA}`);

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/confirm`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(404);
    });
  });

  describe('permission denial — 403', () => {
    it('a role without OFFER_SEND cannot send an offer', async () => {
      const org = await seedOrg([PermissionFlag.SCHEDULE_VIEW, PermissionFlag.SCHEDULE_CREATE, PermissionFlag.SCHEDULE_PUBLISH]);
      const adminToken = await login(org.adminEmail);
      const shift = await makeAndPublishShift(org.organisation, org.venue, adminToken);
      const staff = await seedStaff(org.organisation);

      // The admin here deliberately lacks OFFER_SEND.
      const res = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      expect(res.status).toBe(403);
    });

    it('a role without SCHEDULE_CREATE cannot create a shift', async () => {
      const org = await seedOrg([PermissionFlag.SCHEDULE_VIEW]);
      const token = await login(org.adminEmail);
      const jobRole = await seedJobRole(org.organisation, org.venue.createdBy!);

      const res = await request(app.getHttpServer())
        .post('/rest/v1/shifts')
        .set('Authorization', `Bearer ${token}`)
        .send({
          venueId: org.venue.id,
          jobRoleId: jobRole.id,
          startsAt: new Date(Date.now() + 3600 * 1000).toISOString(),
          endsAt: new Date(Date.now() + 7200 * 1000).toISOString(),
          requiredCount: 1,
        });
      expect(res.status).toBe(403);
    });

    it('a role without OFFER_CONFIRM cannot confirm a staff-accepted offer', async () => {
      const org = await seedOrg([
        PermissionFlag.SCHEDULE_VIEW,
        PermissionFlag.SCHEDULE_CREATE,
        PermissionFlag.SCHEDULE_PUBLISH,
        PermissionFlag.OFFER_SEND,
      ]);
      const adminToken = await login(org.adminEmail);
      const shift = await makeAndPublishShift(org.organisation, org.venue, adminToken);
      const staff = await seedStaff(org.organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`);

      // This admin role deliberately lacks OFFER_CONFIRM.
      const res = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/confirm`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(403);
    });
  });

  describe('state machine — invalid transitions are rejected, not silently accepted', () => {
    it('publishing an already-published shift returns 409, not 200', async () => {
      const org = await seedOrg(MANAGER_PERMS);
      const token = await login(org.adminEmail);
      const shift = await makeAndPublishShift(org.organisation, org.venue, token);

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/publish`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(409);
    });
  });

  // ===================================================================
  // DOM-01 — canonical staff eligibility
  // ===================================================================
  // Before this fix, `OfferService.sendOne` (the shared core of send(),
  // sendBulk(), and createShiftAndSend()) never checked
  // `StaffProfile.employmentStatus` at all — only `approveShiftRequest()`
  // and the replacement workflow's own separate pre-checks did. The exact
  // same staff fixture (account ACTIVE, employment SUSPENDED — a real,
  // reachable combination, since a manager can suspend employment status
  // independently of deactivating the account) could receive a direct
  // offer through send()/sendBulk()/createShiftAndSend() while being
  // correctly rejected everywhere else. These tests prove the drift is
  // closed: every path now consistently rejects the same fixture, via the
  // one canonical `assertStaffEligibleForOffer` (see that file's own doc
  // comment for the full DOM-01 writeup).
  describe('DOM-01 — canonical staff eligibility (employment status)', () => {
    async function suspendEmployment(organisation: Organisation, staffProfileId: string): Promise<void> {
      // staff_profile_update requires a non-venue Manager of the workspace; a random user would match zero rows, silently.
      const [{ id: workspaceId, owner_user_id: ownerUserId }] = await adminDataSource.manager.query<[{ id: string; owner_user_id: string }]>(
        `SELECT id, owner_user_id FROM core.manager_workspace WHERE organisation_id = $1`,
        [organisation.id],
      );
      await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId, userId: ownerUserId, role: '' },
        async (manager) => {
          const result = await manager.update(StaffProfile, staffProfileId, { employmentStatus: 'suspended' as never });
          expect(result.affected).toBe(1);
        },
      );
    }

    it('send() rejects a staff member whose employment status is SUSPENDED, even though their account is ACTIVE — this is the path that used to succeed incorrectly', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken);
      const staff = await seedStaff(organisation);
      await suspendEmployment(organisation, staff.staffProfileId);

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('not actively employed');
    });

    it('sendBulk() rejects the same suspended staff member as an isolated per-recipient failure — the active recipient in the same batch still succeeds', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 2 });
      const suspendedStaff = await seedStaff(organisation);
      const activeStaff = await seedStaff(organisation);
      await suspendEmployment(organisation, suspendedStaff.staffProfileId);

      const bulk = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers/bulk`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileIds: [suspendedStaff.staffProfileId, activeStaff.staffProfileId] });
      expect(bulk.status).toBe(201);

      const suspendedResult = bulk.body.results.find((r: { staffProfileId: string }) => r.staffProfileId === suspendedStaff.staffProfileId);
      const activeResult = bulk.body.results.find((r: { staffProfileId: string }) => r.staffProfileId === activeStaff.staffProfileId);
      expect(suspendedResult.ok).toBe(false);
      expect(suspendedResult.message).toContain('not actively employed');
      expect(activeResult.ok).toBe(true);
    });

    it('createShiftAndSend() also rejects a suspended staff member — this used to be the one path with no employment-status check at all', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const staff = await seedStaff(organisation);
      await suspendEmployment(organisation, staff.staffProfileId);

      const jobRoleRes = await request(app.getHttpServer())
        .post('/rest/v1/job-roles')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: `Role-${randomUUID()}`, defaultRatePence: 1200 });
      expect(jobRoleRes.status).toBe(201);
      const startsAt = new Date(Date.now() + 60 * 3600 * 1000);
      const endsAt = new Date(startsAt.getTime() + 8 * 3600 * 1000);

      const created = await request(app.getHttpServer())
        .post('/rest/v1/shifts/with-offers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          venueId: venue.id,
          jobRoleId: jobRoleRes.body.id,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          staffProfileIds: [staff.staffProfileId],
        });
      // Every recipient failed eligibility, so the whole action (including
      // the shift row) rolls back — see createShiftAndSend's own doc
      // comment. The 409 body still names the real reason, not a generic one.
      expect(created.status).toBe(409);
    });
  });

  describe('row-level security — the fail-closed guarantee', () => {
    it('a query with no tenant context bound returns zero rows for every new scheduling table', async () => {
      // search_path must still be bound (to a workspace schema, §84 C5) for these schema-less entities to resolve AT
      // ALL (HWS Part 2 removed coreDataSourceOptions' static default) — deliberately NOT binding
      // any rab.* GUC alongside it, so this isolates exactly what the test's name says: RLS itself
      // fails closed with no tenant context, as opposed to the table simply not resolving. Found
      // live: the unqualified entity query threw "relation does not exist" without this, a
      // different failure mode than the "zero rows" this test exists to prove.
      // §84 C5: these tables exist only in the workspace schemas, so search_path is bound to each READY one in turn.
      const schemas = (await readyBusinessTables(adminDataSource, 'shift')).map((t) => t.split('.')[0]!.replace(/"/g, ''));
      for (const schema of schemas) {
        await dataSource.transaction(async (manager) => {
          await manager.query(`SELECT set_config('search_path', $1, true)`, [schema]);
          await expect(manager.find(Shift)).resolves.toEqual([]);
          await expect(manager.find(ShiftAssignment)).resolves.toEqual([]);
          await expect(manager.find(JobOffer)).resolves.toEqual([]);
          await expect(manager.find(JobRole)).resolves.toEqual([]);
        });
      }
    });

    it('a query with no tenant context bound returns zero rows even when filtering on shift.address (new column, same table, no new policy needed)', async () => {
      for (const table of await readyBusinessTables(adminDataSource, 'shift')) {
        expect(await dataSource.manager.query(`SELECT id FROM ${table} WHERE address IS NOT NULL`)).toHaveLength(0);
      }
    });
  });

  describe('bulk offer batch — one unified architecture (batch of 1 or batch of N)', () => {
    it('sendBulk returns a shared batchId, sends N offers in one call, and confirmAll confirms only the staff_accepted ones in that batch', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 3 });
      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);
      const staffC = await seedStaff(organisation);

      const bulk = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers/bulk`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileIds: [staffA.staffProfileId, staffB.staffProfileId, staffC.staffProfileId] });
      expect(bulk.status).toBe(201);
      expect(bulk.body.batchId).toEqual(expect.any(String));
      expect(bulk.body.results).toHaveLength(3);
      expect(bulk.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);

      const batchId = bulk.body.batchId as string;
      const offerIdFor = (staffProfileId: string) =>
        bulk.body.results.find((r: { staffProfileId: string }) => r.staffProfileId === staffProfileId).offerId as string;

      const tokenA = await login(staffA.email);
      const tokenB = await login(staffB.email);
      // staffC deliberately never accepts — stays `pending`.
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offerIdFor(staffA.staffProfileId)}/accept`).set('Authorization', `Bearer ${tokenA}`);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offerIdFor(staffB.staffProfileId)}/accept`).set('Authorization', `Bearer ${tokenB}`);

      const confirmAll = await request(app.getHttpServer())
        .post(`/rest/v1/offers/batches/${batchId}/confirm-all`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirmAll.status).toBe(201);
      // Only the 2 staff_accepted offers were eligible — staffC's still-pending offer is untouched.
      expect(confirmAll.body.results).toHaveLength(2);
      expect(confirmAll.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);

      const batch = await request(app.getHttpServer())
        .get(`/rest/v1/offers/batches/${batchId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(batch.status).toBe(200);
      expect(batch.body.counts.manager_confirmed).toBe(2);
      expect(batch.body.counts.pending).toBe(1);
    });

    it('sendBulk isolates one recipient\'s failure — the other two still persist in the same batch', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 5 });
      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);
      const staffC = await seedStaff(organisation);

      // staffB already has an assignment on this shift — sendOne rejects it with a ConflictException.
      await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffB.staffProfileId });

      const bulk = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers/bulk`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileIds: [staffA.staffProfileId, staffB.staffProfileId, staffC.staffProfileId] });
      expect(bulk.status).toBe(201);

      const byStaff = (id: string) => bulk.body.results.find((r: { staffProfileId: string }) => r.staffProfileId === id);
      expect(byStaff(staffA.staffProfileId).ok).toBe(true);
      expect(byStaff(staffB.staffProfileId).ok).toBe(false);
      expect(byStaff(staffC.staffProfileId).ok).toBe(true);

      // The shared transaction must not have been aborted by staffB's failure —
      // staffA's and staffC's bulk offers actually persisted (the pre-seeded
      // single-send offer to staffB is a separate, earlier batch — filter to
      // this bulk call's own batchId to isolate what this test is proving).
      const offers = await request(app.getHttpServer())
        .get('/rest/v1/offers')
        .set('Authorization', `Bearer ${adminToken}`);
      const persistedForBatch = rowsOf<{ offerBatchId: string }>(offers.body).filter((o) => o.offerBatchId === bulk.body.batchId);
      expect(persistedForBatch).toHaveLength(2);
    });

    it('confirmAll processes each recipient independently — one losing the last-seat check does not roll back a batch-mate\'s successful confirm', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);

      const bulk = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers/bulk`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileIds: [staffA.staffProfileId, staffB.staffProfileId] });
      const batchId = bulk.body.batchId as string;
      const offerIdFor = (staffProfileId: string) =>
        bulk.body.results.find((r: { staffProfileId: string }) => r.staffProfileId === staffProfileId).offerId as string;

      const tokenA = await login(staffA.email);
      const tokenB = await login(staffB.email);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offerIdFor(staffA.staffProfileId)}/accept`).set('Authorization', `Bearer ${tokenA}`);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offerIdFor(staffB.staffProfileId)}/accept`).set('Authorization', `Bearer ${tokenB}`);

      const confirmAll = await request(app.getHttpServer())
        .post(`/rest/v1/offers/batches/${batchId}/confirm-all`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirmAll.status).toBe(201);

      const results = confirmAll.body.results as Array<{ ok: boolean; message?: string }>;
      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]!.message).toMatch(/SHIFT_FULL/);

      const finalShift = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${shift.id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(finalShift.body.filledCount).toBe(1);
      expect(finalShift.body.status).toBe('fully_filled');
    });

    it('a role with OFFER_SEND but not OFFER_CONFIRM gets 403 on confirm-all', async () => {
      const sendOnlyPerms = [PermissionFlag.SCHEDULE_VIEW, PermissionFlag.SCHEDULE_CREATE, PermissionFlag.SCHEDULE_PUBLISH, PermissionFlag.OFFER_SEND, PermissionFlag.OFFER_WITHDRAW];
      const org = await seedOrg(sendOnlyPerms);
      const token = await login(org.adminEmail);
      const shift = await makeAndPublishShift(org.organisation, org.venue, token, { requiredCount: 1 });
      const staff = await seedStaff(org.organisation);

      const bulk = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers/bulk`)
        .set('Authorization', `Bearer ${token}`)
        .send({ staffProfileIds: [staff.staffProfileId] });
      expect(bulk.status).toBe(201);

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/offers/batches/${bulk.body.batchId}/confirm-all`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
    });

    it("org B guessing org A's real batch id gets 404, not 403 or an empty-but-200 body", async () => {
      const orgA = await seedOrg(MANAGER_PERMS);
      const orgB = await seedOrg(MANAGER_PERMS);
      const tokenA = await login(orgA.adminEmail);
      const tokenB = await login(orgB.adminEmail);

      const shift = await makeAndPublishShift(orgA.organisation, orgA.venue, tokenA, { requiredCount: 1 });
      const staffA = await seedStaff(orgA.organisation);
      const bulk = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers/bulk`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ staffProfileIds: [staffA.staffProfileId] });

      const res = await request(app.getHttpServer())
        .get(`/rest/v1/offers/batches/${bulk.body.batchId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(404);
    });

    it('staff (OFFER_RESPOND only, no SCHEDULE_VIEW) gets 403 viewing a batch — batch/activity views are manager-only', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const bulk = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers/bulk`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileIds: [staff.staffProfileId] });

      const res = await request(app.getHttpServer())
        .get(`/rest/v1/offers/batches/${bulk.body.batchId}`)
        .set('Authorization', `Bearer ${staffToken}`);
      expect(res.status).toBe(403);
    });
  });

  describe('unified create-and-send — POST /shifts/with-offers (New Shift drawer)', () => {
    function shiftAndSendBody(venue: Venue, jobRole: JobRole, staffProfileIds: string[], overrides: Partial<{ startsAt: Date; endsAt: Date }> = {}) {
      // 52h default deliberately overlaps makeAndPublishShift's own default
      // window (48h-56h from now) — needed by the conflict-detection tests
      // below, which seed an earlier confirmed shift via that helper.
      const startsAt = overrides.startsAt ?? new Date(Date.now() + 52 * 3600 * 1000);
      const endsAt = overrides.endsAt ?? new Date(startsAt.getTime() + 8 * 3600 * 1000);
      return {
        venueId: venue.id,
        jobRoleId: jobRole.id,
        address: '123 Oxford Street, London W1D 2JE',
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        staffProfileIds,
      };
    }

    it('single staff: create-and-send end to end to CONFIRMED', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const jobRole = await seedJobRole(organisation, venue.createdBy!);
      const staff = await seedStaff(organisation);

      const created = await request(app.getHttpServer())
        .post('/rest/v1/shifts/with-offers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(shiftAndSendBody(venue, jobRole, [staff.staffProfileId]));
      expect(created.status).toBe(201);
      expect(created.body.results).toHaveLength(1);
      expect(created.body.results[0].ok).toBe(true);

      const shiftAfter = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${created.body.shiftId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(shiftAfter.body.status).toBe('offered');
      expect(shiftAfter.body.requiredCount).toBe(1);
      expect(shiftAfter.body.address).toBe('123 Oxford Street, London W1D 2JE');

      const staffToken = await login(staff.email);
      const offerId = created.body.results[0].offerId as string;
      const accept = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offerId}/accept`)
        .set('Authorization', `Bearer ${staffToken}`);
      expect(accept.status).toBe(201);

      const confirm = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offerId}/confirm`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirm.status).toBe(201);
      expect(confirm.body.status).toBe('manager_confirmed');

      const finalShift = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${created.body.shiftId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(finalShift.body.status).toBe('fully_filled');
      expect(finalShift.body.filledCount).toBe(1);
    });

    it('multi staff: create-and-send to 3, mixed accept/decline, confirmAll confirms only the accepted one', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const jobRole = await seedJobRole(organisation, venue.createdBy!);
      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);
      const staffC = await seedStaff(organisation);

      const created = await request(app.getHttpServer())
        .post('/rest/v1/shifts/with-offers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ ...shiftAndSendBody(venue, jobRole, [staffA.staffProfileId, staffB.staffProfileId, staffC.staffProfileId]), requiredCount: 5 });
      expect(created.status).toBe(201);
      expect(created.body.results).toHaveLength(3);
      expect(created.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);

      const shiftAfter = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${created.body.shiftId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(shiftAfter.body.requiredCount).toBe(5);

      const offerIdFor = (staffProfileId: string) =>
        created.body.results.find((r: { staffProfileId: string }) => r.staffProfileId === staffProfileId).offerId as string;

      const tokenA = await login(staffA.email);
      const tokenB = await login(staffB.email);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offerIdFor(staffA.staffProfileId)}/accept`).set('Authorization', `Bearer ${tokenA}`);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offerIdFor(staffB.staffProfileId)}/decline`).set('Authorization', `Bearer ${tokenB}`).send({});
      // staffC deliberately never responds — stays `pending`.

      const confirmAll = await request(app.getHttpServer())
        .post(`/rest/v1/offers/batches/${created.body.batchId}/confirm-all`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(confirmAll.status).toBe(201);
      expect(confirmAll.body.results).toHaveLength(1);
      expect(confirmAll.body.results[0].ok).toBe(true);

      const batch = await request(app.getHttpServer())
        .get(`/rest/v1/offers/batches/${created.body.batchId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(batch.body.counts.manager_confirmed).toBe(1);
      expect(batch.body.counts.declined).toBe(1);
      expect(batch.body.counts.pending).toBe(1);
    });

    it('a staff member with a pre-existing confirmed overlapping shift is skipped with a clear message, the other recipient still succeeds', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const jobRole = await seedJobRole(organisation, venue.createdBy!);
      const conflictedStaff = await seedStaff(organisation);
      const cleanStaff = await seedStaff(organisation);

      // Give conflictedStaff an existing CONFIRMED shift first, via the old flow.
      const earlierShift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const earlierOffer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${earlierShift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: conflictedStaff.staffProfileId });
      const conflictedToken = await login(conflictedStaff.email);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${earlierOffer.body.id}/accept`).set('Authorization', `Bearer ${conflictedToken}`);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${earlierOffer.body.id}/confirm`).set('Authorization', `Bearer ${adminToken}`);

      // New shift's time window deliberately overlaps earlierShift's default window.
      const created = await request(app.getHttpServer())
        .post('/rest/v1/shifts/with-offers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(shiftAndSendBody(venue, jobRole, [conflictedStaff.staffProfileId, cleanStaff.staffProfileId]));
      expect(created.status).toBe(201);

      const byStaff = (id: string) => created.body.results.find((r: { staffProfileId: string }) => r.staffProfileId === id);
      expect(byStaff(conflictedStaff.staffProfileId).ok).toBe(false);
      expect(byStaff(conflictedStaff.staffProfileId).message).toMatch(/already has a confirmed shift/);
      expect(byStaff(cleanStaff.staffProfileId).ok).toBe(true);

      // requiredCount corrected down to the 1 recipient who actually got an offer.
      const shiftAfter = await request(app.getHttpServer())
        .get(`/rest/v1/shifts/${created.body.shiftId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(shiftAfter.body.requiredCount).toBe(1);
    });

    it('every recipient failing rolls back the whole action — no dangling shift row is left behind', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const jobRole = await seedJobRole(organisation, venue.createdBy!);
      const staff = await seedStaff(organisation);

      const earlierShift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const earlierOffer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${earlierShift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      const staffToken = await login(staff.email);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${earlierOffer.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${earlierOffer.body.id}/confirm`).set('Authorization', `Bearer ${adminToken}`);

      // §84 C5: the organisation's shifts live only in its workspace schema (the core copy is gone), so they are counted there.
      const countShifts = async (): Promise<number> =>
        (await adminDataSource.manager.query<[{ n: number }]>(
          `SELECT count(*)::int AS n FROM ${businessTable(venue.workspaceId!, 'shift')} WHERE organisation_id = $1`,
          [organisation.id],
        ))[0].n;
      const before = await countShifts();
      expect(before).toBeGreaterThan(0);

      const created = await request(app.getHttpServer())
        .post('/rest/v1/shifts/with-offers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(shiftAndSendBody(venue, jobRole, [staff.staffProfileId]));
      expect(created.status).toBe(409);

      expect(await countShifts()).toBe(before);
    });

    // SF-3: create-and-send inserts the shift through the same SchedulingService path as POST /shifts — job-role scope
    // (404, never 403), archived venue / job role refused (409), and the shift.created audit row.
    describe('SF-3 — same scope, archive and audit rules as POST /shifts', () => {
      async function shiftCount(venue: Venue): Promise<number> {
        const [{ n }] = await adminDataSource.manager.query<[{ n: number }]>(
          `SELECT count(*)::int AS n FROM ${businessTable(venue.workspaceId!, 'shift')} WHERE venue_id = $1`,
          [venue.id],
        );
        return n;
      }

      async function userIdOf(email: string): Promise<string> {
        const [{ id }] = await adminDataSource.manager.query<[{ id: string }]>(`SELECT id FROM core."user" WHERE email = $1`, [email]);
        return id;
      }

      it("a job role outside the caller's scope (RLS-visible, created by someone else) → 404, and no shift or offer is created", async () => {
        const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
        const adminToken = await login(adminEmail);
        const staff = await seedStaff(organisation);
        // Same organisation and workspace (so RLS shows it), but not the caller's own role: assertJobRoleOwned's rule.
        const foreignRole = await seedJobRole(organisation, await userIdOf(staff.email));
        const before = await shiftCount(venue);

        const res = await request(app.getHttpServer())
          .post('/rest/v1/shifts/with-offers')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(shiftAndSendBody(venue, foreignRole, [staff.staffProfileId]));

        expect(res.status).toBe(404);
        expect(res.body.message).toBe('Job role not found.');
        expect(await shiftCount(venue)).toBe(before);
        const [{ n: offers }] = await adminDataSource.manager.query<[{ n: number }]>(
          `SELECT count(*)::int AS n FROM ${businessTable(venue.workspaceId!, 'job_offer')} WHERE staff_profile_id = $1`,
          [staff.staffProfileId],
        );
        expect(offers).toBe(0);
        // Same answer as the normal create path for the same role.
        const plain = await request(app.getHttpServer())
          .post('/rest/v1/shifts')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ venueId: venue.id, jobRoleId: foreignRole.id, startsAt: new Date(Date.now() + 52 * 3600 * 1000).toISOString(), endsAt: new Date(Date.now() + 60 * 3600 * 1000).toISOString(), requiredCount: 1 });
        expect(plain.status).toBe(404);
      });

      it('a role with offer.send but not schedule.create → 403, and no shift is created (owner decision batch 13)', async () => {
        const { organisation, adminEmail, venue } = await seedOrg([PermissionFlag.SCHEDULE_VIEW, PermissionFlag.OFFER_SEND, PermissionFlag.OFFER_CONFIRM]);
        const adminToken = await login(adminEmail);
        const jobRole = await seedJobRole(organisation, venue.createdBy!);
        const staff = await seedStaff(organisation);
        const before = await shiftCount(venue);

        const res = await request(app.getHttpServer())
          .post('/rest/v1/shifts/with-offers')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(shiftAndSendBody(venue, jobRole, [staff.staffProfileId]));

        expect(res.status).toBe(403);
        expect(await shiftCount(venue)).toBe(before);
      });

      it('an archived job role → 409 JOB_ROLE_ARCHIVED, and no shift is created', async () => {
        const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
        const adminToken = await login(adminEmail);
        const jobRole = await seedJobRole(organisation, venue.createdBy!);
        const staff = await seedStaff(organisation);
        await adminDataSource.manager.query(
          `UPDATE ${businessTable(venue.workspaceId!, 'job_role')} SET archived_at = now(), archived_by = created_by WHERE id = $1`,
          [jobRole.id],
        );
        const before = await shiftCount(venue);

        const res = await request(app.getHttpServer())
          .post('/rest/v1/shifts/with-offers')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(shiftAndSendBody(venue, jobRole, [staff.staffProfileId]));

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('JOB_ROLE_ARCHIVED');
        expect(await shiftCount(venue)).toBe(before);
      });

      it('an archived venue → 409 VENUE_ARCHIVED, and no shift is created', async () => {
        const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
        const adminToken = await login(adminEmail);
        const jobRole = await seedJobRole(organisation, venue.createdBy!);
        const staff = await seedStaff(organisation);
        await adminDataSource.manager.query(
          `UPDATE ${businessTable(venue.workspaceId!, 'venue')} SET status = 'archived', archived_at = now(), archived_by = created_by WHERE id = $1`,
          [venue.id],
        );
        const before = await shiftCount(venue);

        const res = await request(app.getHttpServer())
          .post('/rest/v1/shifts/with-offers')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(shiftAndSendBody(venue, jobRole, [staff.staffProfileId]));

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('VENUE_ARCHIVED');
        expect(await shiftCount(venue)).toBe(before);
      });

      it('a successful create-and-send writes exactly one shift.created audit row for the new shift', async () => {
        const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
        const adminToken = await login(adminEmail);
        const jobRole = await seedJobRole(organisation, venue.createdBy!);
        const staff = await seedStaff(organisation);

        const res = await request(app.getHttpServer())
          .post('/rest/v1/shifts/with-offers')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(shiftAndSendBody(venue, jobRole, [staff.staffProfileId]));
        expect(res.status).toBe(201);

        const audit = await adminDataSource.manager.query<Array<{ actor_user_id: string; metadata: Record<string, unknown> }>>(
          `SELECT actor_user_id, metadata FROM core.audit_log WHERE action = 'shift.created' AND entity_type = 'shift' AND entity_id = $1`,
          [res.body.shiftId],
        );
        expect(audit).toHaveLength(1);
        expect(audit[0]!.actor_user_id).toBe(venue.createdBy);
        expect(audit[0]!.metadata).toMatchObject({ status: 'open', requiredCount: 1 });
        expect(JSON.stringify(audit[0]!.metadata)).not.toMatch(/pence|rate/i);
      });
    });

    it('a role without OFFER_SEND cannot use the unified create-and-send endpoint', async () => {
      const { organisation, adminEmail, venue } = await seedOrg([PermissionFlag.SCHEDULE_VIEW]);
      const adminToken = await login(adminEmail);
      const jobRole = await seedJobRole(organisation, venue.createdBy!);
      const staff = await seedStaff(organisation);

      const res = await request(app.getHttpServer())
        .post('/rest/v1/shifts/with-offers')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(shiftAndSendBody(venue, jobRole, [staff.staffProfileId]));
      expect(res.status).toBe(403);
    });
  });

  describe('activity log — every offer transition writes audit_log + notification rows', () => {
    const AUDIT_MANAGER_PERMS = [...MANAGER_PERMS, PermissionFlag.AUDIT_VIEW];

    it('sending and confirming an offer produces audit_log rows (entity_type=offer) and a notification for the counterpart party', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(AUDIT_MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/accept`).set('Authorization', `Bearer ${staffToken}`);
      await request(app.getHttpServer()).post(`/rest/v1/offers/${offer.body.id}/confirm`).set('Authorization', `Bearer ${adminToken}`);

      const auditRows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) => manager.find(AuditLog, { where: { entityType: 'offer', entityId: offer.body.id } }),
      );
      const actions = auditRows.map((r) => r.action);
      expect(actions).toEqual(expect.arrayContaining(['offer.sent', 'offer.accepted', 'offer.confirmed']));

      // GET /audit-logs (the endpoint TimelinePanel.tsx/AuditLog.tsx were built against) is actor-scoped
      // for a non-platform-admin caller (see audit-log-abuse-cases.integration.spec.ts) — adminToken here
      // is an ordinary manager account (seedOrg never claims platform admin), so it sees its own actions
      // (offer.sent, offer.confirmed) but not staff's own offer.accepted, even though all three rows
      // genuinely exist (asserted directly against the table above).
      const auditApi = await request(app.getHttpServer())
        .get('/rest/v1/audit-logs')
        .query({ entityType: 'offer', entityId: offer.body.id })
        .set('Authorization', `Bearer ${adminToken}`);
      expect(auditApi.status).toBe(200);
      const apiActions = auditApi.body.items.map((i: { action: string }) => i.action);
      expect(apiActions).toEqual(expect.arrayContaining(['offer.sent', 'offer.confirmed']));
      expect(apiActions).not.toContain('offer.accepted');

      // staff_profile is read as the workspace owner (a Manager of that workspace); a random user cannot see another user's Staff row.
      const [{ id: sanityWorkspaceId2, owner_user_id: sanityOwner2 }] = await adminDataSource.manager.query<[{ id: string; owner_user_id: string }]>(
        `SELECT id, owner_user_id FROM core.manager_workspace WHERE organisation_id = $1`,
        [organisation.id],
      );
      const staffUserRow = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: sanityWorkspaceId2, userId: sanityOwner2, role: '' },
        (manager) => manager.findOneByOrFail(StaffProfile, { id: staff.staffProfileId }),
      );
      const staffNotifications = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) => manager.find(Notification, { where: { userId: staffUserRow.userId, relatedEntityId: offer.body.id } }),
      );
      expect(staffNotifications.some((n) => n.type === 'offer_confirmed')).toBe(true);
    });

    it("org B guessing org A's real offer id on GET /audit-logs gets 404-equivalent — an empty items array, never org A's rows", async () => {
      const orgA = await seedOrg(AUDIT_MANAGER_PERMS);
      const orgB = await seedOrg(AUDIT_MANAGER_PERMS);
      const tokenA = await login(orgA.adminEmail);
      const tokenB = await login(orgB.adminEmail);

      const shift = await makeAndPublishShift(orgA.organisation, orgA.venue, tokenA, { requiredCount: 1 });
      const staffA = await seedStaff(orgA.organisation);
      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ staffProfileId: staffA.staffProfileId });

      const res = await request(app.getHttpServer())
        .get('/rest/v1/audit-logs')
        .query({ entityType: 'offer', entityId: offer.body.id })
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([]);
    });

    it('a role without AUDIT_VIEW gets 403 on GET /audit-logs', async () => {
      const org = await seedOrg(MANAGER_PERMS); // deliberately no AUDIT_VIEW
      const token = await login(org.adminEmail);

      const res = await request(app.getHttpServer())
        .get('/rest/v1/audit-logs')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
    });
  });

  describe('in-app notifications', () => {
    it('a user cannot mark another user\'s notification read — 404, not a silent no-op or a cross-user update', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);
      const tokenB = await login(staffB.email);

      // Send staffA an offer — this creates exactly one notification for staffA.
      await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffA.staffProfileId });

      const [{ id: sanityWorkspaceId3, owner_user_id: sanityOwner3 }] = await adminDataSource.manager.query<[{ id: string; owner_user_id: string }]>(
        `SELECT id, owner_user_id FROM core.manager_workspace WHERE organisation_id = $1`,
        [organisation.id],
      );
      const staffAUserRow = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: sanityWorkspaceId3, userId: sanityOwner3, role: '' },
        (manager) => manager.findOneByOrFail(StaffProfile, { id: staffA.staffProfileId }),
      );
      const notifications = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) => manager.find(Notification, { where: { userId: staffAUserRow.userId } }),
      );
      expect(notifications.length).toBeGreaterThan(0);
      const staffANotificationId = notifications[0]!.id;

      // staffB (a different user in the same org) tries to mark staffA's notification read.
      const res = await request(app.getHttpServer())
        .post(`/rest/v1/notifications/${staffANotificationId}/read`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(404);

      const stillUnread = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' },
        (manager) => manager.findOneByOrFail(Notification, { id: staffANotificationId }),
      );
      expect(stillUnread.readAt).toBeFalsy();
    });

    it("a user can list and mark their own notifications read, and unread-count reflects it", async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staff = await seedStaff(organisation);
      const staffToken = await login(staff.email);

      await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staff.staffProfileId });

      const before = await request(app.getHttpServer())
        .get('/rest/v1/notifications/unread-count')
        .set('Authorization', `Bearer ${staffToken}`);
      expect(before.body.count).toBeGreaterThan(0);

      const list = await request(app.getHttpServer())
        .get('/rest/v1/notifications')
        .set('Authorization', `Bearer ${staffToken}`);
      expect(list.status).toBe(200);
      expect(list.body.length).toBeGreaterThan(0);

      const markAll = await request(app.getHttpServer())
        .post('/rest/v1/notifications/read-all')
        .set('Authorization', `Bearer ${staffToken}`);
      expect(markAll.status).toBe(204);

      const after = await request(app.getHttpServer())
        .get('/rest/v1/notifications/unread-count')
        .set('Authorization', `Bearer ${staffToken}`);
      expect(after.body.count).toBe(0);
    });
  });

  describe('GET /offers/mine — content isolation (mobile Staff Auth Foundation increment)', () => {
    it("staff A's /offers/mine never contains staff B's offer, and vice versa", async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shiftA = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const shiftB = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);

      const offerA = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shiftA.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffA.staffProfileId });
      const offerB = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shiftB.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffB.staffProfileId });

      const tokenA = await login(staffA.email);
      const tokenB = await login(staffB.email);

      const mineA = await request(app.getHttpServer())
        .get('/rest/v1/offers/mine')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(mineA.status).toBe(200);
      expect(mineA.body).toHaveLength(1);
      expect(mineA.body[0].id).toBe(offerA.body.id);
      expect(mineA.body.map((o: { id: string }) => o.id)).not.toContain(offerB.body.id);

      const mineB = await request(app.getHttpServer())
        .get('/rest/v1/offers/mine')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(mineB.status).toBe(200);
      expect(mineB.body).toHaveLength(1);
      expect(mineB.body[0].id).toBe(offerB.body.id);
      expect(mineB.body.map((o: { id: string }) => o.id)).not.toContain(offerA.body.id);
    });

    it('a staff member with zero offers sent gets an empty array, never another staff member\'s data', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staffWithOffer = await seedStaff(organisation);
      const staffWithNone = await seedStaff(organisation);

      await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffWithOffer.staffProfileId });

      const tokenNone = await login(staffWithNone.email);
      const mine = await request(app.getHttpServer())
        .get('/rest/v1/offers/mine')
        .set('Authorization', `Bearer ${tokenNone}`);
      expect(mine.status).toBe(200);
      expect(mine.body).toEqual([]);
    });

    it('staff B accepting/declining staff A\'s offer id by guessing it gets a 404, not a state change', async () => {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { requiredCount: 1 });
      const staffA = await seedStaff(organisation);
      const staffB = await seedStaff(organisation);

      const offer = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shift.id}/offers`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ staffProfileId: staffA.staffProfileId });

      const tokenB = await login(staffB.email);

      const acceptAttempt = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/accept`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(acceptAttempt.status).toBe(404);

      const declineAttempt = await request(app.getHttpServer())
        .post(`/rest/v1/offers/${offer.body.id}/decline`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reason: 'not mine' });
      expect(declineAttempt.status).toBe(404);

      const [{ id: sanityWorkspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(
        `SELECT id FROM core.manager_workspace WHERE organisation_id = $1`,
        [organisation.id],
      );
      const offerAfter = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: sanityWorkspaceId, userId: randomUUID(), role: '' },
        (manager) => manager.findOneByOrFail(JobOffer, { id: offer.body.id }),
      );
      expect(offerAfter.status).toBe('pending');
    });
  });

  /**
   * Declared weekday availability (staff_profile.available_days) at the offer dispatch boundary. Advisory: a conflict
   * returns 409 STAFF_AVAILABILITY_CONFLICT with nothing created; "Send anyway" re-sends with the exact London dates
   * acknowledged and goes through the unchanged offer path (permissions, eligibility, duplicate guard).
   */
  describe('staff availability warning — declared weekdays at dispatch', () => {
    const TUE_SUN = ['Tuesday', 'Sunday'];
    const LONDON_WEEKDAY = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

    /** A daytime window on the next London `weekday` at least 3 days out (10:00–16:00 UTC = 10/11:00 London either side of BST). */
    function nextWeekday(weekday: string, weeksAhead = 0): { startsAt: Date; endsAt: Date; date: string } {
      const d = new Date(Date.now() + 3 * 24 * 3600 * 1000);
      d.setUTCHours(10, 0, 0, 0);
      while (new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long' }).format(d) !== weekday) d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCDate(d.getUTCDate() + 7 * weeksAhead);
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(d);
      return { startsAt: d, endsAt: new Date(d.getTime() + 6 * 3600 * 1000), date };
    }

    async function setAvailability(staffProfileId: string, days: string[] | null) {
      await adminDataSource.manager.query(`UPDATE ${await businessTableOf(adminDataSource.manager, 'staff_profile', staffProfileId)} SET available_days = $2 WHERE id = $1`, [staffProfileId, days]);
    }

    async function offerCount(shiftId: string): Promise<number> {
      const shift = await businessTableOf(adminDataSource.manager, 'shift', shiftId);
      const [row] = await adminDataSource.manager.query(
        `SELECT count(*)::int AS n FROM ${siblingTable(shift, 'job_offer')} o JOIN ${siblingTable(shift, 'shift_assignment')} sa ON sa.id = o.shift_assignment_id WHERE sa.shift_id = $1`,
        [shiftId],
      );
      return row.n;
    }

    async function setup(days: string[] | null = TUE_SUN) {
      const { organisation, adminEmail, venue } = await seedOrg(MANAGER_PERMS);
      const adminToken = await login(adminEmail);
      const staff = await seedStaff(organisation);
      await setAvailability(staff.staffProfileId, days);
      return { organisation, venue, adminToken, staff };
    }

    const send = (token: string, shiftId: string, body: object) =>
      request(app.getHttpServer()).post(`/rest/v1/shifts/${shiftId}/offers`).set('Authorization', `Bearer ${token}`).send(body);

    it('Tuesday and Sunday shifts are dispatched without a warning for Tuesday/Sunday staff', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      for (const day of ['Tuesday', 'Sunday']) {
        const shift = await makeAndPublishShift(organisation, venue, adminToken, nextWeekday(day));
        const res = await send(adminToken, shift.id, { staffProfileId: staff.staffProfileId });
        expect(res.status).toBe(201);
      }
    });

    it('a Monday shift returns STAFF_AVAILABILITY_CONFLICT with the day and available days, and dispatches nothing (Cancel)', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      const monday = nextWeekday('Monday');
      const shift = await makeAndPublishShift(organisation, venue, adminToken, monday);
      const res = await send(adminToken, shift.id, { staffProfileId: staff.staffProfileId });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('STAFF_AVAILABILITY_CONFLICT');
      expect(res.body.message).toBe('Staff Member has marked themselves as unavailable on Monday. Available days: Tuesday and Sunday.');
      expect(res.body.totalRecipients).toBe(1);
      expect(res.body.conflicts).toEqual([
        { staffProfileId: staff.staffProfileId, staffName: 'Staff Member', availableDays: TUE_SUN, conflictDates: [{ date: monday.date, weekday: 'Monday' }] },
      ]);
      expect(await offerCount(shift.id)).toBe(0);
    });

    it('Send anyway with the acknowledged date dispatches exactly one offer through the normal flow and audits it', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      const monday = nextWeekday('Monday');
      const shift = await makeAndPublishShift(organisation, venue, adminToken, monday);
      const res = await send(adminToken, shift.id, {
        staffProfileId: staff.staffProfileId,
        acknowledgedAvailabilityConflicts: [{ staffProfileId: staff.staffProfileId, dates: [monday.date] }],
      });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('pending');
      expect(await offerCount(shift.id)).toBe(1);
      const audit = await adminDataSource.manager.query(
        `SELECT metadata FROM core.audit_log WHERE action = 'offer.availability_conflict_acknowledged' AND entity_id = $1`,
        [res.body.id],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].metadata).toMatchObject({ shiftId: shift.id, staffProfileId: staff.staffProfileId, dates: [monday.date], weekdays: ['Monday'] });
    });

    it('an acknowledgement for different dates does not cover the shift (dates moved → recomputed, warned again)', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      const thisMonday = nextWeekday('Monday');
      const nextMonday = nextWeekday('Monday', 1);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, nextMonday);
      const res = await send(adminToken, shift.id, {
        staffProfileId: staff.staffProfileId,
        acknowledgedAvailabilityConflicts: [{ staffProfileId: staff.staffProfileId, dates: [thisMonday.date] }],
      });
      expect(res.status).toBe(409);
      expect(res.body.conflicts[0].conflictDates).toEqual([{ date: nextMonday.date, weekday: 'Monday' }]);
      expect(await offerCount(shift.id)).toBe(0);
    });

    it('unknown availability (never provided, or cleared to []) is never treated as unavailable', async () => {
      for (const days of [null, []]) {
        const { organisation, venue, adminToken, staff } = await setup(days);
        const shift = await makeAndPublishShift(organisation, venue, adminToken, nextWeekday('Monday'));
        const res = await send(adminToken, shift.id, { staffProfileId: staff.staffProfileId });
        expect(res.status).toBe(201);
      }
    });

    it('an overnight Sunday → Monday shift warns for Monday only', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      const sunday = nextWeekday('Sunday');
      const startsAt = new Date(sunday.startsAt); startsAt.setUTCHours(20, 0, 0, 0); // 20:00 UTC Sunday (21:00 BST / 20:00 GMT)
      const endsAt = new Date(startsAt.getTime() + 10 * 3600 * 1000); // into Monday morning, London
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { startsAt, endsAt });
      const res = await send(adminToken, shift.id, { staffProfileId: staff.staffProfileId });
      expect(res.status).toBe(409);
      expect(res.body.conflicts[0].conflictDates.map((d: { weekday: string }) => d.weekday)).toEqual(['Monday']);
    });

    it('bulk: reports every conflict in one 409 without dropping anyone, then Send anyway dispatches to all', async () => {
      const { organisation, venue, adminToken } = await setup(null);
      const monday = nextWeekday('Monday');
      const available = await seedStaff(organisation);
      const conflictA = await seedStaff(organisation);
      const conflictB = await seedStaff(organisation);
      const unknown = await seedStaff(organisation);
      await setAvailability(available.staffProfileId, ['Monday', 'Friday']);
      await setAvailability(conflictA.staffProfileId, TUE_SUN);
      await setAvailability(conflictB.staffProfileId, ['Saturday']);
      await setAvailability(unknown.staffProfileId, null);
      const ids = [available, conflictA, conflictB, unknown].map((s) => s.staffProfileId);
      const shift = await makeAndPublishShift(organisation, venue, adminToken, { ...monday, requiredCount: 4 });
      const bulk = (body: object) =>
        request(app.getHttpServer()).post(`/rest/v1/shifts/${shift.id}/offers/bulk`).set('Authorization', `Bearer ${adminToken}`).send(body);

      const first = await bulk({ staffProfileIds: ids });
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('STAFF_AVAILABILITY_CONFLICT');
      expect(first.body.message).toBe('2 of 4 selected Staff have availability conflicts.');
      expect(first.body.conflicts.map((c: { staffProfileId: string }) => c.staffProfileId).sort()).toEqual([conflictA.staffProfileId, conflictB.staffProfileId].sort());
      expect(first.body.unknownAvailability.map((u: { staffProfileId: string }) => u.staffProfileId)).toEqual([unknown.staffProfileId]);
      expect(await offerCount(shift.id)).toBe(0);

      // Acknowledging only one of the two conflicts is still a conflict — nothing is sent.
      const partial = await bulk({ staffProfileIds: ids, acknowledgedAvailabilityConflicts: [{ staffProfileId: conflictA.staffProfileId, dates: [monday.date] }] });
      expect(partial.status).toBe(409);
      expect(await offerCount(shift.id)).toBe(0);

      const acks = [conflictA, conflictB].map((s) => ({ staffProfileId: s.staffProfileId, dates: [monday.date] }));
      const second = await bulk({ staffProfileIds: ids, acknowledgedAvailabilityConflicts: acks });
      expect(second.status).toBe(201);
      expect(second.body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
      expect(await offerCount(shift.id)).toBe(4);

      // A retry of the same acknowledged batch never duplicates offers.
      const retry = await bulk({ staffProfileIds: ids, acknowledgedAvailabilityConflicts: acks });
      expect(retry.status).toBe(201);
      expect(retry.body.results.every((r: { ok: boolean }) => !r.ok)).toBe(true);
      expect(await offerCount(shift.id)).toBe(4);
    });

    it('create-and-send: an unacknowledged conflict rolls back the new shift too', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      const monday = nextWeekday('Monday');
      const jobRole = await request(app.getHttpServer()).post('/rest/v1/job-roles').set('Authorization', `Bearer ${adminToken}`).send({ name: `Role-${randomUUID()}`, defaultRatePence: 1200 });
      const body = { venueId: venue.id, jobRoleId: jobRole.body.id, startsAt: monday.startsAt.toISOString(), endsAt: monday.endsAt.toISOString(), staffProfileIds: [staff.staffProfileId] };
      const before = await adminDataSource.manager.query(`SELECT count(*)::int AS n FROM ${businessTable(venue.workspaceId!, 'shift')} WHERE venue_id = $1`, [venue.id]);
      const blocked = await request(app.getHttpServer()).post('/rest/v1/shifts/with-offers').set('Authorization', `Bearer ${adminToken}`).send(body);
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('STAFF_AVAILABILITY_CONFLICT');
      const after = await adminDataSource.manager.query(`SELECT count(*)::int AS n FROM ${businessTable(venue.workspaceId!, 'shift')} WHERE venue_id = $1`, [venue.id]);
      expect(after[0].n).toBe(before[0].n);
      const sent = await request(app.getHttpServer()).post('/rest/v1/shifts/with-offers').set('Authorization', `Bearer ${adminToken}`)
        .send({ ...body, acknowledgedAvailabilityConflicts: [{ staffProfileId: staff.staffProfileId, dates: [monday.date] }] });
      expect(sent.status).toBe(201);
      expect(await offerCount(sent.body.shiftId)).toBe(1);
    });

    it('two concurrent acknowledged sends create exactly one offer', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      const monday = nextWeekday('Monday');
      const shift = await makeAndPublishShift(organisation, venue, adminToken, monday);
      const body = { staffProfileId: staff.staffProfileId, acknowledgedAvailabilityConflicts: [{ staffProfileId: staff.staffProfileId, dates: [monday.date] }] };
      const results = await Promise.all([send(adminToken, shift.id, body), send(adminToken, shift.id, body)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await offerCount(shift.id)).toBe(1);
    });

    it("another organisation's manager cannot read a staff member's availability through the warning (404, no conflict data)", async () => {
      const a = await setup();
      const b = await setup(null);
      const shiftB = await makeAndPublishShift(b.organisation, b.venue, b.adminToken, nextWeekday('Monday'));
      const res = await send(b.adminToken, shiftB.id, { staffProfileId: a.staff.staffProfileId });
      expect(res.status).toBe(404);
      expect(res.body.conflicts).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('Tuesday');
    });

    it('rejects a malformed acknowledgement (DTO validation, never a silent override)', async () => {
      const { organisation, venue, adminToken, staff } = await setup();
      const shift = await makeAndPublishShift(organisation, venue, adminToken, nextWeekday('Monday'));
      const res = await send(adminToken, shift.id, { staffProfileId: staff.staffProfileId, acknowledgedAvailabilityConflicts: [{ staffProfileId: staff.staffProfileId, dates: ['Monday'] }] });
      expect(res.status).toBe(400);
      expect(await offerCount(shift.id)).toBe(0);
    });

    it('weekday mapping is London-local for every day of the week', async () => {
      const { organisation, venue, adminToken, staff } = await setup(['Wednesday']);
      for (const day of LONDON_WEEKDAY) {
        const shift = await makeAndPublishShift(organisation, venue, adminToken, nextWeekday(day));
        const res = await send(adminToken, shift.id, { staffProfileId: staff.staffProfileId });
        expect([day, res.status]).toEqual([day, day === 'Wednesday' ? 201 : 409]);
      }
    });
  });
});
