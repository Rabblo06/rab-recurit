import 'reflect-metadata';
import { ShiftAssignmentStatus } from '@rab/shared';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '@rab/server/engine/core-modules/tenant/auth-context.interface';
import { businessTables } from '@rab/server/engine/core-modules/tenant/business-tables';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { AttendanceQrService } from '@rab/server/modules/attendance/services/attendance-qr.service';
import { AttendanceService } from '@rab/server/modules/attendance/services/attendance.service';
import { LegacyNoShowReport } from '@rab/server/modules/attendance/services/legacy-no-show-report';
import { ShiftReportService } from '@rab/server/modules/attendance/services/shift-report.service';
import { NotificationService } from '@rab/server/modules/notification/services/notification.service';
import { JobRole } from '@rab/server/modules/scheduling/entities/job-role.entity';
import { Shift } from '@rab/server/modules/scheduling/entities/shift.entity';
import { ShiftAssignment } from '@rab/server/modules/scheduling/entities/shift-assignment.entity';
import { toTstzRange } from '@rab/server/modules/scheduling/utils/tstzrange';
import { Venue } from '@rab/server/modules/venue/entities/venue.entity';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { discoverLateClockInInWorkspace, runLateClockInCycle } from '../../queues/rab-shifts/late-clock-in.job';
import { discoverShiftMonitorInWorkspace, runShiftMonitorCycle } from '../../queues/rab-shifts/shift-monitor.job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { createTestIdentityFactory, TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * BUG-004 (P1; owner decision W4 (a), 2026-12-19; SQL-REVIEW §85.10 changes 1–3). The shift monitor's provisional
 * no-show is a FLAG only: the completed `no-show:<assignment>` worker_event, the manager's notification and the
 * `shift_assignment.no_show` audit row. The seat stays `confirmed`, so:
 *   - an otherwise eligible staff member who arrives late can still Check In and Clock In (the real services), and that
 *     attendance is marked late for the manager's review (audit `lateArrival`, report row `lateArrival`);
 *   - a manager can still confirm the no-show (`confirmed → no_show`), and that confirmation completes a running shift
 *     whose last open seat it was;
 *   - the flagged seat is not re-discovered by the next shift-monitor scan, and gets no later late-clock-in notice;
 *   - abuse: another organisation's staff or manager gets 404; a staff member cannot confirm their own no-show (403,
 *     categorical permission).
 * Real PostgreSQL, RLS on, the crewflow_app runtime login, production roles; nothing mocked.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(180_000);

const MIN = 60_000;
const LATE_GRACE_MINUTES = 10;

