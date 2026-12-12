import 'reflect-metadata';
import { EmploymentStatus, ShiftAssignmentStatus, ShiftStatus } from '@rab/shared';
import { INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { OfflinePunchRejectedException } from '../../modules/attendance/exceptions/attendance.exceptions';
import { AttendanceService, OfflinePunchInput } from '../../modules/attendance/services/attendance.service';
import { JobRole } from '../../modules/scheduling/entities/job-role.entity';
import { Shift } from '../../modules/scheduling/entities/shift.entity';
import { ShiftAssignment } from '../../modules/scheduling/entities/shift-assignment.entity';
import { toTstzRange } from '../../modules/scheduling/utils/tstzrange';
import { StaffProfile } from '../../modules/staff/entities/staff-profile.entity';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { createAdminDataSource } from './helpers/admin-datasource';
import { businessTable } from './helpers/hws-fixtures';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Decision 106 (owner 2026-12-09): an offline punch goes through AttendanceService.applyOfflinePunch, the same clock-in /
 * clock-out code as the live routes, with an explicit applied time, under the shift's finalise lock. Offline stays OFF until M5
 * payroll adjustments and a pen test of /me/sync exist. Real Postgres, RLS on, production roles, the real service; no mocks
 * except the kill switch, which is turned ON in-process for the second group only to prove the layers behind it hold too:
 *  - kill switch off (the default, and the only value production can boot with): refused before any database work;
 *  - kill switch on, venue offline flag still locked false by the database CHECK: refused, nothing written;
 *  - a finalised report, a reviewed seat, another staff member's shift, no open attendance: each refused, nothing written;
 *  - the venue's offline flag cannot be turned on, even by the bootstrap owner (the CHECK lock holds until M5).
 * The live paths are unchanged: attendance-check-in / attendance-abuse-cases / sf2-layer2 cover them on this same code.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(180_000);

const HOUR = 3_600_000;

describeIfDb('Decision 106: offline punches through the AttendanceService path, offline locked off (integration)', () => {
  let app: INestApplication;
  let admin: DataSource;
  let dataSource: DataSource;
  let tenantContext: TenantContextService;
  let attendance: AttendanceService;
  let env: EnvironmentService;
  let factory: TestIdentityFactory;
  let orgId: string;
  let owner: TestIdentity;
  let staff: TestIdentity[];
  let venueId: string;
  let jobRoleId: string;
  /**
   * shiftOpen: staff 0 (no attendance), 1 (open live attendance), 2 (reviewed seat). shiftFinalised (report finalised): staff 3
   * (open live attendance), 4 (no attendance). Staff 5 is booked on neither.
   */
  let shiftOpen: string;
  let shiftFinalised: string;
  let openAttendanceId: string;

  const ctxOf = (who: TestIdentity): AuthContext => ({ organisationId: who.organisationId, workspaceId: owner.workspaceId, userId: who.userId, role: '' });
  const t = (table: string) => businessTable(owner.workspaceId!, table);
  const anchored = (offsetMs: number) => ({ kind: 'anchored' as const, claimedAt: new Date(Date.now() + offsetMs) });
  const punch = (type: 'clock_in' | 'clock_out', shiftId: string, over: Partial<OfflinePunchInput> = {}): OfflinePunchInput => ({
    type,
    shiftId,
    time: anchored(-5 * 60_000),
    qrToken: 'not-a-real-token',
    ...over,
  });

  /** Everything an offline punch could write, for this organisation. */
  async function snapshot(): Promise<Record<string, unknown>> {
    const [row] = (await admin.query(
      `SELECT (SELECT json_agg(json_build_object('id', id, 'status', status, 'in', clock_in_at, 'out', clock_out_at, 'offline', offline_recorded,
                                                 'inSource', clock_in_time_source, 'outSource', clock_out_time_source) ORDER BY id)
                 FROM ${t('attendance')} WHERE organisation_id = $1) AS attendance,
              (SELECT json_agg(json_build_object('id', id, 'status', status) ORDER BY id) FROM ${t('shift')} WHERE organisation_id = $1) AS shifts,
              (SELECT count(*) FROM core.audit_log WHERE organisation_id = $1)::int AS audit,
              (SELECT count(*) FROM core.realtime_event WHERE organisation_id = $1)::int AS realtime`,
      [orgId],
    )) as Array<Record<string, unknown>>;
    return row!;
  }

  /** The offline punch is refused with exactly `code` (a 409 OfflinePunchRejectedException) and nothing changed. */
  async function expectRefused(input: OfflinePunchInput, who: TestIdentity, code: string): Promise<void> {
    const before = await snapshot();
    const error = await attendance.applyOfflinePunch(ctxOf(who), input).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OfflinePunchRejectedException);
    expect({ code: (error as OfflinePunchRejectedException).code, status: (error as OfflinePunchRejectedException).getStatus() }).toEqual({ code, status: 409 });
    expect(await snapshot()).toEqual(before);
  }

  /** Runs `fn` with the given environment values in this process (every other variable unchanged), then restores them. */
  async function withEnv<T>(values: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
    const original = env.get.bind(env);
    const spy = jest.spyOn(env, 'get').mockImplementation(((key: Parameters<EnvironmentService['get']>[0]) =>
      key in values ? values[key] : original(key)) as EnvironmentService['get']);
    try {
      return await fn();
    } finally {
      spy.mockRestore();
    }
  }

  /** Every database path of the service: none may be reached while `fn` runs. */
  async function expectNoDatabaseWork(fn: () => Promise<void>): Promise<void> {
    const spies = [jest.spyOn(tenantContext, 'runInWorkspaceContext'), jest.spyOn(tenantContext, 'runInTenantContext'), jest.spyOn(dataSource, 'transaction')];
    try {
      await fn();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  /** Runs `fn` with the global kill switch ON in this process (every other variable unchanged), then restores it. */
  async function withKillSwitchOn<T>(fn: () => Promise<T>): Promise<T> {
    const original = env.get.bind(env);
    const spy = jest.spyOn(env, 'get').mockImplementation(((key: Parameters<EnvironmentService['get']>[0]) =>
      key === 'OFFLINE_ATTENDANCE_ENABLED' ? true : original(key)) as EnvironmentService['get']);
    try {
      return await fn();
    } finally {
      spy.mockRestore();
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    admin = createAdminDataSource();
    await admin.initialize();
    tenantContext = moduleRef.get(TenantContextService);
    attendance = moduleRef.get(AttendanceService);
    env = moduleRef.get(EnvironmentService);
    dataSource = moduleRef.get(DataSource);
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });

    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'offpath' });
    orgId = seeded.organisation.id;
    owner = seeded.managers[0]!;
    const ownerCtx: AuthContext = { organisationId: orgId, workspaceId: owner.workspaceId, userId: owner.userId, role: '' };
    staff = [];
    for (let i = 0; i < 6; i++) staff.push(await factory.createStaff(seeded.organisation, { owner, label: `offpath-s${i}` }));
    const startsAt = new Date(Date.now() - HOUR);
    const endsAt = new Date(Date.now() + 7 * HOUR);
    await tenantContext.runInTenantContext(ownerCtx, async (m) => {
      for (const s of staff) await m.update(StaffProfile, { id: s.profileId! }, { employmentStatus: EmploymentStatus.ACTIVE });
      venueId = (await m.save(Venue, { organisationId: orgId, name: `OffPath Venue ${randomUUID().slice(0, 6)}`, createdBy: owner.userId, workspaceId: owner.workspaceId! })).id;
      jobRoleId = (
        await m.save(JobRole, { organisationId: orgId, name: `OffPath Role ${randomUUID().slice(0, 6)}`, defaultRatePence: 1500, createdBy: owner.userId, workspaceId: owner.workspaceId! })
      ).id;
      const shift = async () =>
        (
          await m.save(Shift, {
            organisationId: orgId, venueId, jobRoleId, startsAt, endsAt, defaultStartsAt: startsAt, defaultEndsAt: endsAt, breakMinutes: 0,
            requiredCount: 4, payRatePence: 1500, status: ShiftStatus.IN_PROGRESS, createdBy: owner.userId, requestedBy: null, workspaceId: owner.workspaceId!,
          } as Partial<Shift>)
        ).id;
      shiftOpen = await shift();
      shiftFinalised = await shift();
      const seat = (shiftId: string, s: TestIdentity) =>
        m.save(ShiftAssignment, {
          organisationId: orgId, shiftId, staffProfileId: s.profileId!, status: ShiftAssignmentStatus.CONFIRMED, payRateSnapshotPence: 1500,
          assignedBy: owner.userId, period: toTstzRange(startsAt, endsAt), workspaceId: owner.workspaceId!,
        } as Partial<ShiftAssignment>);
      for (const i of [0, 1, 2]) await seat(shiftOpen, staff[i]!);
      for (const i of [3, 4]) await seat(shiftFinalised, staff[i]!);
    });
    // Fixture steps as the bootstrap owner (never a production path): open live attendances for staff 1 and 3, staff 2's seat
    // already reviewed, the finalised report of the second shift (after the attendance rows, as finalise would be).
    const openRow = async (shiftId: string, who: TestIdentity) =>
      ((await admin.query(
        `INSERT INTO ${t('attendance')} (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
         SELECT organisation_id, workspace_id, id, shift_id, staff_profile_id, now() - interval '50 minutes', 'clocked_in', 'staff'
           FROM ${t('shift_assignment')} WHERE shift_id = $1 AND staff_profile_id = $2 RETURNING id`,
        [shiftId, who.profileId],
      )) as Array<{ id: string }>)[0]!.id;
    openAttendanceId = await openRow(shiftOpen, staff[1]!);
    await openRow(shiftFinalised, staff[3]!);
    await admin.query(`UPDATE ${t('shift_assignment')} SET attendance_reviewed_at = now(), attendance_reviewed_by = $3 WHERE shift_id = $1 AND staff_profile_id = $2`, [
      shiftOpen,
      staff[2]!.profileId,
      owner.userId,
    ]);
    await admin.query(`INSERT INTO ${t('shift_report')} (organisation_id, workspace_id, shift_id, status, finalised_at, finalised_by) VALUES ($1, $2, $3, 'finalised', now(), $4)`, [
      orgId,
      owner.workspaceId,
      shiftFinalised,
      owner.userId,
    ]);
  });

  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  it('kill switch off (the default; production refuses to boot with it on): refused before any database work, for every kind of entry', async () => {
    expect(env.get('OFFLINE_ATTENDANCE_ENABLED')).not.toBe(true);
    // Every database path of the service goes through these: none may be reached.
    const spies = [jest.spyOn(tenantContext, 'runInWorkspaceContext'), jest.spyOn(tenantContext, 'runInTenantContext'), jest.spyOn(dataSource, 'transaction')];
    try {
      for (const [input, who] of [
        [punch('clock_in', shiftOpen), staff[0]!],
        [punch('clock_out', shiftOpen), staff[1]!],
        [punch('clock_in', shiftFinalised), staff[4]!],
        [punch('clock_in', randomUUID()), staff[5]!],
        [punch('clock_in', shiftOpen, { time: { kind: 'untrusted', reason: 'no_ticket' } }), staff[0]!],
      ] as const) {
        await expectRefused(input, who, 'OFFLINE_NOT_ENABLED');
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('kill switch on, venue offline flag locked false: clock-in and clock-out are refused OFFLINE_NOT_ENABLED and write nothing', async () => {
    const [venue] = (await admin.query(`SELECT offline_attendance_enabled FROM ${t('venue')} WHERE id = $1`, [venueId])) as Array<{ offline_attendance_enabled: boolean }>;
    expect(venue!.offline_attendance_enabled).toBe(false);
    await withKillSwitchOn(async () => {
      await expectRefused(punch('clock_in', shiftOpen), staff[0]!, 'OFFLINE_NOT_ENABLED');
      await expectRefused(punch('clock_out', shiftOpen, { time: anchored(-60_000) }), staff[1]!, 'OFFLINE_NOT_ENABLED');
    });
    const [row] = (await admin.query(`SELECT status, clock_out_at, offline_recorded FROM ${t('attendance')} WHERE id = $1`, [openAttendanceId])) as Array<Record<string, unknown>>;
    expect(row).toEqual({ status: 'clocked_in', clock_out_at: null, offline_recorded: false });
  });

  it('kill switch on: a finalised report, a reviewed seat and a clock-out with no open attendance are refused with their own codes', async () => {
    await withKillSwitchOn(async () => {
      await expectRefused(punch('clock_in', shiftFinalised), staff[4]!, 'REPORT_FINALISED');
      await expectRefused(punch('clock_out', shiftFinalised), staff[3]!, 'REPORT_FINALISED');
      await expectRefused(punch('clock_in', shiftOpen), staff[2]!, 'ATTENDANCE_ALREADY_REVIEWED');
      await expectRefused(punch('clock_out', shiftOpen), staff[0]!, 'NOT_CLOCKED_IN');
      // Staff 1's open attendance is on shiftOpen: an offline clock-out is bound to the entry's shift, never "any open row".
      await expectRefused(punch('clock_out', shiftFinalised), staff[1]!, 'NOT_CLOCKED_IN');
    });
  });

  it("kill switch on: another staff member's shift (even one whose report is finalised) and an unknown shift are the same 404, writing nothing", async () => {
    await withKillSwitchOn(async () => {
      for (const shiftId of [shiftOpen, shiftFinalised, randomUUID()]) {
        const before = await snapshot();
        await expect(attendance.applyOfflinePunch(ctxOf(staff[5]!), punch('clock_in', shiftId))).rejects.toBeInstanceOf(NotFoundException);
        expect(await snapshot()).toEqual(before);
      }
    });
  });

  it('owner rule M-2 (2026-12-12): a punch captured while offline was ON (anchored, an hour old, inside every limit) and synced after it was turned OFF is refused before any database work', async () => {
    expect(env.get('OFFLINE_ATTENDANCE_ENABLED')).not.toBe(true);
    await expectNoDatabaseWork(async () => {
      await expectRefused(punch('clock_in', shiftOpen, { time: anchored(-HOUR) }), staff[0]!, 'OFFLINE_NOT_ENABLED');
      await expectRefused(punch('clock_out', shiftOpen, { time: anchored(-HOUR + 60_000) }), staff[1]!, 'OFFLINE_NOT_ENABLED');
    });
  });

  it('owner rule M-2 (2026-12-12): kill switch on, a punch synced more than 72 h after its capture is refused SYNC_TOO_LATE before any database work, whatever the caller labelled it', async () => {
    expect(env.get('OFFLINE_SYNC_MAX_DELAY_HOURS')).toBe(72);
    const late = -(72 * HOUR + 60_000);
    await withKillSwitchOn(() =>
      expectNoDatabaseWork(async () => {
        await expectRefused(punch('clock_in', shiftOpen, { time: anchored(late) }), staff[0]!, 'SYNC_TOO_LATE');
        await expectRefused(punch('clock_out', shiftOpen, { time: anchored(late) }), staff[1]!, 'SYNC_TOO_LATE');
        await expectRefused(punch('clock_in', shiftOpen, { time: { kind: 'too_late', claimedAt: new Date(Date.now() + late) } }), staff[0]!, 'SYNC_TOO_LATE');
      }),
    );
    // Just inside 72 h the age check passes, and the punch meets the next layer (the venue's offline flag, locked false).
    await withKillSwitchOn(() => expectRefused(punch('clock_in', shiftOpen, { time: anchored(-(72 * HOUR - 60_000)) }), staff[0]!, 'OFFLINE_NOT_ENABLED'));
  });

  it('owner rule M-2: a stricter deployment sync delay is honoured (24 h: a 25 h old punch is SYNC_TOO_LATE), and a limit outside 1-72 fails closed', async () => {
    await withEnv({ OFFLINE_ATTENDANCE_ENABLED: true, OFFLINE_SYNC_MAX_DELAY_HOURS: 24 }, () =>
      expectNoDatabaseWork(() => expectRefused(punch('clock_in', shiftOpen, { time: anchored(-25 * HOUR) }), staff[0]!, 'SYNC_TOO_LATE')),
    );
    for (const bad of [0, 73, Number.NaN, undefined]) {
      await withEnv({ OFFLINE_ATTENDANCE_ENABLED: true, OFFLINE_SYNC_MAX_DELAY_HOURS: bad }, () =>
        expectNoDatabaseWork(() => expectRefused(punch('clock_in', shiftOpen, { time: anchored(-60_000) }), staff[0]!, 'SYNC_TOO_LATE')),
      );
    }
  });

  it("the venue's offline flag cannot be turned on, not even by the bootstrap owner: the database CHECK lock holds until M5", async () => {
    await expect(admin.query(`UPDATE ${t('venue')} SET offline_attendance_enabled = true WHERE id = $1`, [venueId])).rejects.toMatchObject({
      code: '23514',
      constraint: 'venue_offline_attendance_disabled',
    });
  });
});
