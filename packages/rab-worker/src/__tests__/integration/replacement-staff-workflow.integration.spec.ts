import 'reflect-metadata';
import {
  EmploymentStatus,
  EmploymentStatusType,
  ManagerType,
  NotificationType,
  OfferStatus,
  OfferStatusType,
  ReplacementCandidateSnapshot,
  ReplacementRequestStatus,
  ReplacementRequestStatusType,
  ShiftAssignmentStatus,
  ShiftStatus,
  ShiftStatusType,
  UserStatus,
  UserStatusType,
} from '@rab/shared';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '@rab/server/engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { Organisation, Role, User, UserRole } from '@rab/server/modules/identity/entities/index';
import { ManagerProfile } from '@rab/server/modules/manager/entities/manager-profile.entity';
import { ROLE_DEFS } from '@rab/server/modules/manager/services/manager.service';
import { ManagerWorkspace } from '@rab/server/modules/manager-workspace/entities/manager-workspace.entity';
import { NotificationService } from '@rab/server/modules/notification/services/notification.service';
import { JobOffer } from '@rab/server/modules/offer/entities/job-offer.entity';
import { ReplacementRequest } from '@rab/server/modules/offer/entities/replacement-request.entity';
import { ReplacementRequestService } from '@rab/server/modules/offer/services/replacement-request.service';
import { JobRole } from '@rab/server/modules/scheduling/entities/job-role.entity';
import { Shift } from '@rab/server/modules/scheduling/entities/shift.entity';
import { ShiftAssignment } from '@rab/server/modules/scheduling/entities/shift-assignment.entity';
import { toTstzRange } from '@rab/server/modules/scheduling/utils/tstzrange';
import { StaffProfile } from '@rab/server/modules/staff/entities/staff-profile.entity';
import { Venue } from '@rab/server/modules/venue/entities/venue.entity';
import { isLockUnavailable } from '../helpers/legacy-discovery-lock';
import { SHIFT_ACTION_WINDOW_HOURS } from '@rab/server/modules/scheduling/utils/shift-action-window';
import { REPLACEMENT_SCAN_WINDOW_HOURS, runReplacementStaffCycle } from '../../queues/rab-offers/replacement-staff.job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { generateFixturePassword } from './helpers/fixture-password';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { provisionFixtureWorkspace } from './helpers/test-identities';
import { businessSchema, businessTable } from './helpers/hws-fixtures';

const FIXTURE_PASSWORD = generateFixturePassword();