describeIfDb('BUG-004: the provisional no-show is a flag; the seat stays confirmed (integration)', () => {
  let app: import('@nestjs/common').INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let notificationService: NotificationService;
  let auditService: AuditService;
  let attendance: AttendanceService;
  let attendanceQr: AttendanceQrService;
  let reports: ShiftReportService;
  let factory: TestIdentityFactory;

  interface Org {
    manager: TestIdentity;
    venueId: string;
    jobRoleId: string;
  }
  interface Seat {
    org: Org;
    staff: TestIdentity;
    shiftId: string;
    assignmentId: string;
  }

  const managerCtx = (o: Org): AuthContext => ({ organisationId: o.manager.organisationId, workspaceId: o.manager.workspaceId, userId: o.manager.userId, role: '' });
  const staffCtx = (o: Org, staff: TestIdentity): AuthContext => ({ organisationId: o.manager.organisationId, workspaceId: o.manager.workspaceId, userId: staff.userId, role: 'staff' });
  const withOrg = <T>(o: Org, fn: (m: EntityManager) => Promise<T>) => tenantContext.runInTenantContext(managerCtx(o), fn);

  async function seedOrg(label: string): Promise<Org> {
    const organisation = await factory.createOrganisation(label);
    const manager = await factory.createInternalManager(organisation, { permissions: 'production', label });
    const ids = await tenantContext.runInTenantContext({ organisationId: organisation.id, workspaceId: manager.workspaceId, userId: manager.userId, role: '' }, async (m) => {
      const venue = await m.save(Venue, { organisationId: organisation.id, name: `${label} Venue`, createdBy: manager.userId, workspaceId: manager.workspaceId! });
      const jobRole = await m.save(JobRole, { organisationId: organisation.id, name: `Role ${randomUUID().slice(0, 6)}`, defaultRatePence: 1500, createdBy: manager.userId, workspaceId: manager.workspaceId! });
      return { venueId: venue.id, jobRoleId: jobRole.id };
    });
    return { manager, ...ids };
  }

  /** One staff member's confirmed booking (Check In required, geofence off) on its own one-seat shift. */
  async function seedSeat(o: Org, startedMinutesAgo: number, status: 'confirmed' | 'in_progress' = 'confirmed'): Promise<Seat> {
    const staff = await factory.createStaff({ id: o.manager.organisationId } as never, { owner: o.manager, label: 'bug004' });
    const startsAt = new Date(Date.now() - startedMinutesAgo * MIN);
    const endsAt = new Date(startsAt.getTime() + 6 * 60 * MIN);
    return withOrg(o, async (m) => {
      const shift = await m.save(Shift, {
        organisationId: o.manager.organisationId, venueId: o.venueId, jobRoleId: o.jobRoleId, startsAt, endsAt, breakMinutes: 0,
        requiredCount: 1, payRatePence: 1500, status, createdBy: o.manager.userId, workspaceId: o.manager.workspaceId!,
      });
      const assignment = await m.save(ShiftAssignment, {
        organisationId: o.manager.organisationId, shiftId: shift.id, staffProfileId: staff.profileId!, status: ShiftAssignmentStatus.CONFIRMED,
        payRateSnapshotPence: 1500, assignedBy: o.manager.userId, confirmedAt: new Date(), period: toTstzRange(startsAt, endsAt), workspaceId: o.manager.workspaceId!,
      });
      return { org: o, staff, shiftId: shift.id, assignmentId: assignment.id };
    });
  }

  const seatStatus = (s: Seat) => withOrg(s.org, async (m) =>
    (await m.query(`SELECT status, attendance_reviewed_at FROM ${businessTables(m).shift_assignment} WHERE id = $1`, [s.assignmentId]))[0] as { status: string; attendance_reviewed_at: Date | null });
  const shiftStatus = (s: Seat) => withOrg(s.org, async (m) => (await m.query(`SELECT status FROM ${businessTables(m).shift} WHERE id = $1`, [s.shiftId]))[0].status as string);
  const events = (s: Seat) => withOrg(s.org, async (m) =>
    ((await m.query(`SELECT event_key, status FROM core.worker_event WHERE entity_id::text = $1 ORDER BY event_key`, [s.assignmentId])) as Array<{ event_key: string; status: string }>)
      .map((r) => `${r.event_key.split(':')[0]}=${r.status}`));
  const audits = (s: Seat, action: string, entityId: string) =>
    adminDataSource.query(`SELECT metadata FROM core.audit_log WHERE organisation_id = $1 AND action = $2 AND entity_id = $3`, [s.org.manager.organisationId, action, entityId]) as Promise<
      Array<{ metadata: Record<string, unknown> }>
    >;
  const noShowAudits = (s: Seat) =>
    adminDataSource.query(`SELECT metadata FROM core.audit_log WHERE organisation_id = $1 AND action = 'shift_assignment.no_show' AND metadata->>'assignmentId' = $2`, [
      s.org.manager.organisationId, s.assignmentId,
    ]) as Promise<Array<{ metadata: Record<string, unknown> }>>;
  const notifications = (s: Seat, type: string) =>
    adminDataSource.query(`SELECT user_id FROM core.notification WHERE related_entity_id::text = $1 AND type = $2`, [s.assignmentId, type]) as Promise<Array<{ user_id: string }>>;
  const signQr = (s: Seat) => withOrg(s.org, async (m) => attendanceQr.sign(await m.findOneByOrFail(Shift, { id: s.shiftId })));
  const reportRow = async (s: Seat) => (await reports.getReport(managerCtx(s.org), s.shiftId)).staff.find((r) => r.staffProfileId === s.staff.profileId)!;

  const monitor = () => runShiftMonitorCycle(dataSource, tenantContext, notificationService, auditService, 0);
  const late = () => runLateClockInCycle(dataSource, tenantContext, notificationService, auditService, LATE_GRACE_MINUTES);

  let orgA: Org;
  let orgB: Org;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    dataSource = app.get(DataSource);
    tenantContext = app.get(TenantContextService);
    notificationService = app.get(NotificationService);
    auditService = app.get(AuditService);
    attendance = app.get(AttendanceService);
    attendanceQr = app.get(AttendanceQrService);
    reports = app.get(ShiftReportService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = createTestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: app.get(PasswordHashingService) });
    orgA = await seedOrg('bug004a');
    orgB = await seedOrg('bug004b');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await adminDataSource?.destroy();
  });

  it('flagged seat stays CONFIRMED; the late staff member can Check In and Clock In, and the attendance is marked late for review', async () => {
    const seat = await seedSeat(orgA, 45);
    await monitor();
    // The flag: the ledger row, the audit row and the manager's notice — never a status change.
    expect(await seatStatus(seat)).toEqual({ status: 'confirmed', attendance_reviewed_at: null });
    expect(await events(seat)).toContain('no-show=completed');
    const flags = await noShowAudits(seat);
    expect(flags).toHaveLength(1);
    expect(flags[0]!.metadata).toMatchObject({ provisional: true, flagOnly: true });
    expect(await notifications(seat, 'shift_assignment_no_show')).toHaveLength(1); // the responsible manager's notice

    // Arrives 45 minutes late: Check In and Clock In both succeed (on main: 409 ATTENDANCE_FLAGGED_MISSING).
    const checkedIn = await attendance.checkIn(staffCtx(seat.org, seat.staff), { shiftId: seat.shiftId } as never);
    expect(checkedIn.checkedInAt).toBeTruthy();
    const clockedIn = await attendance.clockIn(staffCtx(seat.org, seat.staff), { shiftId: seat.shiftId, qrToken: await signQr(seat) } as never);
    expect(clockedIn.clockInAt).toBeTruthy();

    // Marked late for the manager's review: both audit rows and the report row.
    const [checkInAudit] = await audits(seat, 'attendance.checked_in', seat.assignmentId);
    expect(checkInAudit!.metadata).toMatchObject({ lateArrival: true, noShowGraceMinutes: 30 });
    const [clockInAudit] = await audits(seat, 'attendance.clocked_in', clockedIn.id);
    expect(clockInAudit!.metadata).toMatchObject({ lateArrival: true, noShowGraceMinutes: 30 });
    const row = await reportRow(seat);
    expect(row).toMatchObject({ assignmentStatus: 'confirmed', lateArrival: true, attendanceReviewed: false, noShowConfirmed: false });
  });

  it('control: an on-time Check In is not marked late', async () => {
    const seat = await seedSeat(orgA, 5);
    await attendance.checkIn(staffCtx(seat.org, seat.staff), { shiftId: seat.shiftId } as never);
    const [checkInAudit] = await audits(seat, 'attendance.checked_in', seat.assignmentId);
    expect(checkInAudit!.metadata.lateArrival).toBeUndefined();
    expect((await reportRow(seat)).lateArrival).toBe(false);
  });

  it('the next scan does not re-process a flagged seat: excluded from discovery, one event, one audit row, one notice', async () => {
    const seat = await seedSeat(orgA, 45);
    const discovered = () => withOrg(seat.org, async (m) => (await discoverShiftMonitorInWorkspace(m)).flatMap((d) => d.assignments.map((a) => a.assignment_id)));
    expect(await discovered()).toContain(seat.assignmentId);
    await monitor();
    expect(await discovered()).not.toContain(seat.assignmentId); // the no-show ledger, not a status flip, excludes it now
    await monitor();
    await monitor();
    expect(await seatStatus(seat)).toEqual({ status: 'confirmed', attendance_reviewed_at: null });
    expect(await events(seat)).toEqual(['no-show=completed']);
    expect(await noShowAudits(seat)).toHaveLength(1);
    expect(await notifications(seat, 'shift_assignment_no_show')).toHaveLength(1);
  });

  it('no late-clock-in notice for a seat already flagged as a no-show (it stays confirmed, the ledger excludes it)', async () => {
    const seat = await seedSeat(orgA, 45);
    await monitor();
    expect(await withOrg(seat.org, async (m) => (await discoverLateClockInInWorkspace(m, LATE_GRACE_MINUTES)).map((c) => c.assignment_id))).not.toContain(seat.assignmentId);
    await late();
    expect(await seatStatus(seat)).toEqual({ status: 'confirmed', attendance_reviewed_at: null });
    expect(await events(seat)).toEqual(['no-show=completed']);
    expect(await notifications(seat, 'late_clock_in')).toHaveLength(0);
  });

  it('a manager can still confirm the no-show (confirmed → no_show); it completes the running shift; the staff member can then not override it', async () => {
    const seat = await seedSeat(orgA, 45, 'in_progress');
    await monitor();
    expect(await seatStatus(seat)).toMatchObject({ status: 'confirmed' });
    expect(await shiftStatus(seat)).toBe('in_progress'); // the flag alone closes nothing

    const report = await reports.confirmNoShow(managerCtx(seat.org), seat.shiftId, seat.staff.profileId!);
    expect(report.staff.find((r) => r.staffProfileId === seat.staff.profileId)).toMatchObject({ assignmentStatus: 'no_show', noShowConfirmed: true, attendanceReviewed: true });
    const after = await seatStatus(seat);
    expect(after.status).toBe('no_show');
    expect(after.attendance_reviewed_at).not.toBeNull();
    expect(await shiftStatus(seat)).toBe('completed'); // the confirmation closed the last open seat (on main: stays in_progress)
    const [confirmed] = await audits(seat, 'attendance.no_show_confirmed', seat.assignmentId);
    expect(confirmed).toBeDefined();

    // The manager's decision stands: the staff member's own Check In is refused.
    await expect(attendance.checkIn(staffCtx(seat.org, seat.staff), { shiftId: seat.shiftId } as never)).rejects.toThrow(/flagged as missing/);
  });

  it('abuse: a staff member cannot confirm their own no-show (403); another organisation gets 404 and changes nothing', async () => {
    const seat = await seedSeat(orgA, 45);
    await monitor();
    await expect(reports.confirmNoShow(staffCtx(seat.org, seat.staff), seat.shiftId, seat.staff.profileId!)).rejects.toBeInstanceOf(ForbiddenException);

    const foreignStaff = await factory.createStaff({ id: orgB.manager.organisationId } as never, { owner: orgB.manager, label: 'bug004-foreign' });
    await expect(attendance.checkIn(staffCtx(orgB, foreignStaff), { shiftId: seat.shiftId } as never)).rejects.toBeInstanceOf(NotFoundException);
    await expect(attendance.clockIn(staffCtx(orgB, foreignStaff), { shiftId: seat.shiftId, qrToken: await signQr(seat) } as never)).rejects.toBeInstanceOf(NotFoundException);
    await expect(reports.confirmNoShow(managerCtx(orgB), seat.shiftId, seat.staff.profileId!)).rejects.toBeInstanceOf(NotFoundException);
    await expect(reports.getReport(managerCtx(orgB), seat.shiftId)).rejects.toBeInstanceOf(NotFoundException);

    expect(await seatStatus(seat)).toEqual({ status: 'confirmed', attendance_reviewed_at: null });
    expect(await audits(seat, 'attendance.no_show_confirmed', seat.assignmentId)).toHaveLength(0);
    expect(await audits(seat, 'attendance.checked_in', seat.assignmentId)).toHaveLength(0);
  });

  it('deploy review report (read-only): lists a seat already no_show before the deploy, per organisation, in its own tenant context; changes nothing', async () => {
    // A seat the pre-BUG-004 Worker moved to no_show (no data change at deploy, owner decision): it still blocks Check In.
    const legacyA = await seedSeat(orgA, 90);
    const legacyB = await seedSeat(orgB, 90);
    for (const s of [legacyA, legacyB]) {
      await withOrg(s.org, (m) => m.query(`UPDATE ${businessTables(m).shift_assignment} SET status = 'no_show' WHERE id = $1`, [s.assignmentId]));
    }
    await expect(attendance.checkIn(staffCtx(legacyA.org, legacyA.staff), { shiftId: legacyA.shiftId } as never)).rejects.toThrow(/flagged as missing/);

    const report = new LegacyNoShowReport(dataSource, tenantContext);
    const onlyA = await report.list({ organisationId: orgA.manager.organisationId });
    const rowA = onlyA.find((r) => r.shiftAssignmentId === legacyA.assignmentId);
    expect(rowA).toMatchObject({
      organisationId: orgA.manager.organisationId, workspaceId: orgA.manager.workspaceId, shiftId: legacyA.shiftId,
      staffProfileId: legacyA.staff.profileId, review: 'provisional', workerFlaggedAt: null,
    });
    expect(onlyA.every((r) => r.organisationId === orgA.manager.organisationId)).toBe(true);
    expect(onlyA.some((r) => r.shiftAssignmentId === legacyB.assignmentId)).toBe(false);
    // A flag-only seat (BUG-004) is not a legacy seat: it stays confirmed and is not listed.
    const flagged = await seedSeat(orgA, 45);
    await monitor();
    expect((await report.list({ organisationId: orgA.manager.organisationId })).some((r) => r.shiftAssignmentId === flagged.assignmentId)).toBe(false);

    const all = await report.list();
    expect(all.find((r) => r.shiftAssignmentId === legacyB.assignmentId)?.organisationId).toBe(orgB.manager.organisationId);
    expect(await seatStatus(legacyA)).toEqual({ status: 'no_show', attendance_reviewed_at: null });
    expect(await seatStatus(legacyB)).toEqual({ status: 'no_show', attendance_reviewed_at: null });
  });
});
