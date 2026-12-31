import { insertMembership, provisionFixtureWorkspace } from './helpers/test-identities';
import 'reflect-metadata';
import { PermissionFlag, UserStatus } from '@rab/shared';
import { ForbiddenException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { Organisation, Permission, Role, RolePermission, User, UserRole } from '../../modules/identity/entities';
import { ManagerWorkspace } from '../../modules/manager-workspace/entities/manager-workspace.entity';
import { AttendanceQrService } from '../../modules/attendance/services/attendance-qr.service';
import { SchedulingService } from '../../modules/scheduling/services/scheduling.service';
import { JobRole } from '../../modules/scheduling/entities/job-role.entity';
import { Shift } from '../../modules/scheduling/entities/shift.entity';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { ThrottlerRedisClientProvider } from '../../engine/core-modules/throttler/throttler-redis-client.provider';
import { createAdminDataSource } from './helpers/admin-datasource';
import { bookBeforeDeadline } from './helpers/book-before-deadline';
import { BootstrapTimer } from './helpers/bootstrap-trace';
import { withPoolTrace } from './helpers/pool-probe';
import { clearThrottleState } from './helpers/throttle-state';
import { generateFixturePassword } from './helpers/fixture-password';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { businessSchema, businessTable, businessTableOf, readyBusinessTables, siblingTable } from './helpers/hws-fixtures';
import { businessTables } from '../../engine/core-modules/tenant/business-tables';
import { completeShiftIfSettled } from '../../modules/scheduling/utils/complete-shift-if-settled';

const FIXTURE_PASSWORD = generateFixturePassword();

/**
 * Real Clock In/Out attendance abuse-case suite. Real Postgres, RLS on, no
 * mocks. Every timestamp is server-authoritative; `staffProfileId` is always
 * resolved from the caller's own verified JWT, never a client-supplied id —
 * see `AttendanceService`'s own class doc comment.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('attendance abuse cases (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let throttlerRedis: ThrottlerRedisClientProvider;
  let passwordHashing: PasswordHashingService;
  let tenantContext: TenantContextService;
  let attendanceQr: AttendanceQrService;
  let schedulingService: SchedulingService;

  const password = FIXTURE_PASSWORD;

  const MANAGER_PERMS = [
    PermissionFlag.SCHEDULE_VIEW,
    PermissionFlag.SCHEDULE_CREATE,
    PermissionFlag.SCHEDULE_PUBLISH,
    PermissionFlag.OFFER_SEND,
    PermissionFlag.OFFER_CONFIRM,
    PermissionFlag.ATTENDANCE_VIEW,
    PermissionFlag.ATTENDANCE_EDIT,
    PermissionFlag.REPORT_VIEW,
    PermissionFlag.REPORT_EXPORT,
    PermissionFlag.VENUE_VIEW,
    PermissionFlag.VENUE_CREATE,
    PermissionFlag.VENUE_EDIT,
  ];
  const STAFF_PERMS = [PermissionFlag.OFFER_RESPOND, PermissionFlag.ATTENDANCE_CLOCK];

  async function ensurePermission(key: string, resource: string, action: string): Promise<Permission> {
    let permission = await dataSource.manager.findOne(Permission, { where: { key } });
    if (!permission) permission = await dataSource.manager.save(Permission, { key, resource, action });
    return permission;
  }

  /** One org, one manager (platform admin — first claimed), one venue. */
  async function seedOrg(): Promise<{ organisation: Organisation; managerEmail: string; managerUserId: string; venue: Venue }> {
    const slug = `test-${randomUUID()}`;
    const managerEmail = `mgr-${randomUUID()}@example.test`;
    const orgInsert = await adminDataSource.manager.insert(Organisation, { name: slug, slug });
    const organisation = await adminDataSource.manager.findOneByOrFail(Organisation, { id: orgInsert.identifiers[0]!.id as string });

    let venue!: Venue;
    let managerUserId!: string;
    let workspaceId!: string;
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' }, async (manager) => {
      const roleResult = await manager.insert(Role, { organisationId: organisation.id, key: `manager-${randomUUID()}`, name: 'Manager', isSystem: true });
      const roleId = roleResult.identifiers[0]!.id as string;
      for (const key of MANAGER_PERMS) {
        const permission = await ensurePermission(key, key.split('.')[0]!, key.split('.')[1]!);
        await manager.insert(RolePermission, { roleId, permissionId: permission.id, organisationId: organisation.id });
      }

      const passwordHash = await passwordHashing.hash(password);
      const userResult = await manager.insert(User, {
        organisationId: organisation.id,
        email: managerEmail,
        passwordHash,
        firstName: 'Manager',
        lastName: 'Test',
        status: UserStatus.ACTIVE,
      });
      managerUserId = userResult.identifiers[0]!.id as string;
      await manager.insert(UserRole, { userId: managerUserId, roleId, organisationId: organisation.id });

      // manager_workspace_write's WITH CHECK requires owner_user_id =
      // current_uid() — rebind it to the real new manager, not this
      // transaction's throwaway bootstrap identity.
      await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [managerUserId]);
      const workspace = await manager.save(ManagerWorkspace, {
        organisationId: organisation.id,
        ownerUserId: managerUserId,
        name: `Test Workspace ${managerUserId}`,
        subdomain: `test-${managerUserId.slice(0, 8)}`,
        status: 'active',
      });
      await provisionFixtureWorkspace(manager, workspace.id); // Part C1: READY schema, as the product builds it
      await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSchema(workspace.id)]); // later fixture writes in this transaction land in the workspace's schema
      await insertMembership(manager, organisation.id, managerUserId, workspace.id);
      // A real manager always has a manager_profile in its workspace; staff_profile_insert requires one (non-venue) for the creator.
      // manager_profile WITH CHECK: bind the workspace the profile is written into, as the server does on first onboarding.
      await manager.query(`SELECT set_config('rab.workspace_id', $1, true)`, [workspace.id]);
      await manager.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, $3, $4)`, [
        organisation.id,
        managerUserId,
        'internal',
        workspace.id,
      ]);
      workspaceId = workspace.id;
    });
    await adminDataSource.manager.query(`INSERT INTO core.platform_admin (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [
      managerUserId,
    ]);
    // A fresh context, bound with the real workspace id now that it exists
    // — the Venue insert's own WITH CHECK needs current_workspace() to
    // actually match, which the bootstrap context above (workspaceId: null,
    // since the workspace didn't exist yet) can't provide.
    await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId, userId: managerUserId, role: '' },
      async (manager) => {
        venue = await manager.save(Venue, { organisationId: organisation.id, workspaceId, name: 'Test Venue', createdBy: managerUserId });
      },
    );

    return { organisation, managerEmail, managerUserId, venue };
  }

  /**
   * A second, non-admin manager in the same org — for Manager A / Manager B
   * private-scope tests. Role key is literally `'manager'`, not a
   * randomized `manager2-<uuid>` string — `applicationAllowed()`
   * (`engine/core-modules/auth/application-access.ts`) checks
   * `roles.includes('manager')` by exact string match, and this Manager is
   * deliberately NOT a platform admin (unlike `seedOrg`'s manager), so it
   * has no other path to `manager_web` access. Safe to hardcode: `core.role`
   * is `UNIQUE (organisation_id, key)`, and `organisation` here is always a
   * fresh org from its own `seedOrg()` call, so this never collides with
   * that org's own `manager-<uuid>`-keyed primary manager role.
   */
  async function seedSecondManager(organisation: Organisation): Promise<string> {
    const email = `mgr2-${randomUUID()}@example.test`;
    await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: randomUUID(), role: '' }, async (manager) => {
      // key must be the literal 'manager', not a unique-suffixed one: applicationAllowed() checks
      // the literal role key string (auth.service.ts), and seedOrg's own manager only passes that
      // check because it's separately granted platform_admin — Manager B here is not, so it needs
      // the real key. Found live: a uniquified key silently 403'd every login as this manager.
      const roleResult = await manager.insert(Role, { organisationId: organisation.id, key: 'manager', name: 'Manager2', isSystem: true });
      const roleId = roleResult.identifiers[0]!.id as string;
      for (const key of MANAGER_PERMS) {
        const permission = await ensurePermission(key, key.split('.')[0]!, key.split('.')[1]!);
        await manager.insert(RolePermission, { roleId, permissionId: permission.id, organisationId: organisation.id });
      }
      const passwordHash = await passwordHashing.hash(password);
      const userResult = await manager.insert(User, {
        organisationId: organisation.id,
        email,
        passwordHash,
        firstName: 'ManagerB',
        lastName: 'Test',
        status: UserStatus.ACTIVE,
      });
      const userId = userResult.identifiers[0]!.id as string;
      await manager.insert(UserRole, { userId, roleId, organisationId: organisation.id });
      // Mirrors seedOrg's own manager setup above: a manager with no manager_profile/workspace at
      // all cannot resolve any workspace context, so GET /rest/v1/attendance 404s for them
      // structurally — not the "sees zero rows" behaviour this test actually wants to prove. Found
      // live via a real 404 where 200-with-empty-list was expected.
      await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [userId]);
      const workspace = await manager.save(ManagerWorkspace, {
        organisationId: organisation.id,
        ownerUserId: userId,
        name: `Test Workspace B ${userId}`,
        subdomain: `test-b-${userId.slice(0, 8)}`,
        status: 'active',
      });
      await provisionFixtureWorkspace(manager, workspace.id); // Part C1: READY schema, as the product builds it
      await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSchema(workspace.id)]); // later fixture writes in this transaction land in the workspace's schema
      await insertMembership(manager, organisation.id, userId, workspace.id);
      await manager.query(`SELECT set_config('rab.workspace_id', $1, true)`, [workspace.id]);
      await manager.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, $3, $4)`, [
        organisation.id,
        userId,
        'internal',
        workspace.id,
      ]);
    });
    return email;
  }

  async function seedStaff(organisation: Organisation, createdByUserId: string): Promise<{ email: string; staffProfileId: string; userId: string }> {
    const email = `staff-${randomUUID()}@example.test`;
    let staffProfileId!: string;
    let staffUserId!: string;
    const [{ id: creatorWorkspaceId }] = await adminDataSource.manager.query<[{ id: string }]>(
      `SELECT id FROM core.manager_workspace WHERE owner_user_id = $1`,
      [createdByUserId],
    );
    await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId: creatorWorkspaceId, userId: createdByUserId, role: '' },
      async (manager) => {
      let role = await manager.findOne(Role, { where: { organisationId: organisation.id, key: 'staff' } });
      if (!role) {
        const roleResult = await manager.insert(Role, { organisationId: organisation.id, key: 'staff', name: 'Staff', isSystem: true });
        role = await manager.findOneByOrFail(Role, { id: roleResult.identifiers[0]!.id as string });
        for (const key of STAFF_PERMS) {
          const permission = await ensurePermission(key, key.split('.')[0]!, key.split('.')[1]!);
          await manager.insert(RolePermission, { roleId: role.id, permissionId: permission.id, organisationId: organisation.id });
        }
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
      staffUserId = userId;
      await manager.insert(UserRole, { userId, roleId: role.id, organisationId: organisation.id });

      const profile = await manager.query(
        `INSERT INTO ${businessTables(manager).staff_profile} (organisation_id, user_id, staff_ref, created_by, workspace_id, employment_status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id`,
        [organisation.id, userId, `STF-${randomUUID().slice(0, 8)}`, createdByUserId, creatorWorkspaceId],
      );
      await insertMembership(manager, organisation.id, userId, creatorWorkspaceId);
      staffProfileId = profile[0].id as string;
    });
    return { email, staffProfileId, userId: staffUserId };
  }

  /**
   * `mobile: true` sends `x-client-platform: mobile` (`CLIENT_PLATFORM_HEADER`/
   * `MOBILE_PLATFORM_VALUE` in `refresh-cookie.constants.ts`), which is what
   * resolves the login's `applicationTarget` to `staff_app` — a plain Staff
   * account (no platform-admin/manager role) is denied `manager_web` (the
   * default with no header), matching `applicationAllowed`'s real,
   * restrictive rule (`engine/core-modules/auth/application-access.ts`).
   * Every Staff login in this suite must go through the same two-step
   * application-target flow the real mobile app uses — this is the test
   * helper matching current auth behaviour, not a workaround for it.
   */
  async function login(email: string, mobile = false): Promise<string> {
    const req = request(app.getHttpServer()).post('/rest/v1/auth/login');
    if (mobile) req.set('x-client-platform', 'mobile');
    const res = await req.send({ email, password });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
  }

  /** Real Trafalgar Square coordinates, arbitrary but fixed — enables geofence enforcement on an existing test venue. */
  const VENUE_LAT = 51.5080;
  const VENUE_LNG = -0.1281;
  async function enableGeofence(organisation: Organisation, venue: Venue, radiusM = 100): Promise<void> {
    await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId: venue.workspaceId!, userId: venue.createdBy!, role: '' },
      (manager) => manager.update(Venue, venue.id, { lat: VENUE_LAT, lng: VENUE_LNG, geofenceRadiusM: radiusM, enforceGeofence: true }),
    );
  }

  async function seedJobRole(organisation: Organisation, workspaceId: string | null, createdBy: string): Promise<JobRole> {
    return tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId, userId: createdBy, role: '' },
      (manager) =>
        manager.save(JobRole, { organisationId: organisation.id, workspaceId: workspaceId ?? undefined, name: `Role-${randomUUID()}`, defaultRatePence: 1200, createdBy }),
    );
  }

  /** Creates + publishes a shift with an explicit start/end — for the clock-in-window boundary tests. */
  async function makeAndPublishShiftAt(organisation: Organisation, venue: Venue, managerToken: string, startsAt: Date, endsAt: Date, requiredCount = 1): Promise<string> {
    const jobRole = await seedJobRole(organisation, venue.workspaceId ?? null, venue.createdBy!);
    const createRes = await request(app.getHttpServer())
      .post('/rest/v1/shifts')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ venueId: venue.id, jobRoleId: jobRole.id, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), requiredCount });
    expect(createRes.status).toBe(201);
    const publishRes = await request(app.getHttpServer())
      .post(`/rest/v1/shifts/${createRes.body.id}/publish`)
      .set('Authorization', `Bearer ${managerToken}`);
    expect(publishRes.status).toBe(201);
    return createRes.body.id as string;
  }

  /** Creates + publishes a shift starting NOW (not the future) so a clock-in test doesn't need to fast-forward the clock. */
  async function makeAndPublishShift(organisation: Organisation, venue: Venue, managerToken: string): Promise<string> {
    return makeAndPublishShiftAt(organisation, venue, managerToken, new Date(Date.now() - 5 * 60 * 1000), new Date(Date.now() + 8 * 3600 * 1000));
  }

  /** Full send -> accept -> confirm pipeline, leaving a real CONFIRMED ShiftAssignment for this staff. */
  async function confirmShiftForStaff(managerToken: string, staffToken: string, staffProfileId: string, shiftId: string): Promise<void> {
    // Booked before the approval deadline (owner rule 2026-11-06), then moved back to the test's window — fixture only.
    await bookBeforeDeadline(adminDataSource, shiftId, () => sendAcceptConfirm(managerToken, staffToken, staffProfileId, shiftId));
    // This suite pins the Clock In contract of bookings made BEFORE Check In shipped (rollout rule, migration
    // 1786719450000: check_in_required = false keeps the old flow and the legacy geofence payload). The Check In
    // prerequisite and the strict geofence evidence are covered by attendance-check-in.integration.spec.ts.
    await adminDataSource.query(`UPDATE ${siblingTable(await businessTableOf(adminDataSource, 'shift', shiftId), 'shift_assignment')} SET check_in_required = false WHERE shift_id = $1 AND staff_profile_id = $2`, [shiftId, staffProfileId]);
  }

  async function sendAcceptConfirm(managerToken: string, staffToken: string, staffProfileId: string, shiftId: string): Promise<void> {
    const offerRes = await request(app.getHttpServer())
      .post(`/rest/v1/shifts/${shiftId}/offers`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ staffProfileId });
    expect(offerRes.status).toBe(201);

    const acceptRes = await request(app.getHttpServer())
      .post(`/rest/v1/offers/${offerRes.body.id}/accept`)
      .set('Authorization', `Bearer ${staffToken}`);
    expect(acceptRes.status).toBe(201);

    const confirmRes = await request(app.getHttpServer())
      .post(`/rest/v1/offers/${offerRes.body.id}/confirm`)
      .set('Authorization', `Bearer ${managerToken}`);
    expect(confirmRes.status).toBe(201);
  }

  beforeAll(async () => {
    const __bt = new BootstrapTimer('attendance-abuse-cases');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    __bt.mark('compile');
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    __bt.mark('init');
    await app.get(DataSource).query('SELECT 1');
    __bt.mark('dbPing');
    __bt.log();

    dataSource = moduleRef.get(DataSource);
    passwordHashing = moduleRef.get(PasswordHashingService);
    tenantContext = moduleRef.get(TenantContextService);
    attendanceQr = moduleRef.get(AttendanceQrService);
    schedulingService = moduleRef.get(SchedulingService);
    throttlerRedis = moduleRef.get(ThrottlerRedisClientProvider);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
  });

  /** Signs a real, valid QR for this shift — the same code path `AttendanceService` itself validates against, never a test-only shortcut. */
  async function signQr(organisation: Organisation, workspaceId: string | null, managerUserId: string, shiftId: string): Promise<string> {
    return tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId, userId: managerUserId, role: '' },
      async (manager) => attendanceQr.sign(await manager.findOneByOrFail(Shift, { id: shiftId })),
    );
  }

  /**
   * The QR as the pre-shift report job prints it: the real `AttendanceQrService.sign`, with the clock pinned to
   * `printedAt` for that one synchronous call (jsonwebtoken reads `Date.now` for `iat`; a signing-relative `exp` would be
   * computed from it too). Nothing else runs while the pin is in place.
   */
  async function signQrPrintedAt(organisation: Organisation, workspaceId: string | null, managerUserId: string, shiftId: string, printedAt: Date): Promise<string> {
    const shift = await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId, userId: managerUserId, role: '' },
      (manager) => manager.findOneByOrFail(Shift, { id: shiftId }),
    );
    const clock = jest.spyOn(Date, 'now').mockReturnValue(printedAt.getTime());
    try {
      return attendanceQr.sign(shift);
    } finally {
      clock.mockRestore();
    }
  }

  /** Moves the shift (and the booked seat) to [now + startOffset, now + endOffset), as a manager's edit would; DB clock. */
  async function moveShift(shiftId: string, startOffset: string, endOffset: string): Promise<{ startsAt: Date; endsAt: Date }> {
    // TypeORM's postgres driver returns [rows, affectedCount] for UPDATE ... RETURNING.
    const [[row]] = await adminDataSource.query(
      `UPDATE ${await businessTableOf(adminDataSource, 'shift', shiftId)} SET starts_at = now() + $2::interval, ends_at = now() + $3::interval WHERE id = $1 RETURNING starts_at, ends_at`,
      [shiftId, startOffset, endOffset],
    );
    await adminDataSource.query(`UPDATE ${siblingTable(await businessTableOf(adminDataSource, 'shift', shiftId), 'shift_assignment')} SET period = tstzrange($2::timestamptz, $3::timestamptz, '[)') WHERE shift_id = $1`, [shiftId, row.starts_at, row.ends_at]);
    return { startsAt: row.starts_at, endsAt: row.ends_at };
  }

  /** `clock-in`, auto-signing a real QR for `shiftId` unless the caller supplies its own `qrToken` override (e.g. to test a bad/cross-shift one). */
  async function clockIn(
    staffToken: string,
    organisation: Organisation,
    venue: Venue,
    managerUserId: string,
    shiftId: string,
    overrides: Record<string, unknown> = {},
  ) {
    const qrToken = overrides.qrToken ?? (await signQr(organisation, venue.workspaceId ?? null, managerUserId, shiftId));
    return request(app.getHttpServer())
      .post('/rest/v1/attendance/clock-in')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ shiftId, ...overrides, qrToken });
  }

  /** `clock-out` — resolves the caller's own open attendance server-side, so only the QR (for the SAME shift they're clocked into) needs signing here. */
  async function clockOut(staffToken: string, organisation: Organisation, venue: Venue, managerUserId: string, shiftId: string, overrides: Record<string, unknown> = {}) {
    const qrToken = overrides.qrToken ?? (await signQr(organisation, venue.workspaceId ?? null, managerUserId, shiftId));
    return request(app.getHttpServer())
      .post('/rest/v1/attendance/clock-out')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ ...overrides, qrToken });
  }

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  it('Staff A clocks into their own confirmed shift — SUCCESS, and the shift moves to in_progress', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

    const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('clocked_in');
    expect(res.body.clockOutAt).toBeNull();

    const shiftRes = await request(app.getHttpServer()).get(`/rest/v1/shifts/${shiftId}`).set('Authorization', `Bearer ${managerToken}`);
    expect(shiftRes.body.status).toBe('in_progress');
  });

  it('Staff A cannot clock into Shift B, assigned only to Staff B — DENIED (404, not found)', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffB = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const staffBToken = await login(staffB.email, true);
    const shiftIdForB = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffBToken, staffB.staffProfileId, shiftIdForB);

    const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftIdForB);
    expect(res.status).toBe(404);
  });

  it('a manipulated staffProfileId in the clock-in body is rejected outright (DTO whitelist)', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

    const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, {
      staffProfileId: randomUUID(),
      organisationId: randomUUID(),
    });
    expect(res.status).toBe(400);
  });

  it('clocking in twice is rejected, not a duplicate row', async () => {
    // TEST-ONLY pool instrumentation (HWS stability pass): see helpers/pool-probe.ts. Never changes pool size or any timeout.
    await withPoolTrace(dataSource, 'attendance:clocking-in-twice', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const first = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(first.status).toBe(201);

      const second = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(second.status).toBe(409);

      // Bound to the real workspace, not null — `attendance`'s RLS no longer
      // has a platform-admin bypass branch (Stage 2A Phase 2 retired it), so
      // `workspace_id = current_workspace()` must actually match for this
      // verification query to see the row at all.
      const count = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: venue.workspaceId!, userId: managerUserId, role: '' },
        (manager) => manager.query(`SELECT count(*) FROM ${businessTables(manager).attendance} WHERE staff_profile_id = $1`, [staffA.staffProfileId]),
      );
      expect(Number(count[0].count)).toBe(1);
    });
  });

  it('race condition: two simultaneous clock-in requests produce exactly one active attendance row', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
    // Sign once, reuse for both concurrent requests — this test is about the
    // DB-level race backstop, not QR signing.
    const qrToken = await signQr(organisation, venue.workspaceId ?? null, managerUserId, shiftId);

    const [r1, r2] = await Promise.all([
      clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { qrToken }),
      clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { qrToken }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const rows = await tenantContext.runInTenantContext(
      { organisationId: organisation.id, workspaceId: venue.workspaceId!, userId: managerUserId, role: '' },
      (manager) => manager.query(`SELECT status FROM ${businessTables(manager).attendance} WHERE staff_profile_id = $1`, [staffA.staffProfileId]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('clocked_in');
  });

  it('clocking into a cancelled shift is rejected', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

    const cancelRes = await request(app.getHttpServer())
      .post(`/rest/v1/shifts/${shiftId}/cancel`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ reason: 'test' });
    expect(cancelRes.status).toBe(201);

    const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
    expect(res.status).toBe(409);
  });

  it('clocking into a nonexistent shift 404s', async () => {
    const { organisation, managerUserId, venue } = await seedOrg();
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);

    // The shift genuinely doesn't exist, so there's nothing real to sign a
    // QR for — the assignment lookup 404s before QR validation ever runs
    // (see AttendanceService.clockIn's check order), so any string here is
    // fine; this deliberately exercises that ordering.
    const res = await clockIn(staffAToken, organisation, venue, managerUserId, randomUUID(), { qrToken: 'irrelevant-assignment-404s-first' });
    expect(res.status).toBe(404);
  });

  describe('QR security', () => {
    it('a QR signed for a different shift is rejected', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      const otherShiftId = await makeAndPublishShift(organisation, venue, managerToken);
      const wrongQr = await signQr(organisation, venue.workspaceId ?? null, managerUserId, otherShiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { qrToken: wrongQr });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVALID_QR');
      expect(res.body.reason).toBe('shift_mismatch');
    });

    it('a tampered QR signature is rejected, not a 500', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      const realQr = await signQr(organisation, venue.workspaceId ?? null, managerUserId, shiftId);
      const tampered = `${realQr.slice(0, -4)}${realQr.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { qrToken: tampered });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVALID_QR');
    });

    it('a malformed QR string is rejected, not a 500', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { qrToken: 'not-a-jwt-at-all' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('INVALID_QR');
    });

    it('a missing qrToken is rejected by DTO validation (400), never silently accepted', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await request(app.getHttpServer()).post('/rest/v1/attendance/clock-in').set('Authorization', `Bearer ${staffAToken}`).send({ shiftId });
      expect(res.status).toBe(400);
    });

    it('a QR that is valid but whose assignment was removed after printing is still blocked (assignment is always re-checked fresh)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      const validQr = await signQr(organisation, venue.workspaceId ?? null, managerUserId, shiftId);

      const cancelRes = await request(app.getHttpServer())
        .post(`/rest/v1/shifts/${shiftId}/cancel`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ reason: 'staffing changed' });
      expect(cancelRes.status).toBe(201);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { qrToken: validQr });
      expect(res.status).toBe(409);
      expect(res.body.code).not.toBe('INVALID_QR'); // rejected for the shift being closed, not the QR itself
    });
  });

  // Owner decisions 0i and the follow-ups (2026-11-14): a QR is accepted until the staff member's OWN end (their seat's
  // period) + QR_POST_SHIFT_GRACE_MINUTES (120), decided at scan time (never from when it was signed), and the staff
  // clock-out itself has the same window (assertClockWindow), so past it the refusal is CLOCK_WINDOW_CLOSED before the QR
  // is read. The pre-shift report prints its QR up to 3 h before the start. Every shift move below updates the seat's
  // period with it, so the staff member's own end equals the shift's end. The attendance monitor (now flagging only after
  // the same 120 min) is exercised end to end in rab-worker worker-operations-abuse-cases (clock-out grace end to end).
  describe('clock-out with a QR printed 3 h early follows the staff member own end + grace', () => {
    const HOUR = 3600_000;

    /** A confirmed, clocked-in booking (fresh QR at clock-in), ready for a clock-out with the printed QR. */
    async function clockedInBooking() {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staff = await seedStaff(organisation, managerUserId);
      const staffToken = await login(staff.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffToken, staff.staffProfileId, shiftId);
      expect((await clockIn(staffToken, organisation, venue, managerUserId, shiftId)).status).toBe(201);
      const printQr = (printedAt: Date) => signQrPrintedAt(organisation, venue.workspaceId ?? null, managerUserId, shiftId, printedAt);
      const clockOutWith = (qrToken: string) => clockOut(staffToken, organisation, venue, managerUserId, shiftId, { qrToken });
      return { shiftId, printQr, clockOutWith };
    }

    it('accepted in the shift last minutes', async () => {
      const b = await clockedInBooking();
      // An 8 h shift ending in 3 minutes. A signing-relative exp (shift length + 15 + 120 min from printing) lapsed ~45 min ago.
      const { startsAt } = await moveShift(b.shiftId, '-7 hours -57 minutes', '3 minutes');
      const printed = await b.printQr(new Date(startsAt.getTime() - 3 * HOUR));
      const res = await b.clockOutWith(printed);
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('clocked_out');
    });

    it('accepted 100 min after the end (inside the 120-min grace)', async () => {
      const b = await clockedInBooking();
      const { startsAt } = await moveShift(b.shiftId, '-9 hours -40 minutes', '-100 minutes');
      const printed = await b.printQr(new Date(startsAt.getTime() - 3 * HOUR));
      const res = await b.clockOutWith(printed);
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('clocked_out');
    });

    it('refused once the end + grace has passed (CLOCK_WINDOW_CLOSED); after the shift end moves later it is accepted again', async () => {
      const b = await clockedInBooking();
      const { startsAt } = await moveShift(b.shiftId, '-9 hours -1 minute', '-121 minutes'); // end + grace passed a minute ago
      const printed = await b.printQr(new Date(startsAt.getTime() - 3 * HOUR));
      const before = await b.clockOutWith(printed);
      expect(before.status).toBe(409);
      expect(before.body.code).toBe('CLOCK_WINDOW_CLOSED');

      await moveShift(b.shiftId, '-9 hours -1 minute', '30 minutes'); // the end moves later; the scan re-reads it
      const after = await b.clockOutWith(printed);
      expect(after.status).toBe(201);
      expect(after.body.status).toBe('clocked_out');
    });

    it('after the shift end moves earlier, refused once the NEW end + grace has passed; the attendance stays open', async () => {
      const b = await clockedInBooking();
      const printed = await b.printQr(new Date(Date.now() - 3 * HOUR)); // printed for the original 8 h shift
      await moveShift(b.shiftId, '-4 hours', '-121 minutes');
      const res = await b.clockOutWith(printed);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CLOCK_WINDOW_CLOSED');
      const [row] = await adminDataSource.query(`SELECT status, clock_out_at FROM ${siblingTable(await businessTableOf(adminDataSource, 'shift', b.shiftId), 'attendance')} WHERE shift_id = $1`, [b.shiftId]);
      expect(row).toMatchObject({ status: 'clocked_in', clock_out_at: null });
    });

    it('a QR printed for another shift is refused at clock-out (shift_mismatch), inside its own validity', async () => {
      const b = await clockedInBooking();
      const other = await clockedInBooking();
      const foreign = await other.printQr(new Date(Date.now() - 3 * HOUR));
      const res = await b.clockOutWith(foreign);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'INVALID_QR', reason: 'shift_mismatch' });
    });
  });

  // Owner decision 2026-11-14: POST /shifts/:id/rotate-qr revokes every issued QR for the shift (qr_version + 1).
  describe('rotateShiftQr (named action, five layers)', () => {
    const rotate = (token: string, shiftId: string) =>
      request(app.getHttpServer()).post(`/rest/v1/shifts/${shiftId}/rotate-qr`).set('Authorization', `Bearer ${token}`).send();

    it('rotate: the old QR is refused as revoked, the regenerated QR is accepted; version, updated_at and audit recorded', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staff = await seedStaff(organisation, managerUserId);
      const staffToken = await login(staff.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffToken, staff.staffProfileId, shiftId);
      const oldQr = await signQr(organisation, venue.workspaceId ?? null, managerUserId, shiftId);
      const [before] = await adminDataSource.query(`SELECT qr_version, updated_at FROM ${await businessTableOf(adminDataSource, 'shift', shiftId)} WHERE id = $1`, [shiftId]);

      const res = await rotate(managerToken, shiftId);
      expect(res.status).toBe(201);
      expect(res.body.qrVersion).toBe(before.qr_version + 1);
      const [after] = await adminDataSource.query(`SELECT qr_version, updated_at FROM ${await businessTableOf(adminDataSource, 'shift', shiftId)} WHERE id = $1`, [shiftId]);
      expect(after.qr_version).toBe(before.qr_version + 1);
      expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime()); // the pre-shift report regenerates
      const [audit] = await adminDataSource.query(
        `SELECT actor_user_id, metadata FROM core.audit_log WHERE action = 'shift.qr_rotated' AND entity_id = $1`, [shiftId]);
      expect(audit).toMatchObject({ actor_user_id: managerUserId, metadata: { previousQrVersion: before.qr_version, qrVersion: before.qr_version + 1 } });

      const refused = await clockIn(staffToken, organisation, venue, managerUserId, shiftId, { qrToken: oldQr });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'INVALID_QR', reason: 'revoked' });
      const accepted = await clockIn(staffToken, organisation, venue, managerUserId, shiftId); // signs from the rotated row
      expect(accepted.status).toBe(201);
    });

    it('without the shift-management permission: 403 at the guard, and 403 from the service itself (layer 2)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staff = await seedStaff(organisation, managerUserId);
      const staffToken = await login(staff.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      expect((await rotate(staffToken, shiftId)).status).toBe(403);
      const staffUserId = (await adminDataSource.query(`SELECT user_id FROM ${await businessTableOf(adminDataSource, 'staff_profile', staff.staffProfileId)} WHERE id = $1`, [staff.staffProfileId]))[0].user_id;
      await expect(
        schedulingService.rotateShiftQr({ organisationId: organisation.id, workspaceId: venue.workspaceId ?? null, userId: staffUserId, role: '' }, shiftId),
      ).rejects.toBeInstanceOf(ForbiddenException);
      const [row] = await adminDataSource.query(`SELECT qr_version FROM ${await businessTableOf(adminDataSource, 'shift', shiftId)} WHERE id = $1`, [shiftId]);
      expect(row.qr_version).toBe(1);
    });

    it('another tenant shift: 404 (never 403), nothing changes', async () => {
      const a = await seedOrg();
      const aToken = await login(a.managerEmail);
      const shiftId = await makeAndPublishShift(a.organisation, a.venue, aToken);
      const b = await seedOrg();
      const bToken = await login(b.managerEmail);
      expect((await rotate(bToken, shiftId)).status).toBe(404);
      expect((await rotate(bToken, randomUUID())).status).toBe(404);
      const [row] = await adminDataSource.query(`SELECT qr_version FROM ${await businessTableOf(adminDataSource, 'shift', shiftId)} WHERE id = $1`, [shiftId]);
      expect(row.qr_version).toBe(1);
    });

    // Owner decision M2 (2026-11-15): never after the shift's end (database clock) — the pre-shift report is not
    // regenerated after the end, so a rotation then would revoke the printed QR with no replacement.
    it('after the shift has ended (still open by status): 409 SHIFT_ENDED, qr_version unchanged, no audit row — over HTTP and in the service', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await moveShift(shiftId, '-9 hours', '-1 minute'); // ended a minute ago; status stays non-terminal
      const res = await rotate(managerToken, shiftId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SHIFT_ENDED');
      await expect(
        schedulingService.rotateShiftQr({ organisationId: organisation.id, workspaceId: venue.workspaceId ?? null, userId: managerUserId, role: '' }, shiftId),
      ).rejects.toMatchObject({ response: { code: 'SHIFT_ENDED' } });
      const [row] = await adminDataSource.query(`SELECT qr_version, status FROM ${await businessTableOf(adminDataSource, 'shift', shiftId)} WHERE id = $1`, [shiftId]);
      expect(row.qr_version).toBe(1);
      expect(['completed', 'cancelled']).not.toContain(row.status);
      const [{ n }] = await adminDataSource.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'shift.qr_rotated' AND entity_id = $1`, [shiftId]);
      expect(n).toBe(0);
    });

    it('control: a running shift that ends in a few minutes can still be rotated', async () => {
      const { organisation, managerEmail, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await moveShift(shiftId, '-8 hours', '5 minutes');
      const res = await rotate(managerToken, shiftId);
      expect(res.status).toBe(201);
      expect(res.body.qrVersion).toBe(2);
    });

    it('a cancelled or completed shift (no outgoing transition) is refused 409 SHIFT_CLOSED', async () => {
      const { organisation, managerEmail, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const cancelled = await makeAndPublishShift(organisation, venue, managerToken);
      const cancelRes = await request(app.getHttpServer()).post(`/rest/v1/shifts/${cancelled}/cancel`).set('Authorization', `Bearer ${managerToken}`).send({ reason: 'no longer needed' });
      expect(cancelRes.status).toBe(201);
      const r1 = await rotate(managerToken, cancelled);
      expect(r1.status).toBe(409);
      expect(r1.body.code).toBe('SHIFT_CLOSED');
      const completed = await makeAndPublishShift(organisation, venue, managerToken);
      await adminDataSource.query(`UPDATE ${await businessTableOf(adminDataSource, 'shift', completed)} SET status = 'completed' WHERE id = $1`, [completed]); // fixture: the worker completes shifts
      const r2 = await rotate(managerToken, completed);
      expect(r2.status).toBe(409);
      expect(r2.body.code).toBe('SHIFT_CLOSED');
      const rows = await adminDataSource.query(`SELECT qr_version FROM ${await businessTableOf(adminDataSource, 'shift', cancelled)} WHERE id = ANY($1) ORDER BY qr_version`, [[cancelled, completed]]);
      expect(rows.map((r: { qr_version: number }) => r.qr_version)).toEqual([1, 1]);
    });
  });

  describe('geofence enforcement', () => {
    it('a venue with enforceGeofence=false never requires location, even with none supplied', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(201);
      expect(res.body.locationVerified).toBe(false);
    });

    it('clocking in from exactly the venue coordinates succeeds when geofence is enforced', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      await enableGeofence(organisation, venue, 100);
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 10 });
      expect(res.status).toBe(201);
      expect(res.body.locationVerified).toBe(true);
    });

    it('clocking in from well outside the venue radius is blocked (OUTSIDE_GEOFENCE)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      await enableGeofence(organisation, venue, 100);
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      // ~1.1km north — far outside a 100m radius.
      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { lat: VENUE_LAT + 0.01, lng: VENUE_LNG, accuracyM: 10 });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('OUTSIDE_GEOFENCE');
    });

    it('clocking in with no location supplied is blocked when the venue enforces geofencing (LOCATION_REQUIRED)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      await enableGeofence(organisation, venue, 100);
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('LOCATION_REQUIRED');
    });

    it('a location fix with unacceptably poor accuracy is rejected (LOCATION_ACCURACY_TOO_LOW)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      await enableGeofence(organisation, venue, 100);
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 500 });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('LOCATION_ACCURACY_TOO_LOW');
    });

    it('rejects non-finite/out-of-range coordinates at the DTO layer (400)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      await enableGeofence(organisation, venue, 100);
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { lat: 999, lng: VENUE_LNG, accuracyM: 10 });
      expect(res.status).toBe(400);
    });
  });

  describe('geofence-exit auto clock-out', () => {
    it('a genuinely out-of-radius geofence-exit report auto-clocks-out the staff member', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      await enableGeofence(organisation, venue, 100);
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 10 });

      const res = await request(app.getHttpServer())
        .post('/rest/v1/attendance/geofence-exit')
        .set('Authorization', `Bearer ${staffAToken}`)
        .send({ lat: VENUE_LAT + 0.01, lng: VENUE_LNG, accuracyM: 10 });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('clocked_out');
      expect(res.body.clockOutAt).not.toBeNull();

      const rows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: venue.workspaceId!, userId: managerUserId, role: '' },
        (manager) => manager.query(`SELECT clock_out_method FROM ${businessTables(manager).attendance} WHERE staff_profile_id = $1`, [staffA.staffProfileId]),
      );
      expect(rows[0].clock_out_method).toBe('auto_geofence');
    });

    // QR review M3 (owner rule 2026-11-14): the automatic geofence-exit clock-out is a staff self clock-out, so it closes
    // at the staff member's own end + QR_POST_SHIFT_GRACE_MINUTES (120) like the manual and on-behalf ones.
    describe('geofence-exit clock-out respects the staff member own clock-out window', () => {
      async function clockedInAtVenue() {
        const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
        await enableGeofence(organisation, venue, 100);
        const managerToken = await login(managerEmail);
        const staff = await seedStaff(organisation, managerUserId);
        const staffToken = await login(staff.email, true);
        const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
        await confirmShiftForStaff(managerToken, staffToken, staff.staffProfileId, shiftId);
        expect((await clockIn(staffToken, organisation, venue, managerUserId, shiftId, { lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 10 })).status).toBe(201);
        const exit = () =>
          request(app.getHttpServer()).post('/rest/v1/attendance/geofence-exit').set('Authorization', `Bearer ${staffToken}`)
            .send({ lat: VENUE_LAT + 0.01, lng: VENUE_LNG, accuracyM: 10 });
        return { shiftId, exit };
      }

      it('own end + 121 min: refused 409 CLOCK_WINDOW_CLOSED and the row stays clocked_in', async () => {
        const b = await clockedInAtVenue();
        await moveShift(b.shiftId, '-9 hours -1 minute', '-121 minutes');
        const res = await b.exit();
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('CLOCK_WINDOW_CLOSED');
        const [row] = await adminDataSource.query(`SELECT status, clock_out_at FROM ${siblingTable(await businessTableOf(adminDataSource, 'shift', b.shiftId), 'attendance')} WHERE shift_id = $1`, [b.shiftId]);
        expect(row).toMatchObject({ status: 'clocked_in', clock_out_at: null });
      });

      it('own end earlier than the shift end: refused after the staff member OWN end + grace while the shift still runs', async () => {
        const b = await clockedInAtVenue();
        // The shift runs for another hour; this staff member's own seat ended 121 minutes ago.
        await adminDataSource.query(`UPDATE ${await businessTableOf(adminDataSource, 'shift', b.shiftId)} SET starts_at = now() - interval '9 hours', ends_at = now() + interval '1 hour' WHERE id = $1`, [b.shiftId]);
        await adminDataSource.query(
          `UPDATE ${siblingTable(await businessTableOf(adminDataSource, 'shift', b.shiftId), 'shift_assignment')} SET period = tstzrange(now() - interval '9 hours', now() - interval '121 minutes', '[)') WHERE shift_id = $1`, [b.shiftId]);
        const res = await b.exit();
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('CLOCK_WINDOW_CLOSED');
        const [row] = await adminDataSource.query(`SELECT status, clock_out_at FROM ${siblingTable(await businessTableOf(adminDataSource, 'shift', b.shiftId), 'attendance')} WHERE shift_id = $1`, [b.shiftId]);
        expect(row).toMatchObject({ status: 'clocked_in', clock_out_at: null });
      });

      it('control: own end + 100 min still auto-clocks-out', async () => {
        const b = await clockedInAtVenue();
        await moveShift(b.shiftId, '-9 hours -40 minutes', '-100 minutes');
        const res = await b.exit();
        expect(res.status).toBe(201);
        expect(res.body.status).toBe('clocked_out');
      });
    });

    it('a geofence-exit report claiming "outside" while server-recomputed position is still inside is rejected — no state change', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      await enableGeofence(organisation, venue, 100);
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 10 });

      const res = await request(app.getHttpServer())
        .post('/rest/v1/attendance/geofence-exit')
        .set('Authorization', `Bearer ${staffAToken}`)
        .send({ lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 10 }); // still at the venue
      expect(res.status).toBe(409);

      const activeRes = await request(app.getHttpServer()).get('/rest/v1/attendance/me/active').set('Authorization', `Bearer ${staffAToken}`);
      expect(activeRes.body.attendance.status).toBe('clocked_in');
    });
  });

  describe('server-authoritative clock-in/out window (CLOCK_IN_EARLY_MINUTES=15, QR_POST_SHIFT_GRACE_MINUTES=120 defaults)', () => {
    it('a later individual assignment remains too early after its parent starts', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staff = await seedStaff(organisation, managerUserId);
      const staffToken = await login(staff.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffToken, staff.staffProfileId, shiftId);
      const startsAt = new Date(Date.now() + 2 * 3600_000);
      await tenantContext.runInTenantContext({organisationId: organisation.id, workspaceId: venue.workspaceId ?? null, userId: managerUserId, role: 'manager'}, m =>
        m.query(`UPDATE ${businessTables(m).shift_assignment} sa SET period=tstzrange($2::timestamptz,upper(sa.period),'[)') WHERE shift_id=$1`, [shiftId, startsAt]));
      const res = await clockIn(staffToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CLOCK_IN_TOO_EARLY');
      expect(res.body.shiftStart).toBe(startsAt.toISOString());
    });

    it('clocking in more than 15 minutes before shift start is blocked with a structured too-early error', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const startsAt = new Date(Date.now() + 20 * 60 * 1000);
      const shiftId = await makeAndPublishShiftAt(organisation, venue, managerToken, startsAt, new Date(startsAt.getTime() + 8 * 3600 * 1000));
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CLOCK_IN_TOO_EARLY');
      expect(res.body.shiftStart).toBe(startsAt.toISOString());
    });

    it('clocking in exactly at shift-start-minus-15-minutes succeeds', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      // A few seconds' slack for the request's own travel time — the shift
      // starts ~14m55s from now, safely inside the 15-minute window opened
      // at request time, without racing the boundary itself.
      const startsAt = new Date(Date.now() + 14 * 60 * 1000 + 55 * 1000);
      const shiftId = await makeAndPublishShiftAt(organisation, venue, managerToken, startsAt, new Date(startsAt.getTime() + 8 * 3600 * 1000));
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(201);
    });

    it('clocking in within the post-shift-end grace period succeeds (e.g. a very late clock-in)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const startsAt = new Date(Date.now() - 6 * 3600 * 1000);
      const endsAt = new Date(Date.now() - 30 * 60 * 1000);
      const shiftId = await makeAndPublishShiftAt(organisation, venue, managerToken, startsAt, endsAt);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(201);
    });

    it('clocking in beyond shift-end-plus-120-minutes is blocked', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const startsAt = new Date(Date.now() - 10 * 3600 * 1000);
      const endsAt = new Date(Date.now() - 3 * 3600 * 1000);
      const shiftId = await makeAndPublishShiftAt(organisation, venue, managerToken, startsAt, endsAt);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CLOCK_WINDOW_CLOSED');
    });
  });

  it('clock-out succeeds and produces correct worked minutes and earned pence', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
    await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);

    const res = await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('clocked_out');
    expect(res.body.clockOutAt).not.toBeNull();
    expect(typeof res.body.workedMinutes).toBe('number');
    expect(res.body.workedMinutes).toBeGreaterThanOrEqual(0);
    expect(typeof res.body.earnedPence).toBe('number');

    const shiftRes = await request(app.getHttpServer()).get(`/rest/v1/shifts/${shiftId}`).set('Authorization', `Bearer ${managerToken}`);
    // Sole assignment on this shift is now COMPLETED, so the shift rolls up to completed too.
    expect(shiftRes.body.status).toBe('completed');
  });

  it('clocking out twice is a safe denial, not a crash or double-processing', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
    await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);

    const first = await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);
    expect(first.status).toBe(201);

    const second = await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);
    expect(second.status).toBe(404);
  });

  it('Staff B cannot clock out Staff A — there is no active attendance for B to close, by construction', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffB = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const staffBToken = await login(staffB.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
    await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);

    const res = await clockOut(staffBToken, organisation, venue, managerUserId, shiftId);
    expect(res.status).toBe(404);

    const activeRes = await request(app.getHttpServer()).get('/rest/v1/attendance/me/active').set('Authorization', `Bearer ${staffAToken}`);
    expect(activeRes.body.attendance.status).toBe('clocked_in');
  });

  describe('manager/admin scoping', () => {
    it('Manager A sees only their own Staff attendance; a second Manager sees none of it', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerAToken = await login(managerEmail);
      const managerBEmail = await seedSecondManager(organisation);
      const managerBToken = await login(managerBEmail);

      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerAToken);
      await confirmShiftForStaff(managerAToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);

      const adminList = await request(app.getHttpServer()).get('/rest/v1/attendance').set('Authorization', `Bearer ${managerAToken}`);
      expect(adminList.status).toBe(200);
      expect(adminList.body.data.map((a: { staffProfileId: string }) => a.staffProfileId)).toContain(staffA.staffProfileId);

      const managerBList = await request(app.getHttpServer()).get('/rest/v1/attendance').set('Authorization', `Bearer ${managerBToken}`);
      expect(managerBList.status).toBe(200);
      expect(managerBList.body.data).toEqual([]);
      expect(managerBList.body.total).toBe(0);
    });
  });

  it('a query with no tenant context bound returns zero rows', async () => {
    for (const table of await readyBusinessTables(adminDataSource, 'attendance')) {
      expect(await dataSource.manager.query(`SELECT * FROM ${table}`)).toEqual([]);
    }
  });

  it('clock-in and clock-out both write an audit entry attributing the real actor', async () => {
    const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
    const managerToken = await login(managerEmail);
    const staffA = await seedStaff(organisation, managerUserId);
    const staffAToken = await login(staffA.email, true);
    const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
    await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
    await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
    await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);

    const rows = await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: null, userId: staffA.userId, role: '' }, (manager) =>
      manager.query(
        `SELECT action, actor_user_id FROM core.audit_log WHERE organisation_id = $1 AND action IN ('attendance.clocked_in', 'attendance.clocked_out') ORDER BY created_at ASC`,
        [organisation.id],
      ),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].action).toBe('attendance.clocked_in');
    expect(rows[0].actor_user_id).toBe(staffA.userId);
    expect(rows[1].action).toBe('attendance.clocked_out');
    expect(rows[1].actor_user_id).toBe(staffA.userId);
  });

  describe('manager corrections', () => {
    it('correcting clockOutAt without a reason is rejected by DTO validation (400)', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      const clockOutRes = await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/attendance/${clockOutRes.body.id}/correct`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ field: 'breakMinutes', newValue: '30' });
      expect(res.status).toBe(400);
    });

    it('a manager corrects breakMinutes with a reason — recomputes workedMinutes, records the correction, and requires review', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      const clockOutRes = await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);
      const workedBeforeCorrection = clockOutRes.body.workedMinutes as number;

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/attendance/${clockOutRes.body.id}/correct`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ field: 'breakMinutes', newValue: '30', reason: '30 minute meal break confirmed with venue' });
      expect(res.status).toBe(201);
      expect(res.body.breakMinutes).toBe(30);
      expect(res.body.status).toBe('under_review');
      expect(res.body.workedMinutes).toBe(Math.max(0, workedBeforeCorrection - 30));

      const corrections = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: venue.workspaceId!, userId: managerUserId, role: '' },
        (manager) => manager.query(`SELECT field, old_value, new_value, reason FROM ${businessTables(manager).attendance_correction} WHERE attendance_id = $1`, [clockOutRes.body.id]),
      );
      expect(corrections).toHaveLength(1);
      expect(corrections[0].field).toBe('breakMinutes');
      expect(corrections[0].new_value).toBe('30');
    });

    it('a Manager cannot correct another Manager\'s Staff attendance — 404, not 403', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerAToken = await login(managerEmail);
      const managerBEmail = await seedSecondManager(organisation);
      const managerBToken = await login(managerBEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerAToken);
      await confirmShiftForStaff(managerAToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      const clockOutRes = await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);

      const res = await request(app.getHttpServer())
        .post(`/rest/v1/attendance/${clockOutRes.body.id}/correct`)
        .set('Authorization', `Bearer ${managerBToken}`)
        .send({ field: 'breakMinutes', newValue: '30', reason: 'attempted cross-manager correction' });
      expect(res.status).toBe(404);
    });
  });

  describe('report finalisation', () => {
    it('finalising a report while a staff member is still clocked in is rejected', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);

      const res = await request(app.getHttpServer())
        .patch(`/rest/v1/attendance/report/shift/${shiftId}/finalise`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(res.status).toBe(409);
    });

    it('finalising after everyone has clocked out AND every attendance review is completed succeeds and approves every attendance row', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);

      // Clocked out is not enough: the attendance review gate (owner brief 2026-10-18) refuses with the remaining count.
      const early = await request(app.getHttpServer())
        .patch(`/rest/v1/attendance/report/shift/${shiftId}/finalise`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(early.status).toBe(409);
      expect(early.body.message).toMatch(/1 attendance review/);
      const reviewed = await request(app.getHttpServer())
        .post(`/rest/v1/attendance/report/shift/${shiftId}/staff/${staffA.staffProfileId}/attendance-review`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(reviewed.status).toBe(200);
      expect(reviewed.body).toMatchObject({ finalisable: true, reviewsRemaining: 0 });

      const res = await request(app.getHttpServer())
        .patch(`/rest/v1/attendance/report/shift/${shiftId}/finalise`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.reportStatus).toBe('finalised');
      expect(res.body.staff).toHaveLength(1);
      expect(res.body.staff[0].attendanceStatus).toBe('approved');
    });

    it('race: a staff QR clock-out and a manager forgotten-clock-out recovery sent together just after the grace leave ONE consistent attendance', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      expect((await clockIn(staffAToken, organisation, venue, managerUserId, shiftId)).status).toBe(201);
      // Since 2026-11-14 the staff clock-out window and the manager recovery share ONE grace (120 min after the staff
      // member's own end; the recovery opens strictly after it), so they no longer overlap. Ended 121 min ago: the staff
      // clock-out is refused (window closed) and the manager's recovery lands, both sent at the same moment.
      await adminDataSource.query(`UPDATE ${businessTable(venue.workspaceId!, 'shift')} SET starts_at = now() - interval '9 hours 1 minute', ends_at = now() - interval '121 minutes' WHERE id = $1`, [shiftId]);
      await adminDataSource.query(`UPDATE ${businessTable(venue.workspaceId!, 'shift_assignment')} SET period = tstzrange(now() - interval '9 hours 1 minute', now() - interval '121 minutes', '[)') WHERE shift_id = $1`, [shiftId]);
      await adminDataSource.query(`UPDATE ${businessTable(venue.workspaceId!, 'attendance')} SET clock_in_at = now() - interval '8 hours 56 minutes' WHERE shift_id = $1`, [shiftId]);
      const [{ id: attendanceId }] = await adminDataSource.query(`SELECT id FROM ${businessTable(venue.workspaceId!, 'attendance')} WHERE shift_id = $1`, [shiftId]);
      const recovered = new Date(Date.now() - 125 * 60_000).toISOString();

      const [staffOut, managerFix] = await Promise.all([
        clockOut(staffAToken, organisation, venue, managerUserId, shiftId),
        request(app.getHttpServer())
          .post(`/rest/v1/attendance/${attendanceId}/correct`)
          .set('Authorization', `Bearer ${managerToken}`)
          .send({ field: 'clockOutAt', newValue: recovered, reason: 'Staff forgot to clock out; departure confirmed by the manager.' }),
      ]);
      // The manager's correction always lands (recovery, or a normal correction after the staff clock-out); the staff
      // clock-out either won the row lock or is refused because nothing is open any more — never a second clock-out.
      expect(managerFix.status).toBeLessThan(300);
      expect([200, 201, 404, 409]).toContain(staffOut.status);
      const rows = await adminDataSource.query(
        `SELECT status, clock_in_at, clock_out_at, break_minutes, worked_minutes, clock_out_method FROM ${businessTable(venue.workspaceId!, 'attendance')} WHERE shift_id = $1`, [shiftId]);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row.status).toBe('under_review');
      expect(row.clock_out_at.toISOString()).toBe(recovered);
      // Derived figures always match the stored timestamps (shared duration rules: span minus the effective break).
      const span = Math.round((row.clock_out_at.getTime() - row.clock_in_at.getTime()) / 60_000);
      expect(row.worked_minutes).toBeGreaterThan(0);
      expect(row.worked_minutes).toBeLessThanOrEqual(span);
      const [{ n }] = await adminDataSource.query(`SELECT count(*)::int AS n FROM ${businessTable(venue.workspaceId!, 'attendance_correction')} WHERE attendance_id = $1`, [attendanceId]);
      expect(n).toBe(1);
    });

    it('five concurrent Finalise & send requests finalise once: one signer/time, one audit entry', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      await clockOut(staffAToken, organisation, venue, managerUserId, shiftId);
      expect((await request(app.getHttpServer())
        .post(`/rest/v1/attendance/report/shift/${shiftId}/staff/${staffA.staffProfileId}/attendance-review`)
        .set('Authorization', `Bearer ${managerToken}`)).status).toBe(200);

      const replies = await Promise.all(Array.from({ length: 5 }, () =>
        request(app.getHttpServer()).patch(`/rest/v1/attendance/report/shift/${shiftId}/finalise`).set('Authorization', `Bearer ${managerToken}`)));
      expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      const reports = await adminDataSource.query(`SELECT status, finalised_at, finalised_by, final_pdf_sent_at FROM ${businessTable(venue.workspaceId!, 'shift_report')} WHERE shift_id = $1`, [shiftId]);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ status: 'finalised', finalised_by: managerUserId, final_pdf_sent_at: null });
      expect(new Set(replies.map((r) => r.body.finalisedAt)).size).toBe(1);
      const [{ n }] = await adminDataSource.query(
        `SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'attendance.report_finalised' AND organisation_id = $1`, [organisation.id]);
      expect(n).toBe(1);
    });

    it('a Venue Manager sees the report for their assigned venue via GET /attendance/report/shift/:shiftId', async () => {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);

      const res = await request(app.getHttpServer())
        .get(`/rest/v1/attendance/report/shift/${shiftId}`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.staff).toHaveLength(1);
      expect(res.body.staff[0].attendanceStatus).toBe('clocked_in');
    });
  });

  describe('venue geofence configuration drives attendance (configured through the real Venue API, not the DB)', () => {
    /** Internal Manager creates the venue through POST /venues with a real location, radius and enforcement, then reloads it — the same Venue row attendance will read. */
    async function createConfiguredVenue(organisation: Organisation, managerToken: string, managerUserId: string, extra: Record<string, unknown> = {}): Promise<Venue> {
      const res = await request(app.getHttpServer())
        .post('/rest/v1/venues')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ name: `Geo Venue ${randomUUID().slice(0, 6)}`, type: 'hotel', lat: VENUE_LAT, lng: VENUE_LNG, geofenceRadiusM: 100, enforceGeofence: true, ...extra });
      expect(res.status).toBe(201);
      return tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: res.body.workspaceId, userId: managerUserId, role: '' },
        (manager) => manager.findOneByOrFail(Venue, { id: res.body.id }),
      );
    }
    const patchVenue = (managerToken: string, venueId: string, body: object) =>
      request(app.getHttpServer()).patch(`/rest/v1/venues/${venueId}`).set('Authorization', `Bearer ${managerToken}`).send(body);
    // ~1.1 km north of the venue — far outside a 100m radius.
    const OUTSIDE = { lat: VENUE_LAT + 0.01, lng: VENUE_LNG, accuracyM: 5 };
    const INSIDE = { lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 5 };

    async function setup() {
      const { organisation, managerEmail, managerUserId } = await seedOrg();
      const managerToken = await login(managerEmail);
      const venue = await createConfiguredVenue(organisation, managerToken, managerUserId);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const shiftId = await makeAndPublishShift(organisation, venue, managerToken);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      return { organisation, managerToken, managerUserId, venue, staffAToken, shiftId };
    }

    it('Staff outside the saved radius is rejected (OUTSIDE_GEOFENCE); the same Staff inside the radius is accepted and marked location-verified', async () => {
      const { organisation, managerUserId, venue, staffAToken, shiftId } = await setup();

      const outside = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, OUTSIDE);
      expect(outside.status).toBe(409);
      expect(outside.body.code).toBe('OUTSIDE_GEOFENCE');

      const inside = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, INSIDE);
      expect(inside.status).toBe(201);
      expect(inside.body.locationVerified).toBe(true);
    });

    it('the Manager editing the radius through the Venue API changes what attendance accepts (100m -> 5km lets the 1.1km-away point in)', async () => {
      const { organisation, managerToken, managerUserId, venue, staffAToken, shiftId } = await setup();
      expect((await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, OUTSIDE)).status).toBe(409);

      expect((await patchVenue(managerToken, venue.id, { geofenceRadiusM: 5000 })).status).toBe(200);

      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, OUTSIDE);
      expect(res.status).toBe(201);
      expect(res.body.locationVerified).toBe(true);
    });

    it('the Manager disabling enforcement through the Venue API makes attendance skip the location check (no location needed, not marked verified)', async () => {
      const { organisation, managerToken, managerUserId, venue, staffAToken, shiftId } = await setup();
      expect((await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, OUTSIDE)).status).toBe(409);

      expect((await patchVenue(managerToken, venue.id, { enforceGeofence: false })).status).toBe(200);

      // Not even a location is required any more — the check is skipped, QR/time/assignment checks still apply.
      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId);
      expect(res.status).toBe(201);
      expect(res.body.locationVerified).toBe(false);
    });

    it('Staff cannot supply their own venue coordinates/radius — venueLat/venueLng/venueRadius are rejected outright', async () => {
      const { organisation, managerUserId, venue, staffAToken, shiftId } = await setup();
      const res = await clockIn(staffAToken, organisation, venue, managerUserId, shiftId, { ...OUTSIDE, venueLat: OUTSIDE.lat, venueLng: OUTSIDE.lng, venueRadius: 999999 });
      expect(res.status).toBe(400);
    });
  });

  describe('per-user rate limiting on clock actions', () => {
    it('an 11th clock action from the same Staff account within a minute is throttled (429), independent of the global per-IP limit', async () => {
      // Mirrors rate-limiting.integration.spec.ts's own pattern: flips the
      // Jest-only rate-limit bypass off for just this one test, restored
      // immediately after — every other test in this file keeps running
      // with rate limiting disabled, matching every other suite.
      const originalFlag = process.env.RAB_DISABLE_RATE_LIMIT;
      process.env.RAB_DISABLE_RATE_LIMIT = 'false';
      try {
        const { organisation, managerUserId } = await seedOrg();
        const staffA = await seedStaff(organisation, managerUserId);
        const staffAToken = await login(staffA.email, true);

        // No active attendance exists, so every call 404s from the service
        // — irrelevant here: AttendancePerUserThrottleGuard runs (and
        // counts) BEFORE the controller method, regardless of what the
        // business logic would eventually return.
        const attempt = () =>
          request(app.getHttpServer())
            .post('/rest/v1/attendance/geofence-exit')
            .set('Authorization', `Bearer ${staffAToken}`)
            .send({ lat: VENUE_LAT, lng: VENUE_LNG, accuracyM: 5 });

        for (let i = 0; i < 10; i++) {
          const res = await attempt();
          expect(res.status).not.toBe(429);
        }
        const eleventh = await attempt();
        expect(eleventh.status).toBe(429);
      } finally {
        process.env.RAB_DISABLE_RATE_LIMIT = originalFlag;
        // Real throttling counted this test's logins against the shared IP bucket — clear it so the next suite starts clean.
        await clearThrottleState(throttlerRedis);
      }
    }, 30_000);
  });

  /**
   * Q4 (SQL-REVIEW §138, owner H154): the staff clock-in holds the shift row FOR KEY SHARE, and the shift cancel takes it FOR
   * UPDATE before its claim. A second connection (the fixture superuser) stands in for the other side of each race and holds
   * its lock in an open transaction, so every ordering is deterministic: no sleeps decide an outcome, the "still waiting"
   * check only confirms a request has not finished while the lock is held.
   */
  describe('Q4 shift-row lock (§138)', () => {
    const HOLD_MS = 700;

    /** Resolves to the response, or to 'waiting' if it has not finished within `ms` (the request keeps running). */
    function within<T>(p: Promise<T>, ms: number): Promise<T | 'waiting'> {
      // The timer is cleared as soon as either side settles, so no timer outlives the test (Jest would wait for it at exit).
      let timer: NodeJS.Timeout | undefined;
      const waiting = new Promise<'waiting'>((resolve) => (timer = setTimeout(() => resolve('waiting'), ms)));
      return Promise.race([p, waiting]).finally(() => clearTimeout(timer));
    }

    /** An open superuser transaction on its own connection, holding `lockSql` on the shift row until release(). */
    async function holdShiftLock(shiftId: string, lockSql: (table: string) => string, then?: { sql: (table: string) => string; params: unknown[] }) {
      const table = await businessTableOf(adminDataSource, 'shift', shiftId);
      const runner = adminDataSource.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      const rows = (await runner.query(lockSql(table), [shiftId])) as unknown[];
      expect(rows).toHaveLength(1);
      if (then) await runner.query(then.sql(table), then.params);
      return {
        table,
        release: async () => {
          try {
            await runner.commitTransaction();
          } finally {
            await runner.release();
          }
        },
      };
    }

    async function twoStaffOnOneShift() {
      const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
      const managerToken = await login(managerEmail);
      const staffA = await seedStaff(organisation, managerUserId);
      const staffB = await seedStaff(organisation, managerUserId);
      const staffAToken = await login(staffA.email, true);
      const staffBToken = await login(staffB.email, true);
      const shiftId = await makeAndPublishShiftAt(organisation, venue, managerToken, new Date(Date.now() - 5 * 60 * 1000), new Date(Date.now() + 8 * 3600 * 1000), 2);
      await confirmShiftForStaff(managerToken, staffAToken, staffA.staffProfileId, shiftId);
      await confirmShiftForStaff(managerToken, staffBToken, staffB.staffProfileId, shiftId);
      return { organisation, managerToken, managerUserId, venue, staffA, staffB, staffAToken, staffBToken, shiftId };
    }

    async function attendanceCount(organisation: Organisation, venue: Venue, managerUserId: string, staffProfileId: string): Promise<number> {
      const rows = await tenantContext.runInTenantContext(
        { organisationId: organisation.id, workspaceId: venue.workspaceId!, userId: managerUserId, role: '' },
        (manager) => manager.query(`SELECT count(*)::int AS n FROM ${businessTables(manager).attendance} WHERE staff_profile_id = $1`, [staffProfileId]),
      );
      return rows[0].n as number;
    }

    const KEY_SHARE = (t: string) => `SELECT 1 FROM ${t} WHERE id = $1 FOR KEY SHARE`;
    const FOR_UPDATE = (t: string) => `SELECT status FROM ${t} WHERE id = $1 FOR UPDATE`;

    it('clock-ins on one shift do not queue: another clock-in in flight (FOR KEY SHARE held) does not make this one wait', async () => {
      const s = await twoStaffOnOneShift();
      const inFlight = await holdShiftLock(s.shiftId, KEY_SHARE);
      try {
        // The first clock-in on the shift also flips it to in_progress (a non-key UPDATE): that does not conflict either.
        const res = await within(clockIn(s.staffBToken, s.organisation, s.venue, s.managerUserId, s.shiftId), 10_000);
        expect(res).not.toBe('waiting');
        expect((res as request.Response).status).toBe(201);
      } finally {
        await inFlight.release();
      }
      const [{ status }] = await adminDataSource.query(`SELECT status FROM ${inFlight.table} WHERE id = $1`, [s.shiftId]);
      expect(status).toBe('in_progress');
    });

    it('two first clock-ins at once on a shift not yet started: both succeed, no deadlock, the shift is in_progress', async () => {
      const s = await twoStaffOnOneShift();
      const [a, b] = await Promise.all([
        clockIn(s.staffAToken, s.organisation, s.venue, s.managerUserId, s.shiftId),
        clockIn(s.staffBToken, s.organisation, s.venue, s.managerUserId, s.shiftId),
      ]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const table = await businessTableOf(adminDataSource, 'shift', s.shiftId);
      const [{ status }] = await adminDataSource.query(`SELECT status FROM ${table} WHERE id = $1`, [s.shiftId]);
      expect(status).toBe('in_progress');
    });

    it('a shift cancel waits for an in-flight clock-in on a running shift, then cancels', async () => {
      const s = await twoStaffOnOneShift();
      expect((await clockIn(s.staffAToken, s.organisation, s.venue, s.managerUserId, s.shiftId)).status).toBe(201); // now in_progress
      const inFlight = await holdShiftLock(s.shiftId, KEY_SHARE);
      const cancel = Promise.resolve(
        request(app.getHttpServer()).post(`/rest/v1/shifts/${s.shiftId}/cancel`).set('Authorization', `Bearer ${s.managerToken}`).send({ reason: 'q4 race' }),
      );
      try {
        // Without the cancel's FOR UPDATE its claim (a non-key UPDATE) would not conflict with FOR KEY SHARE and would finish here.
        expect(await within(cancel, HOLD_MS)).toBe('waiting');
      } finally {
        await inFlight.release();
      }
      expect((await cancel).status).toBe(201);
    });

    it('a clock-in waits for an in-flight cancel, then is refused (409) and writes no attendance', async () => {
      const s = await twoStaffOnOneShift();
      expect((await clockIn(s.staffAToken, s.organisation, s.venue, s.managerUserId, s.shiftId)).status).toBe(201); // now in_progress
      const qrToken = await signQr(s.organisation, s.venue.workspaceId ?? null, s.managerUserId, s.shiftId);
      // The cancel side: the row FOR UPDATE, then the cancel's own claim, still uncommitted.
      const cancelling = await holdShiftLock(
        s.shiftId,
        FOR_UPDATE,
        {
          sql: (t) =>
            `UPDATE ${t} SET status = 'cancelled', cancelled_reason = 'q4 race', cancelled_by = $2, cancelled_at = now(), updated_at = now() WHERE id = $1 AND status = 'in_progress'`,
          params: [s.shiftId, s.managerUserId],
        },
      );
      const clockInB = Promise.resolve(clockIn(s.staffBToken, s.organisation, s.venue, s.managerUserId, s.shiftId, { qrToken }));
      try {
        expect(await within(clockInB, HOLD_MS)).toBe('waiting');
      } finally {
        await cancelling.release();
      }
      expect((await clockInB).status).toBe(409);
      expect(await attendanceCount(s.organisation, s.venue, s.managerUserId, s.staffB.staffProfileId)).toBe(0);
    });

    it("completion's lock (lockShiftRow, FOR UPDATE) waits for an in-flight clock-in", async () => {
      const s = await twoStaffOnOneShift();
      expect((await clockIn(s.staffAToken, s.organisation, s.venue, s.managerUserId, s.shiftId)).status).toBe(201);
      const inFlight = await holdShiftLock(s.shiftId, KEY_SHARE);
      const completion = tenantContext.runInTenantContext(
        { organisationId: s.organisation.id, workspaceId: s.venue.workspaceId!, userId: s.managerUserId, role: '' },
        (manager) => completeShiftIfSettled(manager, s.organisation.id, s.shiftId),
      );
      try {
        expect(await within(completion, HOLD_MS)).toBe('waiting');
      } finally {
        await inFlight.release();
      }
      // Staff B's confirmed seat is still open, so the roll-up correctly leaves the shift running.
      expect(await completion).toBe(false);
    });

    /**
     * Owner H154 (2026-12-28 09:00), the four proofs before merge, each on a whole roster booked on ONE shift:
     *   1. the roster clocks in without queuing behind each other;
     *   2. a cancel during the rush either waits or makes the clock-ins fail cleanly;
     *   3. nobody can clock in on a cancelled shift;
     *   4. no deadlocks and no double clock-ins.
     * The 50 / 200 timings come from the #590 harness (ci-perf-smoke single-shift); these tests prove the behaviour on every
     * supported PostgreSQL major (ci-twenty-tests runs this describe on 16, 17 and 18). "Cleanly" means a 409 and nothing
     * written: a deadlock (40P01) or any other database error would surface as a 500, which no assertion here accepts.
     */
    describe('owner H154: a roster rush on one shift', () => {
      const ROSTER = 12;
      const RUSH_MS = 60_000;

      type Member = { email: string; staffProfileId: string; userId: string; token: string };

      /** ROSTER staff, each with a confirmed seat on one shift that started 5 minutes ago (no one clocked in yet). */
      async function rosterOnOneShift(n = ROSTER) {
        const { organisation, managerEmail, managerUserId, venue } = await seedOrg();
        const managerToken = await login(managerEmail);
        const staff: Member[] = [];
        for (let i = 0; i < n; i++) {
          const s = await seedStaff(organisation, managerUserId);
          staff.push({ ...s, token: await login(s.email, true) });
        }
        const shiftId = await makeAndPublishShiftAt(organisation, venue, managerToken, new Date(Date.now() - 5 * 60 * 1000), new Date(Date.now() + 8 * 3600 * 1000), n);
        await bookBeforeDeadline(adminDataSource, shiftId, async () => {
          for (const s of staff) await sendAcceptConfirm(managerToken, s.token, s.staffProfileId, shiftId);
        });
        const shiftTable = await businessTableOf(adminDataSource, 'shift', shiftId);
        // Bookings made before Check In shipped, as confirmShiftForStaff above (fixture only).
        await adminDataSource.query(`UPDATE ${siblingTable(shiftTable, 'shift_assignment')} SET check_in_required = false WHERE shift_id = $1`, [shiftId]);
        const qrToken = await signQr(organisation, venue.workspaceId ?? null, managerUserId, shiftId);
        const rush = (members: Member[]) =>
          members.map((m) => Promise.resolve(clockIn(m.token, organisation, venue, managerUserId, shiftId, { qrToken })));
        const cancel = () =>
          Promise.resolve(request(app.getHttpServer()).post(`/rest/v1/shifts/${shiftId}/cancel`).set('Authorization', `Bearer ${managerToken}`).send({ reason: 'h154 rush' }));
        /** Attendance rows per staff profile on this shift (superuser fixture read). */
        const rowsByStaff = async (): Promise<Map<string, number>> => {
          const rows = await adminDataSource.query<Array<{ staff_profile_id: string; n: number }>>(
            `SELECT staff_profile_id, count(*)::int AS n FROM ${siblingTable(shiftTable, 'attendance')} WHERE shift_id = $1 GROUP BY staff_profile_id`,
            [shiftId],
          );
          return new Map(rows.map((r) => [r.staff_profile_id, r.n]));
        };
        const shiftStatus = async (): Promise<string> => (await adminDataSource.query(`SELECT status FROM ${shiftTable} WHERE id = $1`, [shiftId]))[0].status;
        return { organisation, venue, managerUserId, managerToken, staff, shiftId, shiftTable, qrToken, rush, cancel, rowsByStaff, shiftStatus };
      }

      /** Backends of this database waiting on a lock while running the cancel's shift-row FOR UPDATE (lockShiftRow). */
      async function cancelLockWaiters(): Promise<number> {
        const [{ n }] = await adminDataSource.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE 'SELECT status FROM %."shift" WHERE id = $1 AND organisation_id = $2 FOR UPDATE'`,
        );
        return n as number;
      }

      /** Polls `read` (every 100 ms, up to 10 s) until it returns `want`; returns the last value read. */
      async function eventually<T>(read: () => Promise<T>, want: T): Promise<T> {
        let last = await read();
        for (let i = 0; i < 100 && last !== want; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          last = await read();
        }
        return last;
      }

      const statuses = (responses: request.Response[]) => responses.map((r) => r.status);

      // H154 B1 test-only statements (superuser fixture connection; sent to the lead before CI):
      // the gate as an in-flight clock-in holds it (shared), and as a cancel / rotation holds it (exclusive).
      const GATE_SHARED = (t: string) => `SELECT pg_advisory_xact_lock_shared(hashtextextended('shift-gate:' || id::text, 0)) FROM ${t} WHERE id = $1`;
      const GATE_EXCLUSIVE = (t: string) => `SELECT pg_advisory_xact_lock(hashtextextended('shift-gate:' || id::text, 0)) FROM ${t} WHERE id = $1`;
      /** Backends of this database waiting on an advisory lock (the shift gate is the only advisory lock these paths take). */
      async function advisoryWaiters(): Promise<number> {
        const [{ n }] = await adminDataSource.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
        );
        return n as number;
      }

      it('1. the roster clocks in without queuing: every clock-in finishes while another clock-in holds the shift row (first wave and running shift)', async () => {
        const r = await rosterOnOneShift();
        const firstWave = r.staff.slice(0, ROSTER / 2);
        const secondWave = r.staff.slice(ROSTER / 2);
        // An in-flight clock-in that has not committed: FOR KEY SHARE on the shift row, held across both waves.
        const inFlight = await holdShiftLock(r.shiftId, KEY_SHARE);
        try {
          // First wave: the shift has not started yet, so these also race the in_progress compare-and-set.
          const first = await within(Promise.all(r.rush(firstWave)), RUSH_MS);
          expect(first).not.toBe('waiting');
          expect(statuses(first as request.Response[])).toEqual(firstWave.map(() => 201));
          expect(await r.shiftStatus()).toBe('in_progress');
          // Second wave: the shift is running.
          const second = await within(Promise.all(r.rush(secondWave)), RUSH_MS);
          expect(second).not.toBe('waiting');
          expect(statuses(second as request.Response[])).toEqual(secondWave.map(() => 201));
        } finally {
          await inFlight.release();
        }
        const rows = await r.rowsByStaff();
        expect(r.staff.map((m) => rows.get(m.staffProfileId) ?? 0)).toEqual(r.staff.map(() => 1));
      }, 180_000);

      it('2a (B1). a cancel during the rush closes the shift gate: it waits only for the clock-in in flight; every clock-in started after it waits behind it, then is refused (409, nothing written)', async () => {
        const r = await rosterOnOneShift();
        const [opener, ...rest] = r.staff;
        expect((await Promise.all(r.rush([opener!])))[0]!.status).toBe(201); // the shift is running
        const after = rest.slice(0, 5); // within the app pool (10), so every one of them reaches the gate
        // A clock-in in flight, exactly as clockIn runs it: the gate (shared), then the shift row FOR KEY SHARE.
        const inFlight = await holdShiftLock(r.shiftId, GATE_SHARED, { sql: KEY_SHARE, params: [r.shiftId] });
        const cancel = r.cancel();
        let afterRes!: Promise<request.Response[]>;
        try {
          expect(await within(cancel, HOLD_MS)).toBe('waiting');
          expect(await eventually(advisoryWaiters, 1)).toBe(1); // the cancel waits on the gate
          afterRes = Promise.all(r.rush(after));
          expect(await within(afterRes, HOLD_MS)).toBe('waiting'); // not admitted: queued behind the waiting cancel
          expect(await eventually(advisoryWaiters, 1 + after.length)).toBe(1 + after.length);
          expect(await within(cancel, HOLD_MS)).toBe('waiting');
        } finally {
          await inFlight.release();
        }
        expect((await cancel).status).toBe(201);
        expect(await r.shiftStatus()).toBe('cancelled');
        expect(statuses(await afterRes)).toEqual(after.map(() => 409));
        const rows = await r.rowsByStaff();
        expect(rows.get(opener!.staffProfileId)).toBe(1);
        expect(after.map((m) => rows.get(m.staffProfileId) ?? 0)).toEqual(after.map(() => 0));
      }, 180_000);

      it('2b. a cancel in flight during the rush makes the clock-ins fail cleanly: they wait for it, then every one is a 409 with no attendance', async () => {
        const r = await rosterOnOneShift();
        const [opener, ...rest] = r.staff;
        expect((await Promise.all(r.rush([opener!])))[0]!.status).toBe(201); // the shift is running
        // The cancel side, exactly as SchedulingService.cancel runs it: the row FOR UPDATE, then its claim, not yet committed.
        const cancelling = await holdShiftLock(r.shiftId, FOR_UPDATE, {
          sql: (t) =>
            `UPDATE ${t} SET status = 'cancelled', cancelled_reason = 'h154 rush', cancelled_by = $2, cancelled_at = now(), updated_at = now() WHERE id = $1 AND status = 'in_progress'`,
          params: [r.shiftId, r.managerUserId],
        });
        const rush = Promise.all(r.rush(rest));
        try {
          expect(await within(rush, HOLD_MS)).toBe('waiting');
        } finally {
          await cancelling.release();
        }
        expect(statuses(await rush)).toEqual(rest.map(() => 409));
        const rows = await r.rowsByStaff();
        expect(rest.map((m) => rows.get(m.staffProfileId) ?? 0)).toEqual(rest.map(() => 0));
        expect(rows.get(opener!.staffProfileId)).toBe(1);
      }, 180_000);

      it.each([
        ['before the shift has a clock-in (first wave: the in_progress compare-and-set races the cancel)', false],
        ['on a running shift', true],
      ])('2c / 4. an unscripted rush with a cancel fired in the middle, %s: only 201 or 409, never a deadlock; the rows match the 201s; then nobody can clock in', async (_label, running) => {
        const r = await rosterOnOneShift();
        let members = r.staff;
        if (running) {
          expect((await Promise.all(r.rush([members[0]!])))[0]!.status).toBe(201);
          members = members.slice(1);
        }
        const half = Math.floor(members.length / 2);
        const early = r.rush(members.slice(0, half));
        const cancel = r.cancel();
        const late = r.rush(members.slice(half));
        const [clockIns, cancelRes] = await Promise.all([Promise.all([...early, ...late]), cancel]);
        expect(cancelRes.status).toBe(201);
        for (const res of clockIns) expect([201, 409]).toContain(res.status);
        const rows = await r.rowsByStaff();
        members.forEach((m, i) => expect(rows.get(m.staffProfileId) ?? 0).toBe(clockIns[i]!.status === 201 ? 1 : 0));
        expect(await r.shiftStatus()).toBe('cancelled');
        // 3. Nobody can clock in on the cancelled shift, whether they clocked in during the rush or not.
        const refused = members.filter((_m, i) => clockIns[i]!.status === 409);
        expect(statuses(await Promise.all(r.rush(refused)))).toEqual(refused.map(() => 409));
        expect([...(await r.rowsByStaff()).values()].reduce((a, b) => a + b, 0)).toBe([...rows.values()].reduce((a, b) => a + b, 0));
      }, 180_000);

      it('2d. randomised rounds (cancel at a random point of the rush): every recorded clock-in is earlier than the moment the cancel answered, and nothing is recorded after it', async () => {
        for (let round = 0; round < 3; round++) {
          const r = await rosterOnOneShift();
          const running = round % 2 === 1;
          let members = r.staff;
          if (running) {
            expect((await Promise.all(r.rush([members[0]!])))[0]!.status).toBe(201);
            members = members.slice(1);
          }
          const split = Math.floor(Math.random() * (members.length + 1));
          const pauseMs = Math.floor(Math.random() * 40);
          const early = r.rush(members.slice(0, split));
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
          const cancel = r.cancel().then((res) => ({ res, answeredAt: Date.now() }));
          const late = r.rush(members.slice(split));
          const [clockIns, { res: cancelRes, answeredAt }] = await Promise.all([Promise.all([...early, ...late]), cancel]);
          const label = `round ${round} (running=${running}, split=${split}, pause=${pauseMs} ms)`;
          expect({ label, status: cancelRes.status }).toEqual({ label, status: 201 });
          for (const res of clockIns) expect({ label, status: [201, 409].includes(res.status) }).toEqual({ label, status: true });
          // The invariant that holds (M-2): an admitted clock-in commits before the cancel's lock is granted, so its
          // clock_in_at (set before its commit) is earlier than the cancel's answer. Same process clock: the API runs here.
          for (const res of clockIns.filter((x) => x.status === 201)) expect(Date.parse(res.body.clockInAt)).toBeLessThanOrEqual(answeredAt);
          const rows = await r.rowsByStaff();
          members.forEach((m, i) => expect(rows.get(m.staffProfileId) ?? 0).toBe(clockIns[i]!.status === 201 ? 1 : 0));
          // Nothing is recorded after the cancel answered.
          expect(statuses(await Promise.all(r.rush(members)))).toEqual(members.map(() => 409));
          expect(await r.rowsByStaff()).toEqual(rows);
        }
      }, 600_000);

      it('5b. a clock-in into a shift that has just completed gets 409, and writes nothing', async () => {
        const r = await rosterOnOneShift(1);
        const [only] = r.staff;
        expect((await Promise.all(r.rush([only!])))[0]!.status).toBe(201);
        // The clock-out closes the last open seat, so completeShiftIfSettled (FOR UPDATE) completes the shift in the same transaction.
        expect((await clockOut(only!.token, r.organisation, r.venue, r.managerUserId, r.shiftId)).status).toBe(201);
        expect(await r.shiftStatus()).toBe('completed');
        const again = (await Promise.all(r.rush([only!])))[0]!;
        // The settled seat refuses it first ("not confirmed for you"); the shift-status check ("not open for attendance") backs it up.
        expect(again.status).toBe(409);
        expect(['This shift is not confirmed for you.', 'This shift is not open for attendance.']).toContain(again.body.message);
        expect((await r.rowsByStaff()).get(only!.staffProfileId)).toBe(1);
      }, 180_000);

      it('6 (B1). QR rotation closes the shift gate: it waits only for the clock-in in flight; an old-QR clock-in started after it waits, then is refused (revoked); the new QR is accepted', async () => {
        const r = await rosterOnOneShift(3);
        const [opener, late, fresh] = r.staff;
        expect((await Promise.all(r.rush([opener!])))[0]!.status).toBe(201); // running; r.qrToken is the pre-rotation QR
        const inFlight = await holdShiftLock(r.shiftId, GATE_SHARED, { sql: KEY_SHARE, params: [r.shiftId] });
        const rotation = Promise.resolve(
          request(app.getHttpServer()).post(`/rest/v1/shifts/${r.shiftId}/rotate-qr`).set('Authorization', `Bearer ${r.managerToken}`).send(),
        );
        let lateRes!: Promise<request.Response[]>;
        try {
          expect(await within(rotation, HOLD_MS)).toBe('waiting');
          expect(await eventually(advisoryWaiters, 1)).toBe(1); // the rotation waits on the gate
          lateRes = Promise.all(r.rush([late!])); // the old QR, started after the rotation was requested
          expect(await within(lateRes, HOLD_MS)).toBe('waiting');
          expect(await eventually(advisoryWaiters, 2)).toBe(2);
        } finally {
          await inFlight.release();
        }
        expect((await rotation).status).toBe(201);
        const [refused] = await lateRes;
        expect(refused!.status).toBe(409);
        expect(refused!.body).toMatchObject({ code: 'INVALID_QR', reason: 'revoked' });
        expect((await clockIn(fresh!.token, r.organisation, r.venue, r.managerUserId, r.shiftId)).status).toBe(201); // signs from the rotated row
        const rows = await r.rowsByStaff();
        expect(r.staff.map((m) => rows.get(m.staffProfileId) ?? 0)).toEqual([1, 0, 1]);
      }, 180_000);

      it('B1. the gate is tenant-scoped: a staff member clocking in with another organisation\'s shift id takes no gate (answers 404 at once, even while that gate is held exclusive)', async () => {
        const mine = await rosterOnOneShift(1);
        const theirs = await rosterOnOneShift(1);
        const held = await holdShiftLock(theirs.shiftId, GATE_EXCLUSIVE);
        try {
          const res = await within(
            Promise.resolve(clockIn(mine.staff[0]!.token, mine.organisation, mine.venue, mine.managerUserId, theirs.shiftId, { qrToken: 'irrelevant-404s-first' })),
            10_000,
          );
          expect(res).not.toBe('waiting'); // RLS hides the row, so the gate function never runs for it
          expect((res as request.Response).status).toBe(404);
        } finally {
          await held.release();
        }
        expect((await theirs.rowsByStaff()).size).toBe(0);
      }, 180_000);

      it('B1. randomised rounds: once the cancel has requested the gate (seen waiting, or answered), every clock-in started after that is refused; the rest are 201 or 409 and recorded before the cancel answered', async () => {
        for (let round = 0; round < 3; round++) {
          const r = await rosterOnOneShift();
          const running = round % 2 === 1;
          let members = r.staff;
          if (running) {
            expect((await Promise.all(r.rush([members[0]!])))[0]!.status).toBe(201);
            members = members.slice(1);
          }
          const split = 1 + Math.floor(Math.random() * (members.length - 1));
          const pauseMs = Math.floor(Math.random() * 30);
          const early = r.rush(members.slice(0, split));
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
          let settled = false;
          const cancel = r.cancel().then((res) => {
            settled = true;
            return { res, answeredAt: Date.now() };
          });
          // Wait until the cancel has requested the gate: an advisory-lock waiter exists (the cancel, or clock-ins behind it), or it answered.
          for (let i = 0; i < 500 && !settled && (await advisoryWaiters()) === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
          const lateMembers = members.slice(split);
          const late = r.rush(lateMembers);
          const [earlyRes, lateRes, { res: cancelRes, answeredAt }] = await Promise.all([Promise.all(early), Promise.all(late), cancel]);
          const label = `round ${round} (running=${running}, split=${split}, pause=${pauseMs} ms)`;
          expect({ label, status: cancelRes.status }).toEqual({ label, status: 201 });
          expect({ label, late: statuses(lateRes) }).toEqual({ label, late: lateMembers.map(() => 409) });
          for (const res of earlyRes) expect({ label, ok: [201, 409].includes(res.status) }).toEqual({ label, ok: true });
          for (const res of earlyRes.filter((x) => x.status === 201)) expect(Date.parse(res.body.clockInAt)).toBeLessThanOrEqual(answeredAt);
          const rows = await r.rowsByStaff();
          members.slice(0, split).forEach((m, i) => expect(rows.get(m.staffProfileId) ?? 0).toBe(earlyRes[i]!.status === 201 ? 1 : 0));
          expect(lateMembers.map((m) => rows.get(m.staffProfileId) ?? 0)).toEqual(lateMembers.map(() => 0));
        }
      }, 600_000);

      // H154 B1 residual (owner 2026-12-29 15:15): the two manager paths that create a clock-in pass the same gate.
      const ON_BEHALF_REASON = 'The staff member checked in at the door but their phone battery then died';
      const checkIn = (r: Awaited<ReturnType<typeof rosterOnOneShift>>, m: Member) =>
        Promise.resolve(request(app.getHttpServer()).post('/rest/v1/attendance/check-in').set('Authorization', `Bearer ${m.token}`).send({ shiftId: r.shiftId, qrToken: r.qrToken }));
      const clockInOnBehalf = (token: string, shiftId: string, m: Member) =>
        Promise.resolve(request(app.getHttpServer()).post(`/rest/v1/attendance/report/shift/${shiftId}/staff/${m.staffProfileId}/clock-in-on-behalf`)
          .set('Authorization', `Bearer ${token}`).send({ reason: ON_BEHALF_REASON }));
      /** Both punches, already past (4 and 1 minutes ago; the shift started at least 5 minutes ago), no break. */
      const recordAttendance = (token: string, shiftId: string, m: Member) =>
        Promise.resolve(request(app.getHttpServer()).post(`/rest/v1/attendance/report/shift/${shiftId}/staff/${m.staffProfileId}/record-attendance`)
          .set('Authorization', `Bearer ${token}`)
          .send({ clockInAt: new Date(Date.now() - 4 * 60_000).toISOString(), clockOutAt: new Date(Date.now() - 60_000).toISOString(), breakMinutes: 0, reasonCode: 'app_issue' }));
      const expectCancelledRefusal = (onBehalf: request.Response, recorded: request.Response, label = '') => {
        expect({ label, status: onBehalf.status, code: onBehalf.body.code }).toEqual({ label, status: 409, code: 'SHIFT_NOT_OPEN' });
        expect({ label, status: recorded.status, message: recorded.body.message }).toEqual({ label, status: 409, message: 'This shift was cancelled, so attendance cannot be recorded.' });
      };

      it('B1 residual. a cancel closes the gate for the manager paths too: a clock-in on behalf and a recorded attendance started after it wait behind it, then are refused (409); nothing is written', async () => {
        const r = await rosterOnOneShift(3);
        const [opener, onBehalfStaff, recordStaff] = r.staff as [Member, Member, Member];
        expect((await Promise.all(r.rush([opener])))[0]!.status).toBe(201); // the shift is running
        expect([200, 201]).toContain((await checkIn(r, onBehalfStaff)).status); // the on-behalf presence proof
        const inFlight = await holdShiftLock(r.shiftId, GATE_SHARED, { sql: KEY_SHARE, params: [r.shiftId] });
        const cancel = r.cancel();
        let managerRes!: Promise<request.Response[]>;
        try {
          expect(await within(cancel, HOLD_MS)).toBe('waiting');
          expect(await eventually(advisoryWaiters, 1)).toBe(1); // the cancel waits on the gate
          managerRes = Promise.all([clockInOnBehalf(r.managerToken, r.shiftId, onBehalfStaff), recordAttendance(r.managerToken, r.shiftId, recordStaff)]);
          expect(await within(managerRes, HOLD_MS)).toBe('waiting'); // not admitted: queued behind the waiting cancel
          expect(await eventually(advisoryWaiters, 3)).toBe(3);
        } finally {
          await inFlight.release();
        }
        expect((await cancel).status).toBe(201);
        expect(await r.shiftStatus()).toBe('cancelled');
        const [onBehalf, recorded] = await managerRes;
        expectCancelledRefusal(onBehalf!, recorded!);
        const rows = await r.rowsByStaff();
        expect(rows.get(opener.staffProfileId)).toBe(1);
        expect([rows.get(onBehalfStaff.staffProfileId) ?? 0, rows.get(recordStaff.staffProfileId) ?? 0]).toEqual([0, 0]);
      }, 180_000);

      it("B1 residual. the manager paths' gate is tenant-scoped: another organisation's manager naming this shift takes no gate and gets 404 at once on both paths, even while this shift's gate is held exclusive", async () => {
        const mine = await rosterOnOneShift(2);
        const theirs = await rosterOnOneShift(1);
        const [a, b] = mine.staff as [Member, Member];
        expect([200, 201]).toContain((await checkIn(mine, a)).status);
        const held = await holdShiftLock(mine.shiftId, GATE_EXCLUSIVE);
        try {
          const res = await within(Promise.all([clockInOnBehalf(theirs.managerToken, mine.shiftId, a), recordAttendance(theirs.managerToken, mine.shiftId, b)]), 10_000);
          expect(res).not.toBe('waiting'); // their gate statement finds no row (RLS and organisation_id), so no gate is requested
          expect((res as request.Response[]).map((x) => [x.status, x.body.message])).toEqual([[404, 'Shift not found.'], [404, 'Shift not found.']]);
        } finally {
          await held.release();
        }
        expect((await mine.rowsByStaff()).size).toBe(0);
      }, 180_000);

      it('B1 residual. randomised mixed rush (staff clock-ins, a clock-in on behalf, a recorded attendance, a cancel at a random point): no 5xx (no deadlock), at most one attendance per seat, and nothing admitted once the cancel has requested the gate', async () => {
        for (let round = 0; round < 3; round++) {
          const r = await rosterOnOneShift(8);
          const [opener, ...others] = r.staff as Member[];
          expect((await Promise.all(r.rush([opener!])))[0]!.status).toBe(201); // the shift is running
          const onBehalfStaff = others.pop()!;
          const recordStaff = others.pop()!;
          expect([200, 201]).toContain((await checkIn(r, onBehalfStaff)).status);
          type Job = { m: Member; kind: 'staff' | 'onBehalf' | 'record'; run: () => Promise<request.Response> };
          const staffJobs = others.map((m): Job => ({ m, kind: 'staff', run: () => r.rush([m])[0]! }));
          const managerJobs: Job[] = [
            { m: onBehalfStaff, kind: 'onBehalf', run: () => clockInOnBehalf(r.managerToken, r.shiftId, onBehalfStaff) },
            { m: recordStaff, kind: 'record', run: () => recordAttendance(r.managerToken, r.shiftId, recordStaff) },
          ];
          if (Math.random() < 0.5) managerJobs.reverse();
          // At most ONE manager job starts before the cancel: two would also wait for each other on the report lock (an
          // advisory lock too), and the wait below must see only waits behind the cancel's gate request.
          const managerEarly = Math.floor(Math.random() * 2);
          const staffSplit = Math.floor(Math.random() * (staffJobs.length + 1));
          const jobs = [...staffJobs.slice(0, staffSplit), ...managerJobs.slice(0, managerEarly), ...staffJobs.slice(staffSplit), ...managerJobs.slice(managerEarly)];
          const split = staffSplit + managerEarly;
          const pauseMs = Math.floor(Math.random() * 30);
          const early = jobs.slice(0, split).map((j) => j.run());
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
          let settled = false;
          const cancel = r.cancel().then((res) => {
            settled = true;
            return res;
          });
          for (let i = 0; i < 500 && !settled && (await advisoryWaiters()) === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
          const lateJobs = jobs.slice(split);
          const late = lateJobs.map((j) => j.run());
          const [earlyRes, lateRes, cancelRes] = await Promise.all([Promise.all(early), Promise.all(late), cancel]);
          const label = `round ${round} (split=${split}, pause=${pauseMs} ms, order=${jobs.map((j) => j.kind).join(',')})`;
          expect({ label, status: cancelRes.status }).toEqual({ label, status: 201 });
          for (const res of [...earlyRes, ...lateRes]) expect({ label, below500: res.status < 500 }).toEqual({ label, below500: true });
          const ok = (j: Job) => (j.kind === 'staff' ? 201 : 200);
          jobs.slice(0, split).forEach((j, i) => expect({ label, kind: j.kind, status: [ok(j), 409].includes(earlyRes[i]!.status) }).toEqual({ label, kind: j.kind, status: true }));
          lateJobs.forEach((j, i) => expect({ label, kind: j.kind, status: lateRes[i]!.status }).toEqual({ label, kind: j.kind, status: 409 }));
          const rows = await r.rowsByStaff();
          jobs.slice(0, split).forEach((j, i) => expect({ label, kind: j.kind, rows: rows.get(j.m.staffProfileId) ?? 0 }).toEqual({ label, kind: j.kind, rows: earlyRes[i]!.status === ok(j) ? 1 : 0 }));
          lateJobs.forEach((j) => expect({ label, kind: j.kind, rows: rows.get(j.m.staffProfileId) ?? 0 }).toEqual({ label, kind: j.kind, rows: 0 }));
          // After the cancel answered, every path is refused and nothing changes.
          const [onBehalfAgain, recordAgain] = await Promise.all([clockInOnBehalf(r.managerToken, r.shiftId, onBehalfStaff), recordAttendance(r.managerToken, r.shiftId, recordStaff)]);
          if ((rows.get(onBehalfStaff.staffProfileId) ?? 0) === 0) expect({ label, status: onBehalfAgain.status, code: onBehalfAgain.body.code }).toEqual({ label, status: 409, code: 'SHIFT_NOT_OPEN' });
          else expect({ label, status: onBehalfAgain.status }).toEqual({ label, status: 409 });
          expect({ label, status: recordAgain.status }).toEqual({ label, status: 409 });
          expect(statuses(await Promise.all(r.rush(others)))).toEqual(others.map(() => 409));
          expect(await r.rowsByStaff()).toEqual(rows);
        }
      }, 600_000);

      const SHIFT_BUSY = { code: 'SHIFT_BUSY', message: 'Staff are clocking in on this shift right now. Try again in a few seconds.' };
      // Longer than the runtime statement / query timeout (30 s), so the waiting lock statement is cancelled.
      const PAST_TIMEOUT_MS = 50_000;

      it('A0. a cancel that waits out the statement timeout behind a rush (no gap) gets 409 SHIFT_BUSY; nothing changes, and a retry after the gap cancels', async () => {
        const r = await rosterOnOneShift(2);
        expect((await Promise.all(r.rush([r.staff[0]!])))[0]!.status).toBe(201); // running
        const inFlight = await holdShiftLock(r.shiftId, KEY_SHARE); // a clock-in that never finishes: no gap
        let busy!: request.Response | 'waiting';
        try {
          busy = await within(r.cancel(), PAST_TIMEOUT_MS);
        } finally {
          await inFlight.release();
        }
        expect(busy).not.toBe('waiting');
        expect((busy as request.Response).status).toBe(409);
        expect((busy as request.Response).body).toMatchObject(SHIFT_BUSY);
        expect(await r.shiftStatus()).toBe('in_progress');
        expect((await Promise.all(r.rush([r.staff[1]!])))[0]!.status).toBe(201); // the shift really was left as it was
        expect((await r.cancel()).status).toBe(201);
      }, 180_000);

      it('A0. a QR rotation that waits out the statement timeout behind a rush gets 409 SHIFT_BUSY; qr_version is unchanged, and a retry after the gap rotates', async () => {
        const r = await rosterOnOneShift(1);
        expect((await Promise.all(r.rush([r.staff[0]!])))[0]!.status).toBe(201); // running
        const rotate = () =>
          Promise.resolve(request(app.getHttpServer()).post(`/rest/v1/shifts/${r.shiftId}/rotate-qr`).set('Authorization', `Bearer ${r.managerToken}`).send());
        const [before] = await adminDataSource.query(`SELECT qr_version FROM ${await businessTableOf(adminDataSource, 'shift', r.shiftId)} WHERE id = $1`, [r.shiftId]);
        const inFlight = await holdShiftLock(r.shiftId, KEY_SHARE);
        let busy!: request.Response | 'waiting';
        try {
          busy = await within(rotate(), PAST_TIMEOUT_MS);
        } finally {
          await inFlight.release();
        }
        expect(busy).not.toBe('waiting');
        expect((busy as request.Response).status).toBe(409);
        expect((busy as request.Response).body).toMatchObject(SHIFT_BUSY);
        const [after] = await adminDataSource.query(`SELECT qr_version FROM ${await businessTableOf(adminDataSource, 'shift', r.shiftId)} WHERE id = $1`, [r.shiftId]);
        expect(after.qr_version).toBe(before.qr_version);
        const retried = await rotate();
        expect(retried.status).toBe(201);
        expect(retried.body.qrVersion).toBe(before.qr_version + 1);
      }, 180_000);

      it('4. no deadlocks and no double clock-ins: every member sends two clock-ins at once on a shift not yet started; exactly one succeeds each', async () => {
        const r = await rosterOnOneShift();
        const twice = [...r.staff, ...r.staff];
        const res = await within(Promise.all(r.rush(twice)), RUSH_MS);
        expect(res).not.toBe('waiting');
        const all = res as request.Response[];
        for (const x of all) expect([201, 409]).toContain(x.status);
        r.staff.forEach((_m, i) => expect([all[i]!.status, all[i + r.staff.length]!.status].sort()).toEqual([201, 409]));
        const rows = await r.rowsByStaff();
        expect(r.staff.map((m) => rows.get(m.staffProfileId) ?? 0)).toEqual(r.staff.map(() => 1));
        expect(await r.shiftStatus()).toBe('in_progress');
      }, 180_000);
    });
  });
});