/**
 * Phase 4 — replacement-staff workflow correctness. Real Postgres, RLS on,
 * no mocks. Covers: request-creation idempotency, eligibility (org/
 * workspace/active-status/overlap/availability), name order with no score (owner decision 8),
 * canonical manager-recipient resolution, the atomic-claim approval flow
 * (double-approval, approve-vs-reject, approve-vs-cancellation, stale-
 * candidate revalidation), canonical `OfferService` integration, tenant/RLS
 * isolation, audit-exactly-once under concurrency, and the `shift_
 * assignment.period` SQL regression.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

describeIfDb('replacement-staff workflow (integration)', () => {
  let app: import('@nestjs/common').INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let passwordHashing: PasswordHashingService;
  let tenantContext: TenantContextService;
  let auditService: AuditService;
  let notificationService: NotificationService;
  let replacementRequestService: ReplacementRequestService;

  interface OrgFixture {
    organisationId: string;
    workspaceId: string;
    managerUserId: string;
    venueId: string;
    jobRoleId: string;
  }

  async function withContext<T>(ctx: { organisationId: string; workspaceId: string | null; userId: string }, fn: (manager: DataSource['manager']) => Promise<T>): Promise<T> {
    return dataSource.transaction(async (manager) => {
      // search_path: coreDataSourceOptions lost its static schema:'core' default in the HWS Part 2
      // migration (P2.2 fix — same systemic gap already found in rab-server's own
      // bulk-email-abuse-cases/scheduling-offer-abuse-cases, and in this package's own
      // worker-event-idempotency file).
      // Part C1: the workspace's own schema with HWS on (the code default outside production), core with it off.
      await manager.query(`SELECT set_config('search_path', $1, true)`, [ctx.workspaceId ? businessSchema(ctx.workspaceId) : 'core']);
      await manager.query(`SELECT set_config('rab.organisation_id', $1, true)`, [ctx.organisationId]);
      await manager.query(`SELECT set_config('rab.workspace_id', $1, true)`, [ctx.workspaceId ?? '']);
      await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [ctx.userId]);
      await manager.query(`SELECT set_config('rab.role', '', true)`);
      return fn(manager);
    });
  }

  function authCtx(fx: OrgFixture, userId = fx.managerUserId): AuthContext {
    return { organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId, role: 'manager' };
  }

  async function createManager(organisationId: string, workspaceId: string, label: string, type: (typeof ManagerType)[keyof typeof ManagerType] = ManagerType.INTERNAL): Promise<string> {
    return withContext({ organisationId, workspaceId, userId: randomUUID() }, async (manager) => {
      let role = await manager.findOne(Role, { where: { organisationId, key: 'manager' } });
      if (!role) {
        const roleResult = await manager.insert(Role, { organisationId, key: 'manager', name: 'Manager', isSystem: true });
        role = await manager.findOneByOrFail(Role, { id: roleResult.identifiers[0]!.id as string });
        // The production `manager` permission set (offer.send included): since SF-2, ReplacementRequestService.approve /
        // reject re-check the route's offer.send in the service, so a role with no grants is refused before any race runs.
        await manager.query(
          `INSERT INTO core.role_permission (role_id, permission_id, organisation_id)
           SELECT $1, p.id, $2 FROM core.permission p WHERE p.key = ANY($3::text[])`,
          [role.id, organisationId, ROLE_DEFS[ManagerType.INTERNAL]!.permissions],
        );
      }
      const hash = await passwordHashing.hash(FIXTURE_PASSWORD);
      const userResult = await manager.insert(User, {
        organisationId,
        email: `${label}-${randomUUID()}@example.test`,
        passwordHash: hash,
        firstName: label,
        lastName: 'Manager',
        status: UserStatus.ACTIVE,
      });
      const userId = userResult.identifiers[0]!.id as string;
      await manager.insert(UserRole, { userId, roleId: role.id, organisationId });
      await manager.insert(ManagerProfile, { organisationId, userId, type, workspaceId });
      return userId;
    });
  }

  /** The manager_profile id of `userId` in `workspaceId` (superuser read). */
  async function managerProfileId(userId: string, workspaceId: string): Promise<string> {
    const rows = await adminDataSource.query<Array<{ id: string }>>(`SELECT id FROM core.manager_profile WHERE user_id = $1 AND workspace_id = $2`, [userId, workspaceId]);
    return rows[0]!.id;
  }

  /** #334 L4: puts `staffProfileId` into the saved team pool of the Venue Manager profile `vmProfileId` (superuser write). */
  async function addToTeamPool(organisationId: string, workspaceId: string, vmProfileId: string, staffProfileId: string): Promise<void> {
    await adminDataSource.query(
      `INSERT INTO ${businessTable(workspaceId, 'venue_manager_staff')} (organisation_id, workspace_id, manager_profile_id, staff_profile_id) VALUES ($1, $2, $3, $4)`,
      [organisationId, workspaceId, vmProfileId, staffProfileId],
    );
  }

  /** A second READY workspace of the SAME organisation (G5's shape), owned by a new manager of that organisation. */
  async function seedSecondWorkspace(fx: OrgFixture, label: string): Promise<string> {
    return withContext({ organisationId: fx.organisationId, workspaceId: null, userId: randomUUID() }, async (manager) => {
      const hash = await passwordHashing.hash(FIXTURE_PASSWORD);
      const userResult = await manager.insert(User, { organisationId: fx.organisationId, email: `${label}-${randomUUID()}@example.test`, passwordHash: hash, firstName: label, lastName: 'Owner', status: UserStatus.ACTIVE });
      const userId = userResult.identifiers[0]!.id as string;
      const managerRole = await manager.findOneByOrFail(Role, { organisationId: fx.organisationId, key: 'manager' });
      await manager.insert(UserRole, { userId, roleId: managerRole.id, organisationId: fx.organisationId });
      await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [userId]);
      const workspace = await manager.save(ManagerWorkspace, { organisationId: fx.organisationId, ownerUserId: userId, name: `${label} Workspace ${userId}`, subdomain: `${label}-${userId.slice(0, 8)}`, status: 'active' });
      await provisionFixtureWorkspace(manager, workspace.id);
      await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSchema(workspace.id)]);
      await manager.query(`SELECT set_config('rab.workspace_id', $1, true)`, [workspace.id]);
      await manager.insert(ManagerProfile, { organisationId: fx.organisationId, userId, type: ManagerType.INTERNAL, workspaceId: workspace.id });
      return workspace.id;
    });
  }

  async function seedOrgFixture(label: string): Promise<OrgFixture> {
    const orgInsert = await adminDataSource.manager.insert(Organisation, { name: `${label}-${randomUUID()}`, slug: `${label}-${randomUUID()}` });
    const organisationId = orgInsert.identifiers[0]!.id as string;

    let workspaceId!: string;
    let venueId!: string;
    let jobRoleId!: string;

    const bootstrapManagerId = await withContext({ organisationId, workspaceId: null, userId: randomUUID() }, async (manager) => {
      let role = await manager.findOne(Role, { where: { organisationId, key: 'manager' } });
      if (!role) {
        const roleResult = await manager.insert(Role, { organisationId, key: 'manager', name: 'Manager', isSystem: true });
        role = await manager.findOneByOrFail(Role, { id: roleResult.identifiers[0]!.id as string });
        // The production `manager` permission set (offer.send included): since SF-2, ReplacementRequestService.approve /
        // reject re-check the route's offer.send in the service, so a role with no grants is refused before any race runs.
        await manager.query(
          `INSERT INTO core.role_permission (role_id, permission_id, organisation_id)
           SELECT $1, p.id, $2 FROM core.permission p WHERE p.key = ANY($3::text[])`,
          [role.id, organisationId, ROLE_DEFS[ManagerType.INTERNAL]!.permissions],
        );
      }
      const managerHash = await passwordHashing.hash(FIXTURE_PASSWORD);
      const managerResult = await manager.insert(User, {
        organisationId,
        email: `${label}-owner-${randomUUID()}@example.test`,
        passwordHash: managerHash,
        firstName: label,
        lastName: 'Manager',
        status: UserStatus.ACTIVE,
      });
      const managerUserId = managerResult.identifiers[0]!.id as string;
      await manager.insert(UserRole, { userId: managerUserId, roleId: role.id, organisationId });

      await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [managerUserId]);
      const workspace = await manager.save(ManagerWorkspace, {
        organisationId,
        ownerUserId: managerUserId,
        name: `${label} Workspace ${managerUserId}`,
        subdomain: `${label}-${managerUserId.slice(0, 8)}`,
        status: 'active',
      });
      await provisionFixtureWorkspace(manager, workspace.id); // Part C1: READY schema, as the product builds it
      await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSchema(workspace.id)]); // later fixture writes in this transaction land in the workspace's schema
      workspaceId = workspace.id;
      // rab.workspace_id must be bound before this insert — same ordering bug already fixed in
      // worker-event-idempotency.integration.spec.ts (P2.2).
      await manager.query(`SELECT set_config('rab.workspace_id', $1, true)`, [workspaceId]);
      await manager.insert(ManagerProfile, { organisationId, userId: managerUserId, type: ManagerType.INTERNAL, workspaceId });

      const venue = await manager.save(Venue, { organisationId, name: `${label} Venue`, createdBy: managerUserId, workspaceId });
      venueId = venue.id;
      const jobRole = await manager.save(JobRole, { organisationId, name: `Bartender ${randomUUID().slice(0, 6)}`, defaultRatePence: 1500, createdBy: managerUserId, workspaceId });
      jobRoleId = jobRole.id;
      return managerUserId;
    });

    return { organisationId, workspaceId, managerUserId: bootstrapManagerId, venueId, jobRoleId };
  }

  interface StaffFixture {
    staffProfileId: string;
    userId: string;
  }

  async function seedStaff(
    fx: OrgFixture,
    label: string,
    overrides?: {
      employmentStatus?: EmploymentStatusType;
      userStatus?: UserStatusType;
      jobRoleId?: string | null;
      availableDays?: string[] | null;
      otherSkills?: string | null;
      createdBy?: string;
    },
  ): Promise<StaffFixture> {
    return withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, async (manager) => {
      const hash = await passwordHashing.hash(FIXTURE_PASSWORD);
      const userResult = await manager.insert(User, {
        organisationId: fx.organisationId,
        email: `${label}-${randomUUID()}@example.test`,
        passwordHash: hash,
        firstName: label,
        lastName: 'Staff',
        status: overrides?.userStatus ?? UserStatus.ACTIVE,
      });
      const userId = userResult.identifiers[0]!.id as string;
      let staffRole = await manager.findOne(Role, { where: { organisationId: fx.organisationId, key: 'staff' } });
      if (!staffRole) {
        const staffRoleResult = await manager.insert(Role, { organisationId: fx.organisationId, key: 'staff', name: 'Staff', isSystem: true });
        staffRole = await manager.findOneByOrFail(Role, { id: staffRoleResult.identifiers[0]!.id as string });
      }
      await manager.insert(UserRole, { userId, roleId: staffRole.id, organisationId: fx.organisationId });
      const staffProfile = await manager.save(StaffProfile, {
        organisationId: fx.organisationId,
        userId,
        staffRef: `STF-${label}-${randomUUID().slice(0, 8)}`,
        employmentStatus: overrides?.employmentStatus ?? EmploymentStatus.ACTIVE,
        jobRoleId: overrides && 'jobRoleId' in overrides ? (overrides.jobRoleId ?? undefined) : fx.jobRoleId,
        availableDays: overrides && 'availableDays' in overrides ? (overrides.availableDays ?? undefined) : undefined,
        otherSkills: overrides && 'otherSkills' in overrides ? (overrides.otherSkills ?? undefined) : undefined,
        createdBy: overrides?.createdBy ?? fx.managerUserId,
        workspaceId: fx.workspaceId,
      });
      return { staffProfileId: staffProfile.id, userId };
    });
  }

  interface DeclinedOfferFixture {
    shiftId: string;
    declinedAssignmentId: string;
    declinedOfferId: string;
  }

  /** The core trigger: an OPEN shift with one DECLINED/EXPIRED offer against a distinct "declining" staff member — exactly the shape `runReplacementStaffCycle`'s scan query looks for. */
  async function seedDeclinedOfferShift(
    fx: OrgFixture,
    decliningStaff: StaffFixture,
    opts?: { startsAt?: Date; endsAt?: Date; offerStatus?: OfferStatusType; requiredCount?: number; filledCount?: number; assignedBy?: string | null; shiftStatus?: ShiftStatusType; createdBy?: string },
  ): Promise<DeclinedOfferFixture> {
    const startsAt = opts?.startsAt ?? new Date(Date.now() + 3 * 3600 * 1000);
    const endsAt = opts?.endsAt ?? new Date(startsAt.getTime() + 8 * 3600 * 1000);
    return withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, async (manager) => {
      const shift = await manager.save(Shift, {
        organisationId: fx.organisationId,
        venueId: fx.venueId,
        jobRoleId: fx.jobRoleId,
        startsAt,
        endsAt,
        breakMinutes: 0,
        requiredCount: opts?.requiredCount ?? 1,
        filledCount: opts?.filledCount ?? 0,
        payRatePence: 1500,
        status: opts?.shiftStatus ?? ShiftStatus.OPEN,
        createdBy: opts?.createdBy ?? fx.managerUserId,
        workspaceId: fx.workspaceId,
      });
      const assignment = await manager.save(ShiftAssignment, {
        organisationId: fx.organisationId,
        shiftId: shift.id,
        staffProfileId: decliningStaff.staffProfileId,
        status: ShiftAssignmentStatus.DECLINED,
        payRateSnapshotPence: 1500,
        assignedBy: opts && 'assignedBy' in opts ? (opts.assignedBy ?? undefined) : fx.managerUserId,
        period: toTstzRange(startsAt, endsAt),
        workspaceId: fx.workspaceId,
      });
      const offer = await manager.save(JobOffer, {
        organisationId: fx.organisationId,
        shiftAssignmentId: assignment.id,
        staffProfileId: decliningStaff.staffProfileId,
        status: opts?.offerStatus ?? OfferStatus.DECLINED,
        sentAt: new Date(Date.now() - 3600 * 1000),
        expiresAt: new Date(Date.now() + 3600 * 1000),
        respondedAt: new Date(),
        estimatedPayPence: 12000,
        workspaceId: fx.workspaceId,
      });
      return { shiftId: shift.id, declinedAssignmentId: assignment.id, declinedOfferId: offer.id };
    });
  }

  /** Directly seeds a `ReplacementRequest` row with a known shortlist — used by the approval-race tests, which need full control over the shortlist rather than depending on the worker's own ranking. */
  async function seedReplacementRequest(
    fx: OrgFixture,
    fixture: DeclinedOfferFixture,
    candidates: ReplacementCandidateSnapshot[],
    status: ReplacementRequestStatusType = ReplacementRequestStatus.AWAITING_APPROVAL,
  ): Promise<string> {
    return withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, async (manager) => {
      const request = await manager.save(ReplacementRequest, {
        organisationId: fx.organisationId,
        workspaceId: fx.workspaceId,
        shiftId: fixture.shiftId,
        declinedShiftAssignmentId: fixture.declinedAssignmentId,
        declinedOfferId: fixture.declinedOfferId,
        status,
        candidatesSnapshot: candidates,
      });
      return request.id;
    });
  }

  async function getRequest(fx: OrgFixture, id: string): Promise<ReplacementRequest | null> {
    return withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.findOne(ReplacementRequest, { where: { id } }));
  }

  async function candidateSnapshot(staffProfileId: string, eligible = true): Promise<ReplacementCandidateSnapshot> {
    return { staffProfileId, firstName: 'Cand', lastName: staffProfileId.slice(0, 6), eligible, reasons: eligible ? ['Has the role'] : ['Already offered this shift'] };
  }

  /** The entry for one person in a stored candidate list (decision 8: eligible and not-eligible people are both listed). */
  function entryFor(row: ReplacementRequest, staffProfileId: string): ReplacementCandidateSnapshot | undefined {
    return row.candidatesSnapshot.find((c) => c.staffProfileId === staffProfileId);
  }

  async function countAudit(fx: OrgFixture, action: string, entityId: string): Promise<number> {
    const rows = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
      m.query<Array<{ count: string }>>(`SELECT count(*) FROM core.audit_log WHERE action = $1 AND entity_id = $2`, [action, entityId]),
    );
    return Number(rows[0]!.count);
  }

  /** `Promise.allSettled`, never `Promise.all` — see late-clock-in-correctness.integration.spec.ts's own doc comment for why. */
  async function raceAndReport<T>(attempts: Array<() => Promise<T>>): Promise<Array<{ ok: boolean; value?: T; error?: unknown }>> {
    const settled = await Promise.allSettled(attempts.map((run) => run()));
    return settled.map((r) => (r.status === 'fulfilled' ? { ok: true, value: r.value } : { ok: false, error: r.reason }));
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    dataSource = app.get(DataSource);
    passwordHashing = app.get(PasswordHashingService);
    tenantContext = app.get(TenantContextService);
    auditService = app.get(AuditService);
    notificationService = app.get(NotificationService);
    replacementRequestService = app.get(ReplacementRequestService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  // ===================================================================
  // A. Request creation idempotency (worker)
  // ===================================================================
  /** YYYY-MM-DD of next year's first Thursday on or after 16 July: always BST, always in the future. */
  function futureBstThursday(): string {
    const d = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 6, 16));
    while (d.getUTCDay() !== 4) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }

  describe('A. request creation idempotency', () => {
    it('A1: two concurrent worker cycles for the same decline create exactly one replacement_request row', async () => {
      const fx = await seedOrgFixture('idemA1');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const run = () => runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      await raceAndReport([run, run]);

      const rows = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.find(ReplacementRequest, { where: { declinedShiftAssignmentId: fixture.declinedAssignmentId } }),
      );
      expect(rows).toHaveLength(1);
    });

    it('A2: a second cycle after a request already exists never creates a duplicate', async () => {
      const fx = await seedOrgFixture('idemA2');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);

      const rows = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.find(ReplacementRequest, { where: { declinedShiftAssignmentId: fixture.declinedAssignmentId } }),
      );
      expect(rows).toHaveLength(1);
    });

    it('A3: an expired (not just declined) offer also triggers request creation', async () => {
      const fx = await seedOrgFixture('idemA3');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining, { offerStatus: OfferStatus.EXPIRED });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOne(ReplacementRequest, { where: { declinedShiftAssignmentId: fixture.declinedAssignmentId } }),
      );
      expect(row).not.toBeNull();
    });

    it('A4: a cancelled shift is never discovered by the scan (no replacement_request created)', async () => {
      const fx = await seedOrgFixture('idemA4');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining, { shiftStatus: ShiftStatus.CANCELLED });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOne(ReplacementRequest, { where: { declinedShiftAssignmentId: fixture.declinedAssignmentId } }),
      );
      expect(row).toBeNull();
    });

    it('A5: a shift already fully staffed is never discovered by the scan', async () => {
      const fx = await seedOrgFixture('idemA5');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining, { requiredCount: 1, filledCount: 1 });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOne(ReplacementRequest, { where: { declinedShiftAssignmentId: fixture.declinedAssignmentId } }),
      );
      expect(row).toBeNull();
    });

    it('A6 (SW-2): a decline on a shift that ended more than SHIFT_ACTION_WINDOW_HOURS (5 h) ago is never discovered; one that ended inside the window still is', async () => {
      // Nothing can be done for a shift that ended over 5 h ago: sending, accepting and confirming an offer are all refused
      // past end + SHIFT_ACTION_WINDOW_HOURS (assertShiftActionWindowOpen), and an approved replacement sends an offer.
      expect(REPLACEMENT_SCAN_WINDOW_HOURS).toBe(SHIFT_ACTION_WINDOW_HOURS);
      expect(SHIFT_ACTION_WINDOW_HOURS).toBe(5);
      const fx = await seedOrgFixture('idemA6');
      const declining = await seedStaff(fx, 'declining');
      const HOUR = 3600 * 1000;
      const outside = await seedDeclinedOfferShift(fx, declining, { startsAt: new Date(Date.now() - 14 * HOUR), endsAt: new Date(Date.now() - 6 * HOUR) });
      const inside = await seedDeclinedOfferShift(fx, declining, { startsAt: new Date(Date.now() - 12 * HOUR), endsAt: new Date(Date.now() - 4 * HOUR) });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const rowFor = (fixture: DeclinedOfferFixture) =>
        withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
          m.findOne(ReplacementRequest, { where: { declinedShiftAssignmentId: fixture.declinedAssignmentId } }),
        );
      expect(await rowFor(outside)).toBeNull();
      expect(await rowFor(inside)).not.toBeNull();
    });
  });

  // ===================================================================
  // B. Eligibility
  // ===================================================================
  describe('B. eligibility', () => {
    it('B1: the declining staff member is never their own replacement candidate', async () => {
      const fx = await seedOrgFixture('eligB1');
      const declining = await seedStaff(fx, 'declining');
      await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { organisationId: fx.organisationId }),
      );
      expect(row.status).toBe(ReplacementRequestStatus.NO_CANDIDATES);
      expect(row.candidatesSnapshot.find((c) => c.staffProfileId === declining.staffProfileId)).toBeUndefined();
    });

    it('B2: a non-ACTIVE employment status is excluded', async () => {
      const fx = await seedOrgFixture('eligB2');
      const declining = await seedStaff(fx, 'declining');
      await seedStaff(fx, 'inactive', { employmentStatus: EmploymentStatus.PENDING_COMPLIANCE });
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(row.status).toBe(ReplacementRequestStatus.NO_CANDIDATES);
    });

    it('B3: a non-ACTIVE user account is excluded', async () => {
      const fx = await seedOrgFixture('eligB3');
      const declining = await seedStaff(fx, 'declining');
      await seedStaff(fx, 'deactivated', { userStatus: UserStatus.DEACTIVATED });
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(row.status).toBe(ReplacementRequestStatus.NO_CANDIDATES);
    });

    it('B4 (SQL regression): a candidate with a CONFIRMED overlapping shift (via shift_assignment.period) is excluded', async () => {
      const fx = await seedOrgFixture('eligB4');
      const declining = await seedStaff(fx, 'declining');
      const candidate = await seedStaff(fx, 'busy');
      const startsAt = new Date(Date.now() + 3 * 3600 * 1000);
      const endsAt = new Date(startsAt.getTime() + 8 * 3600 * 1000);
      // The candidate already has a CONFIRMED assignment on a DIFFERENT shift
      // whose period overlaps the replacement shift's window — this can only
      // be detected by reading shift_assignment.period directly (shift has no
      // period column at all; querying a non-existent `s.period` would throw,
      // not silently miss the overlap — see this codebase's own Phase 1 fix).
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, async (manager) => {
        const otherShift = await manager.save(Shift, {
          organisationId: fx.organisationId,
          venueId: fx.venueId,
          jobRoleId: fx.jobRoleId,
          startsAt,
          endsAt,
          breakMinutes: 0,
          requiredCount: 1,
          payRatePence: 1500,
          status: ShiftStatus.CONFIRMED,
          createdBy: fx.managerUserId,
          workspaceId: fx.workspaceId,
        });
        await manager.save(ShiftAssignment, {
          organisationId: fx.organisationId,
          shiftId: otherShift.id,
          staffProfileId: candidate.staffProfileId,
          status: ShiftAssignmentStatus.CONFIRMED,
          payRateSnapshotPence: 1500,
          assignedBy: fx.managerUserId,
          confirmedAt: new Date(),
          period: toTstzRange(startsAt, endsAt),
          workspaceId: fx.workspaceId,
        });
      });
      const fixture = await seedDeclinedOfferShift(fx, declining, { startsAt, endsAt });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(row.status).toBe(ReplacementRequestStatus.NO_CANDIDATES);
      // Decision 8: listed, not eligible, with the reason (never approvable).
      expect(entryFor(row, candidate.staffProfileId)).toMatchObject({ eligible: false, reasons: ['Already on a confirmed shift at this time'] });
      expect(row.candidatesSnapshot.filter((c) => c.eligible !== false)).toHaveLength(0);
    });

    it('B5: a candidate already offered this exact shift is excluded', async () => {
      const fx = await seedOrgFixture('eligB5');
      const declining = await seedStaff(fx, 'declining');
      const candidate = await seedStaff(fx, 'alreadyOffered');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.save(ShiftAssignment, {
          organisationId: fx.organisationId,
          shiftId: fixture.shiftId,
          staffProfileId: candidate.staffProfileId,
          status: ShiftAssignmentStatus.OFFERED,
          payRateSnapshotPence: 1500,
          assignedBy: fx.managerUserId,
          period: toTstzRange(new Date(), new Date(Date.now() + 3600 * 1000)),
          workspaceId: fx.workspaceId,
        }),
      );
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(entryFor(row, candidate.staffProfileId)).toMatchObject({ eligible: false, reasons: ['Already offered this shift'] });
      expect(row.status).toBe(ReplacementRequestStatus.NO_CANDIDATES);
    });

    it('B6 (timezone fix): a shift starting just after midnight UTC during BST is classified by its LONDON local weekday, not the UTC calendar day', async () => {
      const fx = await seedOrgFixture('eligB6');
      const declining = await seedStaff(fx, 'declining');
      // 2026-07-15T00:30:00Z is 15 July 2026 00:30 UTC — but in BST (UTC+1)
      // that instant is 01:30 on 15 July, a Wednesday either way this
      // particular date, so pick a date where the UTC and BST calendar dates
      // actually differ: 2026-07-16T23:30:00Z is UTC Thursday 16th, but BST
      // local time is 00:30 on Friday 17th — a genuinely different weekday.
      // Backend speed sweep SW-2: the scan reads only shifts that end after now() - 5 h, so the fixture is a FUTURE BST
      // Thursday (next year's first Thursday on/after 16 July), not a fixed 2026 date that has since passed.
      const startsAt = new Date(`${futureBstThursday()}T23:30:00.000Z`); // UTC Thu, London Fri
      const candidate = await seedStaff(fx, 'fridayOnly', { availableDays: ['Friday'] });
      const fixture = await seedDeclinedOfferShift(fx, declining, { startsAt, endsAt: new Date(startsAt.getTime() + 4 * 3600 * 1000) });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      // Under the old `getUTCDay()` bug this shift would be classified as
      // Thursday and a Friday-only candidate would be wrongly excluded.
      expect(entryFor(row, candidate.staffProfileId)).toMatchObject({ eligible: true });
    });

    it('B6b: the same Friday-only candidate is NOT ELIGIBLE (listed with the reason) for a genuinely Thursday (UTC and London agree) shift', async () => {
      const fx = await seedOrgFixture('eligB6b');
      const declining = await seedStaff(fx, 'declining');
      const startsAt = new Date(`${futureBstThursday()}T10:00:00.000Z`); // 11:00 BST, still Thursday in both zones
      const candidate = await seedStaff(fx, 'fridayOnly', { availableDays: ['Friday'] });
      const fixture = await seedDeclinedOfferShift(fx, declining, { startsAt, endsAt: new Date(startsAt.getTime() + 4 * 3600 * 1000) });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(entryFor(row, candidate.staffProfileId)).toMatchObject({ eligible: false, reasons: ['Not available on Thursday'] });
    });

    it('B7: no availableDays recorded at all — never held against anyone', async () => {
      const fx = await seedOrgFixture('eligB7');
      const declining = await seedStaff(fx, 'declining');
      const candidate = await seedStaff(fx, 'noPreference', { availableDays: null });
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(entryFor(row, candidate.staffProfileId)).toMatchObject({ eligible: true, reasons: expect.arrayContaining(['No unavailable days recorded']) });
    });

    it('B8: a candidate from a different organisation is never discovered', async () => {
      const fx = await seedOrgFixture('eligB8a');
      const otherOrg = await seedOrgFixture('eligB8b');
      const declining = await seedStaff(fx, 'declining');
      await seedStaff(otherOrg, 'wrongOrgCandidate');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(row.status).toBe(ReplacementRequestStatus.NO_CANDIDATES);
    });
  });

  // ===================================================================
  // C. Eligible staff with the reasons shown (owner decision 8): no score, no ranking, the manager chooses
  // ===================================================================
  describe('C. eligible staff with reasons, no ranking', () => {
    async function requestFor(fx: OrgFixture, fixture: DeclinedOfferFixture): Promise<ReplacementRequest> {
      return withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
    }

    it('C1: staff without the shift role are listed as not eligible with the reason, and can never be approved from the list', async () => {
      const fx = await seedOrgFixture('rankC1');
      const declining = await seedStaff(fx, 'declining');
      const otherRole = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.save(JobRole, { organisationId: fx.organisationId, name: `Other ${randomUUID().slice(0, 6)}`, defaultRatePence: 1200, createdBy: fx.managerUserId, workspaceId: fx.workspaceId }),
      );
      const matching = await seedStaff(fx, 'matchingRole');
      const nonMatching = await seedStaff(fx, 'otherRole', { jobRoleId: otherRole.id });
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await requestFor(fx, fixture);
      expect(row.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);
      expect(entryFor(row, matching.staffProfileId)).toMatchObject({ eligible: true });
      expect(entryFor(row, nonMatching.staffProfileId)).toMatchObject({ eligible: false, reasons: [expect.stringMatching(/^Does not have the .+ role$/)] });
      // Denial: a not-eligible person is refused (409), the claim is released and no offer exists.
      await expect(replacementRequestService.approve(authCtx(fx), row.id, { staffProfileId: nonMatching.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      expect((await getRequest(fx, row.id))!.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);
      const offers = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.count(JobOffer, { where: { staffProfileId: nonMatching.staffProfileId } }),
      );
      expect(offers).toBe(0);
    });

    it('C2: no stored entry carries a score, and the list is in name order, not by any computed value', async () => {
      const fx = await seedOrgFixture('rankC2');
      const declining = await seedStaff(fx, 'declining');
      // The alphabetically LAST person gets the fact the old score rewarded most after the role (+20, worked this venue
      // before). Under a score they would come first; by name they come last.
      const zed = await seedStaff(fx, 'zzzFavoured');
      const amy = await seedStaff(fx, 'aaaPlain');
      const mid = await seedStaff(fx, 'mmmPlain');
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, async (manager) => {
        const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
        const pastEnd = new Date(past.getTime() + 4 * 3600 * 1000);
        const pastShift = await manager.save(Shift, {
          organisationId: fx.organisationId,
          venueId: fx.venueId,
          jobRoleId: fx.jobRoleId,
          startsAt: past,
          endsAt: pastEnd,
          breakMinutes: 0,
          requiredCount: 1,
          payRatePence: 1500,
          status: ShiftStatus.CONFIRMED,
          createdBy: fx.managerUserId,
          workspaceId: fx.workspaceId,
        });
        await manager.save(ShiftAssignment, {
          organisationId: fx.organisationId,
          shiftId: pastShift.id,
          staffProfileId: zed.staffProfileId,
          status: ShiftAssignmentStatus.CONFIRMED,
          payRateSnapshotPence: 1500,
          assignedBy: fx.managerUserId,
          confirmedAt: past,
          period: toTstzRange(past, pastEnd),
          workspaceId: fx.workspaceId,
        });
      });
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await requestFor(fx, fixture);
      for (const c of row.candidatesSnapshot) expect(c).not.toHaveProperty('score');
      const ours = [amy, mid, zed].map((x) => x.staffProfileId);
      expect(row.candidatesSnapshot.filter((c) => ours.includes(c.staffProfileId)).map((c) => c.firstName)).toEqual(['aaaPlain', 'mmmPlain', 'zzzFavoured']);
      // The API view never shows a score either.
      const viaApi = await replacementRequestService.get(authCtx(fx), row.id);
      for (const c of viaApi.candidatesSnapshot) expect(c).not.toHaveProperty('score');
    });

    it('C3: every eligible person is listed (no top-5 cut by rank)', async () => {
      const fx = await seedOrgFixture('rankC3');
      const declining = await seedStaff(fx, 'declining');
      for (let i = 0; i < 7; i += 1) {
        await seedStaff(fx, `bulk${i}`);
      }
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await requestFor(fx, fixture);
      expect(row.candidatesSnapshot.filter((c) => c.eligible === true)).toHaveLength(7);
    });

    it('C5 (security review): staff created by anyone other than the shift owner are never listed, eligible or not', async () => {
      const fx = await seedOrgFixture('rankC5');
      const declining = await seedStaff(fx, 'declining');
      const own = await seedStaff(fx, 'ownStaff');
      // A real user of the same organisation and workspace (the declining staff member's own account) as the creator.
      const foreign = await seedStaff(fx, 'foreignStaff', { createdBy: declining.userId });
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await requestFor(fx, fixture);
      expect(entryFor(row, own.staffProfileId)).toMatchObject({ eligible: true });
      expect(entryFor(row, foreign.staffProfileId)).toBeUndefined();
    });

    it("C6 (#334 L4, owner-approved §72): a shift a Venue Manager created lists that Venue Manager's team pool, never another Venue Manager's pool, another workspace's pool or the owner's other staff", async () => {
      const fx = await seedOrgFixture('poolC6');
      const vmUser = await createManager(fx.organisationId, fx.workspaceId, 'poolVm', ManagerType.VENUE);
      const otherVmUser = await createManager(fx.organisationId, fx.workspaceId, 'poolVm2', ManagerType.VENUE);
      const [vm, otherVm] = [await managerProfileId(vmUser, fx.workspaceId), await managerProfileId(otherVmUser, fx.workspaceId)];
      const declining = await seedStaff(fx, 'declining');
      const inPool = await seedStaff(fx, 'inPool');
      const inPoolByVm = await seedStaff(fx, 'inPoolVmMade', { createdBy: vmUser });
      const otherPool = await seedStaff(fx, 'otherPool');
      const noPool = await seedStaff(fx, 'noPool');
      await addToTeamPool(fx.organisationId, fx.workspaceId, vm, inPool.staffProfileId);
      await addToTeamPool(fx.organisationId, fx.workspaceId, vm, inPoolByVm.staffProfileId);
      await addToTeamPool(fx.organisationId, fx.workspaceId, otherVm, otherPool.staffProfileId);
      // ANOTHER workspace of the same organisation, with a Venue Manager of its own and a pool of that workspace's staff (one
      // manager profile per user, so it is another user).
      const w2 = await seedSecondWorkspace(fx, 'poolC6w2');
      const w2VmUser = await adminDataSource.query<Array<{ id: string }>>(
        `INSERT INTO core."user" (organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'w2Vm', 'Manager', 'active') RETURNING id`,
        [fx.organisationId, `w2vm-${randomUUID()}@example.test`],
      );
      await adminDataSource.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'venue', $3)`, [fx.organisationId, w2VmUser[0]!.id, w2]);
      const w2User = await adminDataSource.query<Array<{ id: string }>>(
        `INSERT INTO core."user" (organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'w2Pool', 'Staff', 'active') RETURNING id`,
        [fx.organisationId, `w2pool-${randomUUID()}@example.test`],
      );
      const w2Profile = await adminDataSource.query<Array<{ id: string }>>(
        `INSERT INTO ${businessTable(w2, 'staff_profile')} (organisation_id, workspace_id, user_id, staff_ref, employment_status, created_by) VALUES ($1, $2, $3, $4, 'active', $5) RETURNING id`,
        [fx.organisationId, w2, w2User[0]!.id, `STF-w2-${randomUUID().slice(0, 8)}`, vmUser],
      );
      const w2Staff = { staffProfileId: w2Profile[0]!.id, userId: w2User[0]!.id };
      await addToTeamPool(fx.organisationId, w2, await managerProfileId(w2VmUser[0]!.id, w2), w2Staff.staffProfileId);

      const fixture = await seedDeclinedOfferShift(fx, declining, { createdBy: vmUser, assignedBy: vmUser });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await requestFor(fx, fixture);
      expect(row.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);
      expect(entryFor(row, inPool.staffProfileId)).toMatchObject({ eligible: true });
      expect(entryFor(row, inPoolByVm.staffProfileId)).toMatchObject({ eligible: true });
      expect(entryFor(row, otherPool.staffProfileId)).toBeUndefined();
      expect(entryFor(row, noPool.staffProfileId)).toBeUndefined();
      expect(entryFor(row, w2Staff.staffProfileId)).toBeUndefined();
      expect(entryFor(row, declining.staffProfileId)).toBeUndefined();
      expect(row.candidatesSnapshot.map((c) => c.staffProfileId).sort()).toEqual([inPool.staffProfileId, inPoolByVm.staffProfileId].sort());
    });

    it('C7 (#334 L4): a shift the owner created behaves as before: the owner-created staff only, a Venue Manager pool never widens it', async () => {
      const fx = await seedOrgFixture('poolC7');
      const vmUser = await createManager(fx.organisationId, fx.workspaceId, 'poolVm', ManagerType.VENUE);
      const vm = await managerProfileId(vmUser, fx.workspaceId);
      const declining = await seedStaff(fx, 'declining');
      const own = await seedStaff(fx, 'ownStaff');
      const pooledOwn = await seedStaff(fx, 'pooledOwn');
      const vmMade = await seedStaff(fx, 'vmMadePooled', { createdBy: vmUser });
      await addToTeamPool(fx.organisationId, fx.workspaceId, vm, pooledOwn.staffProfileId);
      await addToTeamPool(fx.organisationId, fx.workspaceId, vm, vmMade.staffProfileId);
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await requestFor(fx, fixture);
      expect(entryFor(row, own.staffProfileId)).toMatchObject({ eligible: true });
      expect(entryFor(row, pooledOwn.staffProfileId)).toMatchObject({ eligible: true });
      expect(entryFor(row, vmMade.staffProfileId)).toBeUndefined();
    });

    it('C8 (#334 L4, layer 4): the team pool is read only through the worker-only policy: the same read without rab.actor_type = worker, or with no tenant context, returns zero rows', async () => {
      const fx = await seedOrgFixture('poolC8');
      const vmUser = await createManager(fx.organisationId, fx.workspaceId, 'poolVm', ManagerType.VENUE);
      const pooled = await seedStaff(fx, 'pooled');
      await addToTeamPool(fx.organisationId, fx.workspaceId, await managerProfileId(vmUser, fx.workspaceId), pooled.staffProfileId);
      const read = (bind: { org: string; ws: string; actor: string } | null) =>
        dataSource.transaction(async (m) => {
          if (bind) {
            await m.query(
              `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', '', true), set_config('rab.actor_type', $3, true)`,
              [bind.org, bind.ws, bind.actor],
            );
          }
          return m.query<Array<{ staff_profile_id: string }>>(`SELECT staff_profile_id FROM ${businessTable(fx.workspaceId, 'venue_manager_staff')}`);
        });
      expect((await read({ org: fx.organisationId, ws: fx.workspaceId, actor: 'worker' })).map((r) => r.staff_profile_id)).toEqual([pooled.staffProfileId]);
      expect(await read({ org: fx.organisationId, ws: fx.workspaceId, actor: '' })).toEqual([]);
      expect(await read(null)).toEqual([]);
      expect(await read({ org: '', ws: '', actor: 'worker' })).toEqual([]);
    });

    it('C4: a legacy row with stored scores is shown without them, in NAME order (never the stored score order), and stays approvable', async () => {
      const fx = await seedOrgFixture('rankC4');
      const declining = await seedStaff(fx, 'declining');
      const candidate = await seedStaff(fx, 'legacy');
      const second = await seedStaff(fx, 'legacy2');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const requestId = await seedReplacementRequest(fx, fixture, [
        { staffProfileId: second.staffProfileId, firstName: 'Top', lastName: 'Zulu', score: 99, reasons: ['Exact job-role match'] },
        { staffProfileId: candidate.staffProfileId, firstName: 'Leg', lastName: 'Acy', score: 80, reasons: ['Exact job-role match'] },
      ]);
      const listed = await replacementRequestService.list(authCtx(fx));
      const shown = listed.find((r) => r.id === requestId)!;
      expect(shown.candidatesSnapshot).toEqual([
        { staffProfileId: candidate.staffProfileId, firstName: 'Leg', lastName: 'Acy', reasons: ['Exact job-role match'] },
        { staffProfileId: second.staffProfileId, firstName: 'Top', lastName: 'Zulu', reasons: ['Exact job-role match'] },
      ]);
      const approved = await replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId });
      expect(approved.status).toBe(ReplacementRequestStatus.OFFER_SENT);
      expect(approved.candidatesSnapshot[0]).not.toHaveProperty('score');
    });
  });

  // ===================================================================
  // D. Manager recipient resolution
  // ===================================================================
  describe('D. manager recipient resolution', () => {
    it('D1: the assigning manager (assignedBy on the declined assignment) is the notified recipient', async () => {
      const fx = await seedOrgFixture('recipD1');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(row.notifiedUserId).toBe(fx.managerUserId);
    });

    it('D2: a cross-org assignedBy anomaly is never trusted — falls back to shift.createdBy', async () => {
      const fx = await seedOrgFixture('recipD2a');
      const otherOrg = await seedOrgFixture('recipD2b');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining, { assignedBy: otherOrg.managerUserId });
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      // shift.createdBy defaults to fx.managerUserId in the fixture helper.
      expect(row.notifiedUserId).toBe(fx.managerUserId);
    });

    it('D3: no valid manager relationship — request still completes, notifiedUserId is null, never an arbitrary fallback', async () => {
      const fx = await seedOrgFixture('recipD3');
      const declining = await seedStaff(fx, 'declining');
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.update(User, { id: fx.managerUserId }, { status: UserStatus.DEACTIVATED }));
      const fixture = await seedDeclinedOfferShift(fx, declining);
      await runReplacementStaffCycle(adminDataSource, tenantContext, notificationService, auditService);
      const row = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ReplacementRequest, { declinedShiftAssignmentId: fixture.declinedAssignmentId }),
      );
      expect(row.notifiedUserId).toBeNull();
    });
  });

  // ===================================================================
  // E. Approval races — the central Phase 4 fix
  // ===================================================================
  describe('E. approval races', () => {
    it('E1: five concurrent approve() calls for five different candidates — exactly one wins, exactly one offer created', async () => {
      const fx = await seedOrgFixture('raceE1');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidates = await Promise.all([0, 1, 2, 3, 4].map((i) => seedStaff(fx, `cand${i}`)));
      const snapshots = await Promise.all(candidates.map((c) => candidateSnapshot(c.staffProfileId)));
      const requestId = await seedReplacementRequest(fx, fixture, snapshots);

      const results = await raceAndReport(
        candidates.map((c) => () => replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: c.staffProfileId })),
      );
      const succeeded = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      expect(succeeded).toHaveLength(1);
      expect(failed).toHaveLength(4);
      for (const f of failed) expect(f.error).toBeInstanceOf(ConflictException);

      const final = await getRequest(fx, requestId);
      expect(final!.status).toBe(ReplacementRequestStatus.OFFER_SENT);
      const offerCount = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.query<Array<{ count: string }>>(`SELECT count(*) FROM job_offer WHERE staff_profile_id = ANY($1::uuid[])`, [candidates.map((c) => c.staffProfileId)]),
      );
      expect(Number(offerCount[0]!.count)).toBe(1);
    });

    it('E2: approve racing reject — exactly one wins, the request ends in a single consistent terminal state', async () => {
      const fx = await seedOrgFixture('raceE2');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);

      const results = await raceAndReport([
        () => replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId }),
        () => replacementRequestService.reject(authCtx(fx), requestId),
      ]);
      const succeeded = results.filter((r) => r.ok);
      expect(succeeded).toHaveLength(1);

      const final = await getRequest(fx, requestId);
      expect([ReplacementRequestStatus.OFFER_SENT, ReplacementRequestStatus.REJECTED]).toContain(final!.status);
    });

    it('E3: approve racing a shift cancellation — either the offer is sent XOR the request ends CANCELLED, never both, never neither', async () => {
      const fx = await seedOrgFixture('raceE3');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);

      const cancelShift = () => withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.update(Shift, fixture.shiftId, { status: ShiftStatus.CANCELLED }));
      const approve = () => replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId });
      await raceAndReport<unknown>([approve, cancelShift]);

      const final = await getRequest(fx, requestId);
      const offerCount = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.query<Array<{ count: string }>>(`SELECT count(*) FROM job_offer WHERE staff_profile_id = $1`, [candidate.staffProfileId]),
      );
      const offersSent = Number(offerCount[0]!.count);
      if (final!.status === ReplacementRequestStatus.OFFER_SENT) {
        expect(offersSent).toBe(1);
      } else {
        expect(final!.status).toBe(ReplacementRequestStatus.CANCELLED);
        expect(offersSent).toBe(0);
      }
    });

    it('E3b: approving a request whose shift is ALREADY cancelled always ends CANCELLED, never sends an offer', async () => {
      const fx = await seedOrgFixture('raceE3b');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.update(Shift, fixture.shiftId, { status: ShiftStatus.CANCELLED }));

      await expect(replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      const final = await getRequest(fx, requestId);
      expect(final!.status).toBe(ReplacementRequestStatus.CANCELLED);
      const offerCount = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.query<Array<{ count: string }>>(`SELECT count(*) FROM job_offer WHERE staff_profile_id = $1`, [candidate.staffProfileId]),
      );
      expect(Number(offerCount[0]!.count)).toBe(0);
    });

    it('E3c: a shift already fully staffed before approval also ends the request CANCELLED', async () => {
      const fx = await seedOrgFixture('raceE3c');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.update(Shift, fixture.shiftId, { filledCount: 1, requiredCount: 1 }));

      await expect(replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      const final = await getRequest(fx, requestId);
      expect(final!.status).toBe(ReplacementRequestStatus.CANCELLED);
    });

    it('E4: the selected candidate becomes ineligible between shortlist and approval — retryable (request reverts, a different candidate can then succeed)', async () => {
      const fx = await seedOrgFixture('raceE4');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const staleCandidate = await seedStaff(fx, 'stale');
      const freshCandidate = await seedStaff(fx, 'fresh');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(staleCandidate.staffProfileId), await candidateSnapshot(freshCandidate.staffProfileId)]);
      // The stale candidate is deactivated after being shortlisted.
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.update(User, { id: staleCandidate.userId }, { status: UserStatus.DEACTIVATED }));

      await expect(replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: staleCandidate.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      const afterFailedAttempt = await getRequest(fx, requestId);
      // Released back to a claimable state, NOT cancelled — the vacancy itself still exists.
      expect(afterFailedAttempt!.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);

      const approved = await replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: freshCandidate.staffProfileId });
      expect(approved.status).toBe(ReplacementRequestStatus.OFFER_SENT);
      expect(approved.selectedStaffProfileId).toBe(freshCandidate.staffProfileId);
    });

    it('E5: a staffProfileId not present in the shortlist is rejected and the claim is released', async () => {
      const fx = await seedOrgFixture('raceE5');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const notInShortlist = await seedStaff(fx, 'notlisted');
      const requestId = await seedReplacementRequest(fx, fixture, []);

      await expect(replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: notInShortlist.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      const final = await getRequest(fx, requestId);
      expect(final!.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);
    });

    it('E6: approving an already OFFER_SENT request is rejected (409) and never creates a second offer', async () => {
      const fx = await seedOrgFixture('raceE6');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const second = await seedStaff(fx, 'second');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId), await candidateSnapshot(second.staffProfileId)]);
      await replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId });

      await expect(replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: second.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      const offerCount = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.query<Array<{ count: string }>>(`SELECT count(*) FROM job_offer WHERE staff_profile_id = ANY($1::uuid[])`, [[candidate.staffProfileId, second.staffProfileId]]),
      );
      expect(Number(offerCount[0]!.count)).toBe(1);
    });

    it('E7: rejecting an already OFFER_SENT request is rejected (409)', async () => {
      const fx = await seedOrgFixture('raceE7');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);
      await replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId });

      await expect(replacementRequestService.reject(authCtx(fx), requestId)).rejects.toBeInstanceOf(ConflictException);
    });

    it('E8: a NO_CANDIDATES request can still be approved once a manager finds/adds a valid candidate to the snapshot', async () => {
      const fx = await seedOrgFixture('raceE8');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)], ReplacementRequestStatus.NO_CANDIDATES);
      const approved = await replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId });
      expect(approved.status).toBe(ReplacementRequestStatus.OFFER_SENT);
    });
  });

  // ===================================================================
  // F. OfferService integration
  // ===================================================================
  describe('F. OfferService integration', () => {
    it('F1: approval creates a real, canonical JobOffer (PENDING, correct staff/shift) and transitions the shift OPEN -> OFFERED', async () => {
      const fx = await seedOrgFixture('offerF1');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining, { shiftStatus: ShiftStatus.OPEN });
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);

      const approved = await replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId });
      expect(approved.resultingOfferId).toBeTruthy();
      expect(approved.approvedBy).toBe(fx.managerUserId);
      expect(approved.approvedAt).toBeInstanceOf(Date);

      const offer = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(JobOffer, { id: approved.resultingOfferId! }),
      );
      expect(offer.status).toBe(OfferStatus.PENDING);
      expect(offer.staffProfileId).toBe(candidate.staffProfileId);

      const shift = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.findOneByOrFail(Shift, { id: fixture.shiftId }));
      expect(shift.status).toBe(ShiftStatus.OFFERED);
    });

    it('F2: an offer created via replacement approval is a normal ShiftAssignment (OFFERED) — the standard offer lifecycle, no special replacement-only state', async () => {
      const fx = await seedOrgFixture('offerF2');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);
      const approved = await replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId });

      const assignment = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.findOneByOrFail(ShiftAssignment, { shiftId: fixture.shiftId, staffProfileId: candidate.staffProfileId }),
      );
      expect(assignment.status).toBe(ShiftAssignmentStatus.OFFERED);
      void approved;
    });
  });

  // ===================================================================
  // G. Tenant / RLS isolation and IDOR
  // ===================================================================
  describe('G. tenant isolation and IDOR', () => {
    it('G1: a manager from a DIFFERENT organisation approving the same id gets a 404, not a 403 (no disclosure)', async () => {
      const fx = await seedOrgFixture('rlsG1a');
      const otherOrg = await seedOrgFixture('rlsG1b');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);

      await expect(replacementRequestService.approve(authCtx(otherOrg), requestId, { staffProfileId: candidate.staffProfileId })).rejects.toBeInstanceOf(NotFoundException);
      // Never actually resolved for org A either — the cross-org attempt changed nothing.
      const final = await getRequest(fx, requestId);
      expect(final!.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);
    });

    it('G2: rejecting from a different organisation is also a 404', async () => {
      const fx = await seedOrgFixture('rlsG2a');
      const otherOrg = await seedOrgFixture('rlsG2b');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const requestId = await seedReplacementRequest(fx, fixture, []);
      await expect(replacementRequestService.reject(authCtx(otherOrg), requestId)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('G3: a request is invisible with no tenant context bound at all — zero rows, never all rows', async () => {
      const fx = await seedOrgFixture('rlsG3');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const requestId = await seedReplacementRequest(fx, fixture, []);

      const seenWithNoContext = await dataSource.transaction(async (m) => {
        await m.query(`SELECT set_config('rab.organisation_id', '', true)`);
        await m.query(`SELECT set_config('rab.workspace_id', '', true)`);
        await m.query(`SELECT set_config('rab.user_id', '', true)`);
        // Part C1: aimed at the workspace schema that holds the request, with no tenant context bound.
        return m.query<Array<{ id: string }>>(`SELECT id FROM ${businessTable(fx.workspaceId, 'replacement_request')} WHERE id = $1`, [requestId]);
      });
      expect(seenWithNoContext).toHaveLength(0);
    });

    it('G4 (IDOR): changing :id to another tenant\'s real request id never approves or exposes it', async () => {
      const fx = await seedOrgFixture('rlsG4a');
      const otherOrg = await seedOrgFixture('rlsG4b');
      const otherDeclining = await seedStaff(otherOrg, 'declining');
      const otherFixture = await seedDeclinedOfferShift(otherOrg, otherDeclining);
      const otherCandidate = await seedStaff(otherOrg, 'cand');
      const otherRequestId = await seedReplacementRequest(otherOrg, otherFixture, [await candidateSnapshot(otherCandidate.staffProfileId)]);

      // fx's own manager, acting under fx's own tenant context, tries the other org's real id.
      await expect(replacementRequestService.approve(authCtx(fx), otherRequestId, { staffProfileId: otherCandidate.staffProfileId })).rejects.toBeInstanceOf(NotFoundException);
      const stillIntact = await getRequest(otherOrg, otherRequestId);
      expect(stillIntact!.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);
    });

    it('G5: a workspace-scoped manager cannot approve a request belonging to a different workspace in the SAME organisation', async () => {
      const fx = await seedOrgFixture('rlsG5');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);

      const otherWorkspaceManagerId = await withContext({ organisationId: fx.organisationId, workspaceId: null, userId: randomUUID() }, async (manager) => {
        const hash = await passwordHashing.hash(FIXTURE_PASSWORD);
        const userResult = await manager.insert(User, { organisationId: fx.organisationId, email: `otherws-${randomUUID()}@example.test`, passwordHash: hash, firstName: 'Other', lastName: 'Workspace', status: UserStatus.ACTIVE });
        const userId = userResult.identifiers[0]!.id as string;
        // The organisation's `manager` role (production set, offer.send included): the manager is authorised for the
        // action, so the refusal under test is the workspace scope (404), not the SF-2 flag re-check (403).
        const managerRole = await manager.findOneByOrFail(Role, { organisationId: fx.organisationId, key: 'manager' });
        await manager.insert(UserRole, { userId, roleId: managerRole.id, organisationId: fx.organisationId });
        await manager.query(`SELECT set_config('rab.user_id', $1, true)`, [userId]);
        const workspace = await manager.save(ManagerWorkspace, { organisationId: fx.organisationId, ownerUserId: userId, name: `Other Workspace ${userId}`, subdomain: `otherws-${userId.slice(0, 8)}`, status: 'active' });
        await provisionFixtureWorkspace(manager, workspace.id); // Part C1: READY schema, as the product builds it
        await manager.query(`SELECT set_config('search_path', $1, true)`, [businessSchema(workspace.id)]); // later fixture writes in this transaction land in the workspace's schema
        // rab.workspace_id was bound to '' (outer withContext called with workspaceId: null) — rebind
        // to this newly-created workspace before the insert (P2.2 fix, same pattern as elsewhere).
        await manager.query(`SELECT set_config('rab.workspace_id', $1, true)`, [workspace.id]);
        await manager.insert(ManagerProfile, { organisationId: fx.organisationId, userId, type: ManagerType.INTERNAL, workspaceId: workspace.id });
        return { userId, workspaceId: workspace.id };
      });

      await expect(
        replacementRequestService.approve({ organisationId: fx.organisationId, workspaceId: otherWorkspaceManagerId.workspaceId, userId: otherWorkspaceManagerId.userId, role: 'manager' }, requestId, {
          staffProfileId: candidate.staffProfileId,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      // The refused attempt must leave the row untouched (as G4 checks for the cross-organisation case).
      const stillIntact = await getRequest(fx, requestId);
      expect(stillIntact!.status).toBe(ReplacementRequestStatus.AWAITING_APPROVAL);
      // ...and no offer reached the candidate.
      const offerCount = await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) =>
        m.query<Array<{ count: string }>>(`SELECT count(*) FROM job_offer WHERE staff_profile_id = $1`, [candidate.staffProfileId]),
      );
      expect(Number(offerCount[0]!.count)).toBe(0);
    });
  });

  // ===================================================================
  // H. Audit exactly-once
  // ===================================================================
  describe('H. audit exactly-once under concurrency', () => {
    it('H1: five concurrent approvals produce exactly one REPLACEMENT_REQUEST_APPROVED audit row', async () => {
      const fx = await seedOrgFixture('auditH1');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidates = await Promise.all([0, 1, 2, 3, 4].map((i) => seedStaff(fx, `cand${i}`)));
      const snapshots = await Promise.all(candidates.map((c) => candidateSnapshot(c.staffProfileId)));
      const requestId = await seedReplacementRequest(fx, fixture, snapshots);

      await raceAndReport(candidates.map((c) => () => replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: c.staffProfileId })));
      expect(await countAudit(fx, 'replacement_request.approved', requestId)).toBe(1);
    });

    it('H2: approving a request whose shift is already cancelled records exactly one CANCELLED_AT_APPROVAL audit row and zero APPROVED rows', async () => {
      const fx = await seedOrgFixture('auditH2');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const candidate = await seedStaff(fx, 'cand');
      const requestId = await seedReplacementRequest(fx, fixture, [await candidateSnapshot(candidate.staffProfileId)]);
      await withContext({ organisationId: fx.organisationId, workspaceId: fx.workspaceId, userId: fx.managerUserId }, (m) => m.update(Shift, fixture.shiftId, { status: ShiftStatus.CANCELLED }));

      await expect(replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: candidate.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      expect(await countAudit(fx, 'replacement_request.cancelled_at_approval', requestId)).toBe(1);
      expect(await countAudit(fx, 'replacement_request.approved', requestId)).toBe(0);
    });

    it('H3: a rejected candidate attempt (not in shortlist) never records an approved audit row', async () => {
      const fx = await seedOrgFixture('auditH3');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const notListed = await seedStaff(fx, 'notlisted');
      const requestId = await seedReplacementRequest(fx, fixture, []);
      await expect(replacementRequestService.approve(authCtx(fx), requestId, { staffProfileId: notListed.staffProfileId })).rejects.toBeInstanceOf(ConflictException);
      expect(await countAudit(fx, 'replacement_request.approved', requestId)).toBe(0);
    });

    it('H4: exactly one REPLACEMENT_REQUEST_REJECTED audit row is recorded on reject', async () => {
      const fx = await seedOrgFixture('auditH4');
      const declining = await seedStaff(fx, 'declining');
      const fixture = await seedDeclinedOfferShift(fx, declining);
      const requestId = await seedReplacementRequest(fx, fixture, []);
      await replacementRequestService.reject(authCtx(fx), requestId);
      expect(await countAudit(fx, 'replacement_request.rejected', requestId)).toBe(1);
    });
  });
});
