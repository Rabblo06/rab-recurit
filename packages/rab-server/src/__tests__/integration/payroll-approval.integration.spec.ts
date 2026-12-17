import 'reflect-metadata';

import { payForMinutes, PermissionFlag } from '@rab/shared';
import { BadRequestException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { PayrollAssistantService } from '../../modules/payroll/services/payroll-assistant.service';
import { PayrollService } from '../../modules/payroll/services/payroll.service';
import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { AttendanceQrService } from '../../modules/attendance/services/attendance-qr.service';
import { ROLE_DEFS } from '../../modules/manager/services/manager.service';
import { Shift } from '../../modules/scheduling/entities/shift.entity';
import { createAdminDataSource } from './helpers/admin-datasource';
import { approvalGrant, dropApprovalGrant, enrolTotp, freshApprovalProof } from './helpers/step-up-kit';
import { codeAt } from './helpers/mfa-test-kit';
import { AuthCacheRedisClientProvider } from '../../engine/core-modules/auth/services/auth-cache-redis-client.provider';
import { bookBeforeDeadline } from './helpers/book-before-deadline';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { businessTable, readyBusinessTables } from './helpers/hws-fixtures';
import { businessTables } from '../../engine/core-modules/tenant/business-tables';

/**
 * Payroll approval (PayrollRecord1786718800000, owner rule 2026-10-20): Clock out -> report finalised (attendance
 * approved) -> payroll_record pending_approval -> a workspace manager holding payroll.approve approves -> only then
 * the staff member's History projection carries payrollStatus approved + payrollApprovedPence. Real HTTP, real
 * PostgreSQL with RLS on (crewflow_app), no mocks. The scenarios below share one world and run in order.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

jest.setTimeout(240_000);

describeIfDb('payroll approval (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let factory: TestIdentityFactory;
  let tenantContext: TenantContextService;
  let attendanceQr: AttendanceQrService;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const RATE_PENCE = 1337; // odd rate so rounding is exercised
  const WORKED_TARGET_MINUTES = 247;
  // Owner decision 2026-10-20 (ManagerPayrollApproveDefault1786718900000): the production Manager role holds payroll.approve.
  const NO_APPROVE_PERMS = ROLE_DEFS.internal!.permissions.filter((p) => p !== PermissionFlag.PAYROLL_APPROVE);

  // org 1: approver A (own workspace) + manager B (same org & role, own workspace) + Venue Manager + five staff of A.
  let orgId: string;
  let a: TestIdentity;
  let b: TestIdentity;
  let vm: TestIdentity;
  let staff: TestIdentity[];
  let tokenA: string;
  let tokenB: string;
  let tokenVm: string;
  // Owner decision 5 (maker-checker): C is a second Internal Manager of A's workspace, the approver of what A prepared.
  let c: TestIdentity;
  let tokenC: string;
  let assistant: PayrollAssistantService;
  let payrollService: PayrollService;
  let redis: AuthCacheRedisClientProvider;
  /** A fresh step-up of the session right before approving (decision 5); returns the token. */
  /** Approvers must have 2FA (decision 5): each is enrolled once, on the session the suite uses. */
  const secrets = new Map<string, Buffer>();
  const ensureEnrolled = async (token: string, who: TestIdentity): Promise<Buffer> => {
    if (!secrets.has(who.userId)) secrets.set(who.userId, await enrolTotp(app, token, who.password));
    return secrets.get(who.userId)!;
  };
  /** A single-use, action-bound approval proof for this session (fixture grant; the real path is tested in (11)). */
  const stepped = async (token: string, who: TestIdentity): Promise<string> => {
    await ensureEnrolled(token, who);
    return approvalGrant(redis, token, who.userId);
  };
  let staffTokens: string[];
  let venueId: string;
  let jobRoleId: string;
  // org 2: a manager holding the production set only (payroll.view, NOT payroll.approve).
  let plain: TestIdentity;
  let tokenPlain: string;

  interface Worked { shiftId: string; attendanceId: string; workedMinutes: number; earnedPence: number }
  const worked: Record<string, Worked> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    assistant = moduleRef.get(PayrollAssistantService);
    payrollService = moduleRef.get(PayrollService);
    attendanceQr = moduleRef.get(AttendanceQrService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });

    const seeded = await factory.createOrganisationWithManagers(2, { workspace: true, permissions: 'production', label: 'payroll' });
    orgId = seeded.organisation.id;
    [a, b] = seeded.managers as [TestIdentity, TestIdentity];
    staff = [];
    for (let i = 0; i < 9; i++) staff.push(await factory.createStaff(seeded.organisation, { owner: a, label: `payroll-s${i}` }));
    // Offerable staff (the factory default employment status is not ACTIVE).
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'staff_profile')} SET employment_status = 'active' WHERE id = ANY($1::uuid[])`, [staff.map((s) => s.profileId)]);
    [tokenA, tokenB] = [await factory.login(a), await factory.login(b)];
    c = await factory.createWorkspaceCoManager(seeded.organisation, a, { label: 'payroll-c' });
    tokenC = await factory.login(c);
    redis = moduleRef.get(AuthCacheRedisClientProvider);
    staffTokens = [];
    for (const s of staff) staffTokens.push(await factory.login(s));

    const venue = await http().post('/rest/v1/venues').set(auth(tokenA)).send({ name: `Payroll Venue ${randomUUID().slice(0, 6)}`, type: 'hotel' });
    expect(venue.status).toBe(201);
    venueId = venue.body.id;
    const role = await http().post('/rest/v1/job-roles').set(auth(tokenA)).send({ name: `Role-${randomUUID()}`, defaultRatePence: RATE_PENCE });
    expect(role.status).toBe(201);
    jobRoleId = role.body.id;
    vm = await factory.createVenueManager(seeded.organisation, { owner: a, venueIds: [venueId], label: 'payroll-vm' });
    tokenVm = await factory.login(vm);

    const org2 = await factory.createOrganisationWithManagers(1, { workspace: true, permissions: NO_APPROVE_PERMS, label: 'payroll-plain' });
    plain = org2.managers[0]!;
    tokenPlain = await factory.login(plain);
  });

  afterAll(async () => {
    await app?.close();
    await adminDataSource?.destroy();
  });

  // ------------------------------------------------------------------ helpers

  async function signQr(shiftId: string): Promise<string> {
    return tenantContext.runInTenantContext({ organisationId: orgId, workspaceId: a.workspaceId, userId: a.userId, role: '' }, async (m) =>
      attendanceQr.sign(await m.findOneByOrFail(Shift, { id: shiftId })));
  }

  /** Shift started 5 minutes ago -> offer -> accept -> confirm -> clock in -> clock out -> manager corrects clock-in so the worked time is real. */
  async function workShift(staffIndex: number): Promise<Worked> {
    const s = staff[staffIndex]!;
    const token = staffTokens[staffIndex]!;
    const startsAt = new Date(Date.now() - 5 * 60_000);
    const endsAt = new Date(Date.now() + 8 * 3600_000);
    const shift = await http().post('/rest/v1/shifts').set(auth(tokenA))
      .send({ venueId, jobRoleId, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), requiredCount: 1 });
    expect(shift.status).toBe(201);
    const shiftId = shift.body.id as string;
    expect((await http().post(`/rest/v1/shifts/${shiftId}/publish`).set(auth(tokenA))).status).toBe(201);
    // Booked before the approval deadline (owner rule 2026-11-06), then moved back to the shift's window — fixture only.
    await bookBeforeDeadline(adminDataSource, shiftId, async () => {
      const offer = await http().post(`/rest/v1/shifts/${shiftId}/offers`).set(auth(tokenA)).send({ staffProfileId: s.profileId });
      expect({ status: offer.status, body: offer.body }).toMatchObject({ status: 201 });
      expect((await http().post(`/rest/v1/offers/${offer.body.id}/accept`).set(auth(token))).status).toBe(201);
      expect((await http().post(`/rest/v1/offers/${offer.body.id}/confirm`).set(auth(tokenA))).status).toBe(201);
    });
    // Check In (arrival) is required before Clock In for bookings made after 1786719450000.
    expect((await http().post('/rest/v1/attendance/check-in').set(auth(token)).send({ shiftId })).status).toBe(200);
    const inRes = await http().post('/rest/v1/attendance/clock-in').set(auth(token)).send({ shiftId, qrToken: await signQr(shiftId) });
    expect(inRes.status).toBe(201);
    const outRes = await http().post('/rest/v1/attendance/clock-out').set(auth(token)).send({ qrToken: await signQr(shiftId) });
    expect(outRes.status).toBe(201);
    const attendanceId = outRes.body.id as string;
    const clockOutAt = new Date(outRes.body.clockOutAt).getTime();
    // Worked time comes from moving the clock-in hours before the scheduled start: an unusually early clock-in
    // correction, so it is explicitly confirmed (owner brief 2026-11-15, 409 CLOCK_IN_CONFIRMATION_REQUIRED otherwise).
    const corrected = await http().post(`/rest/v1/attendance/${attendanceId}/correct`).set(auth(tokenA))
      .send({ field: 'clockInAt', newValue: new Date(clockOutAt - WORKED_TARGET_MINUTES * 60_000).toISOString(), reason: 'Payroll test: real worked time', confirmUnusualClockIn: true });
    expect(corrected.status).toBe(201);
    return { shiftId, attendanceId, workedMinutes: corrected.body.workedMinutes, earnedPence: corrected.body.earnedPence };
  }

  async function reviewAndFinalise(w: Worked, staffIndex: number, token = tokenA): Promise<void> {
    const reviewed = await http().post(`/rest/v1/attendance/report/shift/${w.shiftId}/staff/${staff[staffIndex]!.profileId}/attendance-review`).set(auth(token));
    expect(reviewed.status).toBe(200);
    const fin = await http().patch(`/rest/v1/attendance/report/shift/${w.shiftId}/finalise`).set(auth(token));
    expect({ status: fin.status, body: fin.body }).toMatchObject({ status: 200, body: { reportStatus: 'finalised' } });
  }

  const recordFor = async (attendanceId: string) =>
    (await adminDataSource.query(`SELECT * FROM ${businessTable(a.workspaceId!, 'payroll_record')} WHERE attendance_id = $1`, [attendanceId]))[0] as Record<string, any> | undefined;

  const historyRow = async (staffIndex: number, attendanceId: string) => {
    const res = await http().get('/rest/v1/attendance/me/history').set(auth(staffTokens[staffIndex]!));
    expect(res.status).toBe(200);
    return (res.body as Array<Record<string, unknown>>).find((r) => r.id === attendanceId);
  };

  const managerCtx = (identity: TestIdentity): AuthContext =>
    ({ organisationId: orgId, workspaceId: identity.workspaceId, userId: identity.userId, role: '' }) as AuthContext;

  // ------------------------------------------------------------------ the flow

  it('(1) clock-out alone creates no payroll: staff projection carries payrollStatus null and payrollApprovedPence null', async () => {
    worked.s0 = await workShift(0);
    expect(worked.s0.workedMinutes).toBeGreaterThan(0);
    expect(await recordFor(worked.s0.attendanceId)).toBeUndefined();
    const row = await historyRow(0, worked.s0.attendanceId);
    expect(row).toMatchObject({ payrollStatus: null, payrollApprovedPence: null });
    const active = await http().get('/rest/v1/attendance/me/active').set(auth(staffTokens[0]!));
    expect(active.status).toBe(200);
    expect(active.body.attendance).toBeNull();
  });

  it('(2) finalising the report creates exactly one pending_approval record with the frozen attendance snapshot', async () => {
    await reviewAndFinalise(worked.s0!, 0);
    const rec = await recordFor(worked.s0!.attendanceId);
    expect(rec).toMatchObject({
      status: 'pending_approval', organisation_id: orgId, workspace_id: a.workspaceId, shift_id: worked.s0!.shiftId,
      staff_profile_id: staff[0]!.profileId, worked_minutes: worked.s0!.workedMinutes, approved_at: null, approved_by: null,
    });
    expect(Number(rec!.amount_pence)).toBe(worked.s0!.earnedPence);
    const row = await historyRow(0, worked.s0!.attendanceId);
    expect(row).toMatchObject({ status: 'approved', payrollStatus: 'pending_approval', payrollApprovedPence: null });
    const list = await http().get('/rest/v1/payroll/records').set(auth(tokenA));
    expect(list.status).toBe(200);
    const listed = list.body.data.find((r: { attendanceId: string }) => r.attendanceId === worked.s0!.attendanceId);
    expect(listed).toMatchObject({ status: 'pending_approval', staffProfileId: staff[0]!.profileId, ownHours: false });
    expect(list.body.counts.pending_approval).toBeGreaterThanOrEqual(1);
    const audit = await adminDataSource.query(
      `SELECT metadata FROM core.audit_log WHERE organisation_id = $1 AND action = 'attendance.report_finalised' AND metadata->>'shiftId' = $2`, [orgId, worked.s0!.shiftId]);
    expect(audit[0].metadata.payrollRecords).toBe(1);
  });

  it('(7) amounts are integer pence: rate snapshot x worked minutes, rounded once (payForMinutes), equal to the attendance figure', async () => {
    const rec = (await recordFor(worked.s0!.attendanceId))!;
    const [{ rate }] = await adminDataSource.query(
      `SELECT sa.pay_rate_snapshot_pence AS rate FROM ${businessTable(a.workspaceId!, 'attendance')} a JOIN ${businessTable(a.workspaceId!, 'shift_assignment')} sa ON sa.id = a.shift_assignment_id WHERE a.id = $1`, [worked.s0!.attendanceId]);
    expect(Number(rate)).toBe(RATE_PENCE);
    expect(Number(rec.pay_rate_pence)).toBe(RATE_PENCE);
    const minutes = Number(rec.worked_minutes);
    // Independent BigInt half-up rounding, then the shared helper: both must agree with the stored bigint.
    const expected = (BigInt(RATE_PENCE) * BigInt(minutes) * 2n + 60n) / 120n;
    expect(BigInt(rec.amount_pence)).toBe(expected);
    expect(Number(rec.amount_pence)).toBe(payForMinutes(RATE_PENCE, minutes));
    expect(Number.isInteger(Number(rec.amount_pence))).toBe(true);
  });

  it('(5) another workspace manager (same org, holds payroll.approve) gets 404 and never sees the record', async () => {
    const id = (await recordFor(worked.s0!.attendanceId))!.id as string;
    expect((await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenB, b)))).status).toBe(404);
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenB)).send({ reason: 'Not mine to reject' })).status).toBe(404);
    const crossBulk = await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(await stepped(tokenB, b))).send({ ids: [id] });
    expect(crossBulk.status).toBe(200);
    expect(crossBulk.body).toEqual({ approved: [], blocked: [{ id, reason: 'not_found', message: expect.any(String) }] });
    const list = await http().get('/rest/v1/payroll/records').set(auth(tokenB));
    expect(list.status).toBe(200);
    expect(list.body.data.map((r: { id: string }) => r.id)).not.toContain(id);
    expect((await recordFor(worked.s0!.attendanceId))!.status).toBe('pending_approval');
  });

  it('(5) a manager without payroll.approve is refused (403); staff and Venue Manager sessions are refused (403)', async () => {
    const id = (await recordFor(worked.s0!.attendanceId))!.id as string;
    expect((await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(tokenPlain))).status).toBe(403);
    expect((await http().get('/rest/v1/payroll/records').set(auth(tokenPlain))).status).toBe(200); // payroll.view only
    const staffRes = await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(staffTokens[0]!));
    expect(staffRes.status).toBe(403);
    expect((await http().get('/rest/v1/payroll/records').set(auth(staffTokens[0]!))).status).toBe(403);
    expect((await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(tokenVm))).status).toBe(403);
    expect((await http().get('/rest/v1/payroll/records').set(auth(tokenVm))).status).toBe(403);
    expect((await recordFor(worked.s0!.attendanceId))!.status).toBe('pending_approval');
    const caps = await http().get('/rest/v1/auth/capabilities').set(auth(tokenPlain));
    expect(caps.body).toMatchObject({ 'payroll.view': true, 'payroll.approve': false });
    expect((await http().get('/rest/v1/auth/capabilities').set(auth(tokenA))).body['payroll.approve']).toBe(true);
  });

  it('owner default: the production Manager role (Initial + Internal Managers) holds payroll.approve; Venue Manager and Staff roles do not', async () => {
    expect(ROLE_DEFS.internal!.permissions).toContain(PermissionFlag.PAYROLL_APPROVE);
    expect(ROLE_DEFS.venue!.permissions).not.toContain(PermissionFlag.PAYROLL_APPROVE);
    const held = await adminDataSource.query(
      `SELECT r.key, bool_or(p.key = 'payroll.approve') AS approve FROM core.role r
         LEFT JOIN core.role_permission rp ON rp.role_id = r.id LEFT JOIN core.permission p ON p.id = rp.permission_id
        WHERE r.organisation_id = $1 GROUP BY r.key ORDER BY r.key`, [orgId]);
    expect(held).toEqual([
      { key: 'manager', approve: true },
      { key: 'staff', approve: false },
      { key: 'venue_manager', approve: false },
    ]);
    // A is an ordinary (non-Initial) Internal Manager.
    const [profile] = await adminDataSource.query(`SELECT type, is_initial_manager FROM core.manager_profile WHERE user_id = $1`, [a.userId]);
    expect(profile).toEqual({ type: 'internal', is_initial_manager: false });
    expect((await http().get('/rest/v1/auth/capabilities').set(auth(tokenVm))).body['payroll.approve']).toBe(false);
  });

  it('(3) approve: a non-Initial Internal Manager approves in their own workspace — 200, audited, and only now staff history carries payrollStatus approved + payrollApprovedPence', async () => {
    const id = (await recordFor(worked.s0!.attendanceId))!.id as string;
    const res = await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenC, c)));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, status: 'approved', approvedByName: 'Second Approver', amountPence: worked.s0!.earnedPence });
    const rec = (await recordFor(worked.s0!.attendanceId))!;
    expect(rec).toMatchObject({ status: 'approved', approved_by: c.userId, statement_status: 'pending', statement_file_id: null, statement_notified_at: null });
    expect(res.body.statement).toEqual({ state: 'processing', fileId: null, filename: null, generatedAt: null, notifiedAt: null });
    expect(rec.approved_at).not.toBeNull();
    const row = await historyRow(0, worked.s0!.attendanceId);
    expect(row).toMatchObject({ payrollStatus: 'approved', payrollApprovedPence: worked.s0!.earnedPence });
    expect(typeof row!.payrollApprovedPence).toBe('number');
    const audit = await adminDataSource.query(
      `SELECT actor_user_id, metadata FROM core.audit_log WHERE organisation_id = $1 AND action = 'payroll_record.approved' AND entity_id = $2`, [orgId, id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: c.userId, metadata: expect.objectContaining({ amountPence: worked.s0!.earnedPence, bulk: false }) });
  });

  it('(9) invalid transitions are 409: approve twice, reject an approved record', async () => {
    const id = (await recordFor(worked.s0!.attendanceId))!.id as string;
    expect((await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenC, c)))).status).toBe(409);
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: 'Too late to reject' })).status).toBe(409);
    expect((await recordFor(worked.s0!.attendanceId))!.status).toBe('approved');
    const audits = await adminDataSource.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE entity_id = $1`, [id]);
    expect(audits[0].n).toBe(1);
  });

  it('(4) reject: reason required, audited, never approved in the staff projection; a rejected record cannot be re-rejected or approved', async () => {
    worked.s1 = await workShift(1);
    await reviewAndFinalise(worked.s1, 1);
    const id = (await recordFor(worked.s1.attendanceId))!.id as string;
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({})).status).toBe(400);
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: 'x' })).status).toBe(400);
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: 'Hours disputed', status: 'approved' })).status).toBe(400);
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: 'Hours disputed', organisationId: randomUUID() })).status).toBe(400);
    const res = await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: '  Hours disputed by venue  ' });
    expect(res.status).toBe(200);
    // Decision 6: a rejected record goes straight back to draft, keeping who rejected it and why.
    expect(res.body).toMatchObject({ status: 'draft', rejectionReason: 'Hours disputed by venue', rejectedByName: 'Manager Test' });
    const row = await historyRow(1, worked.s1.attendanceId);
    expect(row).toMatchObject({ payrollStatus: 'draft', payrollApprovedPence: null });
    expect((await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenC, c)))).status).toBe(409);
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: 'Again' })).status).toBe(409);
    const audit = await adminDataSource.query(`SELECT metadata FROM core.audit_log WHERE action = 'payroll_record.rejected' AND entity_id = $1`, [id]);
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata.reason).toBe('Hours disputed by venue');
  });

  it('(8) approving one record never approves another; bulk approve reports per-id results and never approves an ineligible id', async () => {
    worked.s2 = await workShift(2);
    await reviewAndFinalise(worked.s2, 2);
    // A Venue Manager linked to the venue finalises s3's report: the record is still created (insert-only for them).
    worked.s3 = await workShift(3);
    await reviewAndFinalise(worked.s3, 3, tokenVm);
    const id2 = (await recordFor(worked.s2.attendanceId))!.id as string;
    const id3 = (await recordFor(worked.s3.attendanceId))!.id as string;
    const id0 = (await recordFor(worked.s0!.attendanceId))!.id as string; // approved
    const id1 = (await recordFor(worked.s1!.attendanceId))!.id as string; // rejected
    expect((await recordFor(worked.s3.attendanceId))!.status).toBe('pending_approval');

    // Single approve of s2 leaves s3 pending.
    expect((await http().post(`/rest/v1/payroll/records/${id2}/approve`).set(auth(await stepped(tokenC, c)))).status).toBe(200);
    expect((await recordFor(worked.s3.attendanceId))!.status).toBe('pending_approval');
    expect((await historyRow(3, worked.s3.attendanceId))).toMatchObject({ payrollStatus: 'pending_approval', payrollApprovedPence: null });

    // Malformed batches are refused outright (DTO) and touch nothing.
    expect((await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(tokenA)).send({ ids: [id3, 'not-a-uuid'] })).status).toBe(400);
    expect((await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(tokenA)).send({ ids: [id3, id3] })).status).toBe(400);
    expect((await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(tokenA)).send({ ids: [] })).status).toBe(400);
    expect((await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(tokenA)).send({ ids: [id3], status: 'approved' })).status).toBe(400);
    expect((await recordFor(worked.s3.attendanceId))!.status).toBe('pending_approval');

    // Mixed selection: each id authorised on its own; only eligible ids are approved, the rest are reported back.
    worked.s4 = await workShift(4);
    await reviewAndFinalise(worked.s4, 4);
    const id4 = (await recordFor(worked.s4.attendanceId))!.id as string;
    const unknown = randomUUID();
    const attendanceIdNotARecord = worked.s2.attendanceId; // an attendance id is never an approvable payroll record id
    const bulk = await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(await stepped(tokenC, c))).send({ ids: [id3, unknown, id0, id1, id4, attendanceIdNotARecord] });
    expect(bulk.status).toBe(200);
    expect(bulk.body.approved.map((r: { id: string; status: string; statement: { state: string } }) => [r.id, r.status, r.statement.state]).sort())
      .toEqual([[id3, 'approved', 'processing'], [id4, 'approved', 'processing']].sort());
    const NF = "Payroll can't be approved until verified hours and pay are available.";
    const NR = 'This payroll record is not ready for approval.';
    expect(bulk.body.blocked).toEqual([
      { id: unknown, reason: 'not_found', message: NF },
      { id: id0, reason: 'not_ready', message: NR },
      { id: id1, reason: 'not_ready', message: NR },
      { id: attendanceIdNotARecord, reason: 'not_found', message: NF },
    ]);
    expect((await recordFor(worked.s1!.attendanceId))!.status).toBe('draft');
    const audits = await adminDataSource.query(
      `SELECT count(*)::int AS n FROM core.audit_log WHERE action = 'payroll_record.approved' AND entity_id::text = ANY($1::text[]) AND (metadata->>'bulk')::boolean`, [[id3, id4]]);
    expect(audits[0].n).toBe(2);
    // Re-sending the same batch approves nothing new.
    const again = await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(await stepped(tokenC, c))).send({ ids: [id3, id4] });
    expect(again.body.approved).toEqual([]);
    expect(again.body.blocked.map((b: { reason: string }) => b.reason)).toEqual(['not_ready', 'not_ready']);
    expect(await historyRow(3, worked.s3.attendanceId)).toMatchObject({ payrollStatus: 'approved', payrollApprovedPence: worked.s3.earnedPence });
  });

  it('(6) staff only ever read their OWN payroll record (RLS + API); Venue Managers read none', async () => {
    // API: staff 0's history never contains another staff member's attendance or payroll figures.
    const history0 = await http().get('/rest/v1/attendance/me/history').set(auth(staffTokens[0]!));
    expect(history0.body.map((r: { id: string }) => r.id)).toEqual([worked.s0!.attendanceId]);
    // RLS: bound as staff 0, the payroll table shows exactly their own row.
    const asStaff0 = await tenantContext.runInWorkspaceContext(
      { organisationId: orgId, workspaceId: staff[0]!.workspaceId, userId: staff[0]!.userId, role: '' } as AuthContext,
      (m) => m.query(`SELECT attendance_id FROM ${businessTables(m).payroll_record}`));
    expect(asStaff0.map((r: { attendance_id: string }) => r.attendance_id)).toEqual([worked.s0!.attendanceId]);
    // Directly naming another staff member's record id still returns nothing.
    const other = await tenantContext.runInWorkspaceContext(
      { organisationId: orgId, workspaceId: staff[0]!.workspaceId, userId: staff[0]!.userId, role: '' } as AuthContext,
      (m) => m.query(`SELECT id FROM ${businessTables(m).payroll_record} WHERE attendance_id = $1`, [worked.s2!.attendanceId]));
    expect(other).toEqual([]);
    const asVm = await tenantContext.runInWorkspaceContext(
      { organisationId: orgId, workspaceId: vm.workspaceId, userId: vm.userId, role: '' } as AuthContext,
      (m) => m.query(`SELECT id FROM ${businessTables(m).payroll_record}`));
    expect(asVm).toEqual([]);
    const asManagerB = await tenantContext.runInWorkspaceContext(managerCtx(b), (m) => m.query(`SELECT id FROM ${businessTables(m).payroll_record}`));
    expect(asManagerB).toEqual([]);
  });

  it('staff pay statements: GET /payroll/me/statements lists only the caller own approved records; managers and Venue Managers cannot use it', async () => {
    const mine = await http().get('/rest/v1/payroll/me/statements').set(auth(staffTokens[3]!));
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual({
      total: 1,
      data: [{
        payrollRecordId: (await recordFor(worked.s3!.attendanceId))!.id, status: 'approved', attendanceId: worked.s3!.attendanceId, shiftId: worked.s3!.shiftId,
        venueName: expect.any(String), roleName: expect.any(String), startsAt: expect.any(String), endsAt: expect.any(String),
        workedMinutes: worked.s3!.workedMinutes, payRatePence: RATE_PENCE, amountPence: worked.s3!.earnedPence, approvedAt: expect.any(String), payrollPeriod: null, payday: null, allocationStatus: 'unallocated',
        statement: { state: 'processing', fileId: null, filename: null, generatedAt: null, notifiedAt: null },
      }],
    });
    // Rejected (s1) never appears.
    expect((await http().get('/rest/v1/payroll/me/statements').set(auth(staffTokens[1]!))).body).toEqual({ total: 0, data: [] });
    expect((await http().get('/rest/v1/payroll/me/statements').set(auth(tokenA))).status).toBe(403);
    expect((await http().get('/rest/v1/payroll/me/statements').set(auth(tokenVm))).status).toBe(403);
    expect((await http().get('/rest/v1/payroll/me/statements?staffProfileId=' + staff[0]!.profileId).set(auth(staffTokens[3]!))).status).toBe(400);
  });

  it('period read model: this workspace only, verified figures only, stage derived from real rows', async () => {
    const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
    const res = await http().get(`/rest/v1/payroll/period?month=${month}`).set(auth(tokenA));
    expect(res.status).toBe(200);
    const byAttendance = new Map<string, Record<string, unknown>>(res.body.rows.map((r: { attendanceId: string }) => [r.attendanceId, r]));
    expect(byAttendance.get(worked.s0!.attendanceId)).toMatchObject({ stage: 'completed', payrollStatus: 'approved', amountPence: worked.s0!.earnedPence, workedMinutes: worked.s0!.workedMinutes });
    expect(byAttendance.get(worked.s1!.attendanceId)).toMatchObject({ stage: 'rejected' });
    // A clocked-out attendance with no payroll record yet: in progress, no record id, no figures.
    const extra = await workShift(5);
    const again = await http().get(`/rest/v1/payroll/period?month=${month}`).set(auth(tokenA));
    expect(again.body.rows.find((r: { attendanceId: string }) => r.attendanceId === extra.attendanceId))
      .toMatchObject({ stage: 'in_progress', payrollRecordId: null, payrollStatus: null, workedMinutes: null, amountPence: null, payRatePence: null, statement: null });
    // Other workspace manager: empty; Venue Manager refused; bad month 400.
    expect((await http().get(`/rest/v1/payroll/period?month=${month}`).set(auth(tokenB))).body.rows).toEqual([]);
    expect((await http().get(`/rest/v1/payroll/period?month=${month}`).set(auth(tokenVm))).status).toBe(403);
    expect((await http().get('/rest/v1/payroll/period?month=2026-13').set(auth(tokenA))).status).toBe(400);
    // The extra attendance stays unapprovable: its id is not a payroll record.
    const tryIt = await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(await stepped(tokenC, c))).send({ ids: [extra.attendanceId] });
    expect(tryIt.body).toMatchObject({ approved: [], blocked: [{ reason: 'not_found' }] });
    expect((await http().post(`/rest/v1/payroll/records/${extra.attendanceId}/approve`).set(auth(await stepped(tokenC, c)))).status).toBe(404);
  });

  it('(11) decision 5: whoever reviewed or finalised the timesheet never approves it; approving needs a fresh, single-use, action-bound 2FA proof; no override', async () => {
    const PREPARED = 'You reviewed or finalised the timesheet for these hours, so another payroll approver must approve them.';
    const refusals = async (userId: string) => (await adminDataSource.query(
      `SELECT count(*)::int AS n FROM core.audit_log WHERE actor_user_id = $1 AND action = 'auth.step_up_failed' AND metadata->>'action' = 'payroll.record.approve'`, [userId]))[0].n as number;
    const approveAs = (token: string, id: string) => http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(token));
    worked.s6 = await workShift(6);
    await reviewAndFinalise(worked.s6, 6); // reviewed and finalised by A
    const id = (await recordFor(worked.s6.attendanceId))!.id as string;

    // A prepared it: refused even with a valid proof, single and bulk; nothing written.
    const own = await approveAs(await stepped(tokenA, a), id);
    expect({ status: own.status, message: own.body.message }).toEqual({ status: 403, message: PREPARED });
    const ownBulk = await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(await stepped(tokenA, a))).send({ ids: [id] });
    expect(ownBulk.body).toEqual({ approved: [], blocked: [{ id, reason: 'prepared_by_you', message: PREPARED }] });
    // The database refuses the same approval written directly by the runtime role (core.payroll_record_guard, 42501).
    await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
      `UPDATE ${businessTables(m).payroll_record} SET status = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1`, [id, a.userId]))).rejects.toMatchObject({ code: '42501' });
    // Workspace copy, tampering: A re-points the report's finaliser and the seat's reviewer to C (the live who-prepared columns
    // are writable). The guard still refuses A, from the insert-only audit history of the finalisation and the review.
    const reportTable = businessTable(a.workspaceId!, 'shift_report');
    const seatTable = businessTable(a.workspaceId!, 'shift_assignment');
    await adminDataSource.query(`UPDATE ${reportTable} SET finalised_by = $2 WHERE shift_id = $1`, [worked.s6.shiftId, c.userId]);
    await adminDataSource.query(`UPDATE ${seatTable} SET attendance_reviewed_by = $2 WHERE shift_id = $1`, [worked.s6.shiftId, c.userId]);
    try {
      await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
        `UPDATE ${businessTables(m).payroll_record} SET status = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1`, [id, a.userId]))).rejects.toMatchObject({ code: '42501' });
      const tampered = await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenA, a)));
      expect({ status: tampered.status, message: tampered.body.message }).toEqual({ status: 403, message: PREPARED });
    } finally {
      await adminDataSource.query(`UPDATE ${reportTable} SET finalised_by = $2 WHERE shift_id = $1`, [worked.s6.shiftId, a.userId]);
      await adminDataSource.query(`UPDATE ${seatTable} SET attendance_reviewed_by = $2 WHERE shift_id = $1`, [worked.s6.shiftId, a.userId]);
    }
    expect((await recordFor(worked.s6.attendanceId))!).toMatchObject({ status: 'pending_approval', approved_by: null });

    const secretC = await ensureEnrolled(tokenC, c);
    // No proof for this action on C's session: 403 STEP_UP_REQUIRED (with the action), refusal audited, nothing written.
    await dropApprovalGrant(redis, tokenC);
    const before = await refusals(c.userId);
    const none = await approveAs(tokenC, id);
    expect({ status: none.status, code: none.body.code, action: none.body.action }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED', action: 'payroll.record.approve' });
    const noneBulk = await http().post('/rest/v1/payroll/records/bulk-approve').set(auth(tokenC)).send({ ids: [id] });
    expect({ status: noneBulk.status, code: noneBulk.body.code }).toEqual({ status: 403, code: 'STEP_UP_REQUIRED' });
    expect(await refusals(c.userId)).toBe(before + 2);
    // The session's ORDINARY grant — what a fresh sign-in (with its second factor) or a plain step-up records — is not a proof
    // for approval, even with the factor in it.
    const sid = (JSON.parse(Buffer.from(tokenC.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;
    const sessionKey = `crewflow:test:step-up:${createHash('sha256').update(sid).digest('hex')}`;
    for (const via of ['sign_in', 'password'] as const) {
      await redis.client.set(sessionKey, JSON.stringify({ u: c.userId, mfa: true, at: Date.now(), via }), 'PX', 60_000);
      expect((await approveAs(tokenC, id)).body.code).toBe('STEP_UP_REQUIRED');
    }
    // A sign-in grant planted under the action key is refused too (only a password / SSO re-auth proof with a code counts).
    await redis.client.set(`${sessionKey}:action:payroll.record.approve`, JSON.stringify({ u: c.userId, mfa: true, at: Date.now(), via: 'sign_in' }), 'PX', 60_000);
    expect((await approveAs(tokenC, id)).body.code).toBe('STEP_UP_REQUIRED');
    // A proof for ANOTHER action (finalising a run) does not approve a record.
    await approvalGrant(redis, tokenC, c.userId, 'payroll.run.finalise');
    expect((await approveAs(tokenC, id)).body.code).toBe('STEP_UP_REQUIRED');
    // An approver WITHOUT 2FA is refused outright, whatever grant the session holds.
    const d = await factory.createWorkspaceCoManager({ id: orgId }, a, { label: 'payroll-d' });
    const tokenD = await approvalGrant(redis, await factory.login(d), d.userId);
    const unenrolled = await approveAs(tokenD, id);
    expect({ status: unenrolled.status, code: unenrolled.body.code }).toEqual({ status: 403, code: 'STEP_UP_MFA_ENROLMENT_REQUIRED' });
    expect((await recordFor(worked.s6.attendanceId))!.status).toBe('pending_approval');
    // Another organisation's manager with a valid proof: still 404 (the tenant boundary is not disclosed).
    const other = await factory.createOrganisationWithManagers(1, { workspace: true, permissions: 'production', label: 'payroll-other' });
    const otherToken = await factory.login(other.managers[0]!);
    expect((await approveAs(await stepped(otherToken, other.managers[0]!), id)).status).toBe(404);

    // The real path: POST /auth/step-up with password + a current code + the action, then exactly ONE approval.
    const proof = await freshApprovalProof(app, tokenC, c.password, codeAt(secretC, 0), 'payroll.record.approve');
    expect(proof.status).toBe(200);
    const ok = await approveAs(tokenC, id);
    expect(ok.status).toBe(200);
    expect((await recordFor(worked.s6.attendanceId))!).toMatchObject({ status: 'approved', approved_by: c.userId });
    // The grant was burned: a second approval on the same proof is refused.
    worked.s7 = await workShift(7);
    await reviewAndFinalise(worked.s7, 7);
    const id7 = (await recordFor(worked.s7.attendanceId))!.id as string;
    expect((await approveAs(tokenC, id7)).body.code).toBe('STEP_UP_REQUIRED');
    expect((await recordFor(worked.s7.attendanceId))!.status).toBe('pending_approval');
  });

  it('(11b) decision 5: a manager who REVIEWED the attendance (but did not finalise the report) cannot approve it (service 403 + DB 42501)', async () => {
    const PREPARED = 'You reviewed or finalised the timesheet for these hours, so another payroll approver must approve them.';
    const w = await workShift(8);
    // A reviews the seat; the Venue Manager finalises the report: A is a preparer without being the finaliser.
    expect((await http().post(`/rest/v1/attendance/report/shift/${w.shiftId}/staff/${staff[8]!.profileId}/attendance-review`).set(auth(tokenA))).status).toBe(200);
    expect((await http().patch(`/rest/v1/attendance/report/shift/${w.shiftId}/finalise`).set(auth(tokenVm))).status).toBe(200);
    const id = (await recordFor(w.attendanceId))!.id as string;
    const res = await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenA, a)));
    expect({ status: res.status, message: res.body.message }).toEqual({ status: 403, message: PREPARED });
    await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
      `UPDATE ${businessTables(m).payroll_record} SET status = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1`, [id, a.userId]))).rejects.toMatchObject({ code: '42501' });
    // C (neither reviewer nor finaliser) approves it.
    expect((await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenC, c)))).status).toBe(200);
  });

  it('(12) decision 6: rejected goes back to draft; the finalising manager is told why (in-app + email), the staff member gets a neutral notice; never approvable or payable as it is', async () => {
    const extra = await factory.createStaff({ id: orgId }, { owner: a, label: 'payroll-rejected' });
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'staff_profile')} SET employment_status = 'active' WHERE id = $1`, [extra.profileId]);
    staff.push(extra);
    staffTokens.push(await factory.login(extra));
    const i = staff.length - 1;
    const w = await workShift(i);
    await reviewAndFinalise(w, i, tokenVm); // the Venue Manager finalised (approved) these hours
    const id = (await recordFor(w.attendanceId))!.id as string;
    const REASON = 'Break of 45 minutes not deducted, per Ann at the venue';
    const res = await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: REASON });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'draft', rejectionReason: REASON, rejectedByName: 'Manager Test' });
    expect(await recordFor(w.attendanceId)).toMatchObject({ status: 'draft', rejected_by: a.userId, rejection_reason: REASON, approved_by: null });
    const actions = await adminDataSource.query(`SELECT action FROM core.audit_log WHERE organisation_id = $1 AND entity_id::text = $2`, [orgId, id]);
    expect(actions.map((r: { action: string }) => r.action).sort()).toEqual(['payroll_record.rejected', 'payroll_record.returned_to_draft']);
    // The finaliser here is a Venue Manager (never sees payroll content): in-app "needs re-checking" without the reason, and an
    // email that only says something needs re-checking.
    const vmNotes = await adminDataSource.query(`SELECT title, message FROM core.notification WHERE user_id = $1 AND type = 'payroll_record_rejected'`, [vm.userId]);
    expect(vmNotes).toHaveLength(1);
    expect(vmNotes[0]).toMatchObject({ title: 'Hours need re-checking', message: expect.stringContaining('need re-checking') });
    for (const leak of [REASON, 'Break', 'Ann', 'payroll']) expect(vmNotes[0].message).not.toContain(leak);
    const vmMail = await adminDataSource.query(`SELECT rendered_text FROM core.email_outbox WHERE target_user_id = $1 AND rendered_subject = 'Hours need re-checking'`, [vm.userId]);
    expect(vmMail).toHaveLength(1);
    expect(vmMail[0].rendered_text).toContain('needs re-checking');
    for (const leak of [REASON, 'Break', 'Ann', extra.email.split('@')[0]!]) expect(vmMail[0].rendered_text).not.toContain(leak);
    // The staff member: a neutral in-app notice, never the reason, and no email by default.
    const staffNotes = await adminDataSource.query(`SELECT title, message FROM core.notification WHERE user_id = $1 AND type = 'payroll_hours_rechecked'`, [extra.userId]);
    expect(staffNotes).toHaveLength(1);
    expect(staffNotes[0]).toMatchObject({ title: 'Your hours are being re-checked', message: expect.stringContaining('are being re-checked') });
    for (const word of ['Break', 'Ann', REASON]) expect(staffNotes[0].message).not.toContain(word);
    expect(await adminDataSource.query(`SELECT 1 FROM core.email_outbox WHERE target_user_id = $1 AND rendered_subject = 'Your hours are being re-checked'`, [extra.userId])).toEqual([]);
    // The rejecting manager is not notified about their own decision.
    expect(await adminDataSource.query(`SELECT 1 FROM core.notification WHERE user_id = $1 AND type = 'payroll_record_rejected'`, [a.userId])).toEqual([]);
    // As it is, the draft can be neither rejected again nor approved (state machine and the DB guard), never paid or put in a
    // run (runs take approved records only), and staff History never shows it approved.
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: 'Again please' })).status).toBe(409);
    await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
      `UPDATE ${businessTables(m).payroll_record} SET status = 'approved', approved_at = now(), approved_by = $2 WHERE id = $1`, [id, a.userId]))).rejects.toMatchObject({ code: '23514' });
    expect(await historyRow(i, w.attendanceId)).toMatchObject({ payrollStatus: 'draft', payrollApprovedPence: null });
    const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
    const period = await http().get(`/rest/v1/payroll/period?month=${month}`).set(auth(tokenA));
    expect(period.body.rows.find((r: { attendanceId: string }) => r.attendanceId === w.attendanceId)).toMatchObject({ stage: 'rejected', payrollStatus: 'draft' });
  });

  it('(12b) decision 6, review of #338: an internal finaliser with payroll.view sees the reason in-app (never by email); without payroll.view, or archived, no reason; the assistant still counts the draft as rejected', async () => {
    const addStaff = async (label: string): Promise<number> => {
      const s = await factory.createStaff({ id: orgId }, { owner: a, label });
      await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'staff_profile')} SET employment_status = 'active' WHERE id = $1`, [s.profileId]);
      staff.push(s);
      staffTokens.push(await factory.login(s));
      return staff.length - 1;
    };
    const rejectedNotes = async () => (await adminDataSource.query(
      `SELECT title, message FROM core.notification WHERE user_id = $1 AND type = 'payroll_record_rejected' ORDER BY created_at, id`, [c.userId])) as Array<{ title: string; message: string }>;
    const queueBefore = (await assistant.assistantApprovalQueue(managerCtx(a), null, 'Europe/London')).rejected;
    // A Manager reviews and finalises only the shifts they created (canReadShift): FIXTURE step, the worked shift is handed
    // to C as its creator so C can be the finaliser. Payroll itself is workspace-wide, so A still rejects the record.
    const ownedByC = (w: Worked) =>
      adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'shift')} SET created_by = $2 WHERE id = $1`, [w.shiftId, c.userId]);

    // (a) C (a workspace manager holding payroll.view) finalised; A rejects: C sees the reason in-app, the email never has it.
    const i1 = await addStaff('payroll-rej-c1');
    const w1 = await workShift(i1);
    await ownedByC(w1);
    await reviewAndFinalise(w1, i1, tokenC);
    const id1 = (await recordFor(w1.attendanceId))!.id as string;
    const REASON1 = 'Overtime not agreed with Bob at the venue';
    expect((await http().post(`/rest/v1/payroll/records/${id1}/reject`).set(auth(tokenA)).send({ reason: REASON1 })).status).toBe(200);
    let notes = await rejectedNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'Payroll record rejected', message: expect.stringContaining(REASON1) });
    const mail = await adminDataSource.query(`SELECT rendered_text FROM core.email_outbox WHERE target_user_id = $1 AND rendered_subject = 'Payroll record rejected'`, [c.userId]);
    expect(mail).toHaveLength(1);
    for (const leak of [REASON1, 'Bob', staff[i1]!.email.split('@')[0]!]) expect(mail[0].rendered_text).not.toContain(leak);
    // The approval queue the assistant reads still counts it as rejected (it is a draft with a rejection).
    expect((await assistant.assistantApprovalQueue(managerCtx(a), null, 'Europe/London')).rejected).toBe(queueBefore + 1);

    // (b) payroll.view revoked for C (a per-user override, resolved server-side): no reason, in-app or by email.
    const i2 = await addStaff('payroll-rej-c2');
    const w2 = await workShift(i2);
    await ownedByC(w2);
    await reviewAndFinalise(w2, i2, tokenC);
    const id2 = (await recordFor(w2.attendanceId))!.id as string;
    await adminDataSource.query(
      `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect) SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = 'payroll.view'`,
      [c.userId, orgId]);
    const REASON2 = 'Second shift disputed by Carol';
    try {
      expect((await http().post(`/rest/v1/payroll/records/${id2}/reject`).set(auth(tokenA)).send({ reason: REASON2 })).status).toBe(200);
    } finally {
      await adminDataSource.query(
        `DELETE FROM core.user_permission_override WHERE user_id = $1 AND permission_id = (SELECT id FROM core.permission WHERE key = 'payroll.view')`, [c.userId]);
    }
    notes = await rejectedNotes();
    expect(notes).toHaveLength(2);
    expect(notes[1]).toMatchObject({ title: 'Hours need re-checking' });
    for (const leak of [REASON2, 'Carol']) expect(notes[1]!.message).not.toContain(leak);

    // (c) C's manager profile archived: no reason either.
    const i3 = await addStaff('payroll-rej-c3');
    const w3 = await workShift(i3);
    await ownedByC(w3);
    await reviewAndFinalise(w3, i3, tokenC);
    const id3 = (await recordFor(w3.attendanceId))!.id as string;
    // FIXTURE: archived_at and archived_by are set together (manager_profile_archived_pair_check); A archives C.
    await adminDataSource.query(`UPDATE core.manager_profile SET archived_at = now(), archived_by = $3 WHERE user_id = $1 AND organisation_id = $2`, [c.userId, orgId, a.userId]);
    const REASON3 = 'Third shift disputed by Dave';
    try {
      expect((await http().post(`/rest/v1/payroll/records/${id3}/reject`).set(auth(tokenA)).send({ reason: REASON3 })).status).toBe(200);
    } finally {
      await adminDataSource.query(`UPDATE core.manager_profile SET archived_at = NULL, archived_by = NULL WHERE user_id = $1 AND organisation_id = $2`, [c.userId, orgId]);
    }
    notes = await rejectedNotes();
    expect(notes).toHaveLength(3);
    expect(notes[2]).toMatchObject({ title: 'Hours need re-checking' });
    for (const leak of [REASON3, 'Dave']) expect(notes[2]!.message).not.toContain(leak);
  });

  it('(12c) §71 / owner 2026-12-12: a record goes back to draft ONLY from rejected; "finalised" (approved, processing, paid, corrected) refuses both the reject route (409, unchanged, no audit, no notice) and a raw move to rejected or draft (23514)', async () => {
    const extra = await factory.createStaff({ id: orgId }, { owner: a, label: 'payroll-no-redraft' });
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'staff_profile')} SET employment_status = 'active' WHERE id = $1`, [extra.profileId]);
    staff.push(extra);
    staffTokens.push(await factory.login(extra));
    const i = staff.length - 1;
    const w = await workShift(i);
    await reviewAndFinalise(w, i, tokenA);
    const id = (await recordFor(w.attendanceId))!.id as string;
    // C approves what A finalised (decision 5 maker-checker).
    expect((await http().post(`/rest/v1/payroll/records/${id}/approve`).set(auth(await stepped(tokenC, c)))).status).toBe(200);
    const refusedEverywhere = async (status: string) => {
      expect((await recordFor(w.attendanceId))!.status).toBe(status);
      const res = await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: `Try to re-draft a ${status} record` });
      expect(res.status).toBe(409);
      expect((await recordFor(w.attendanceId))!).toMatchObject({ status, rejected_at: null, rejection_reason: null });
      await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
        `UPDATE ${businessTables(m).payroll_record} SET status = 'draft' WHERE id = $1`, [id]))).rejects.toMatchObject({ code: '23514' });
      // The database backstop also refuses the first half of the service's path (-> rejected) from every finalised state.
      await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
        `UPDATE ${businessTables(m).payroll_record} SET status = 'rejected', rejected_at = now(), rejected_by = $2, rejection_reason = 'raw' WHERE id = $1`,
        [id, a.userId]))).rejects.toMatchObject({ code: '23514' });
      expect((await recordFor(w.attendanceId))!).toMatchObject({ status, rejected_at: null, rejected_by: null, rejection_reason: null });
    };
    await refusedEverywhere('approved');
    // FIXTURE: the run moves (approved -> processing -> paid, each an allowed transition of the database guard), as the owner.
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'payroll_record')} SET status = 'processing' WHERE id = $1`, [id]);
    await refusedEverywhere('processing');
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'payroll_record')} SET status = 'paid' WHERE id = $1`, [id]);
    await refusedEverywhere('paid');
    // A paid record changes only through a correction entry; once corrected it is still never re-drafted.
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'payroll_record')} SET status = 'corrected' WHERE id = $1`, [id]);
    await refusedEverywhere('corrected');
    expect(await adminDataSource.query(
      `SELECT action FROM core.audit_log WHERE organisation_id = $1 AND entity_id::text = $2 AND action IN ('payroll_record.rejected', 'payroll_record.returned_to_draft')`, [orgId, id])).toEqual([]);
    expect(await adminDataSource.query(`SELECT 1 FROM core.notification WHERE related_entity_id::text = $1 AND type IN ('payroll_record_rejected', 'payroll_hours_rechecked')`, [id])).toEqual([]);
  });

  it('(12d) §71: the rejection notices and their email carry no pay figures (amount, rate, pounds or pence), in-app and by email, for both recipients', async () => {
    const extra = await factory.createStaff({ id: orgId }, { owner: a, label: 'payroll-no-figures' });
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'staff_profile')} SET employment_status = 'active' WHERE id = $1`, [extra.profileId]);
    staff.push(extra);
    staffTokens.push(await factory.login(extra));
    const i = staff.length - 1;
    const w = await workShift(i);
    await reviewAndFinalise(w, i, tokenVm);
    const rec = (await recordFor(w.attendanceId))!;
    const id = rec.id as string;
    const amount = Number(rec.amount_pence);
    expect(amount).toBeGreaterThan(0);
    const vmMails = async () => (await adminDataSource.query(
      `SELECT rendered_subject || ' ' || rendered_text || ' ' || coalesce(rendered_html, '') AS body FROM core.email_outbox WHERE target_user_id = $1 AND rendered_subject = 'Hours need re-checking' ORDER BY created_at DESC, id`,
      [vm.userId])) as Array<{ body: string }>;
    const mailsBefore = (await vmMails()).length;
    expect((await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: 'Hours disputed by the venue' })).status).toBe(200);
    // Every content column of both notices (type, title, message, channel state; not the ids or timestamps) as one text, and the finaliser's email (text and HTML).
    const notices = (await adminDataSource.query(
      `SELECT (to_jsonb(n) - 'id' - 'organisation_id' - 'user_id' - 'related_entity_id' - 'read_at' - 'created_at')::text AS row FROM core.notification n WHERE n.related_entity_id::text = $1 AND n.type IN ('payroll_record_rejected', 'payroll_hours_rechecked')`, [id])) as Array<{ row: string }>;
    expect(notices).toHaveLength(2);
    const mails = await vmMails();
    expect(mails).toHaveLength(mailsBefore + 1);
    const pounds = (amount / 100).toFixed(2);
    const ratePounds = (RATE_PENCE / 100).toFixed(2);
    for (const text of [...notices.map((n) => n.row), mails[0]!.body]) {
      expect(text).not.toMatch(/£|\bGBP\b|\bpence\b|amount|pay_rate|net_pence/i);
      expect(text).not.toContain(pounds);
      expect(text).not.toContain(ratePounds);
      expect(text).not.toMatch(new RegExp(`(^|[^0-9a-f-])${amount}([^0-9a-f-]|$)`));
      expect(text).not.toMatch(new RegExp(`(^|[^0-9a-f-])${RATE_PENCE}([^0-9a-f-]|$)`));
    }
  });

  it('(12e) owner 2026-12-12: a rejection reason carrying a pay figure is refused (400) and nothing is written; dates, times and counts are fine', async () => {
    const extra = await factory.createStaff({ id: orgId }, { owner: a, label: 'payroll-reason-figures' });
    await adminDataSource.query(`UPDATE ${businessTable(a.workspaceId!, 'staff_profile')} SET employment_status = 'active' WHERE id = $1`, [extra.profileId]);
    staff.push(extra);
    staffTokens.push(await factory.login(extra));
    const i = staff.length - 1;
    const w = await workShift(i);
    await reviewAndFinalise(w, i, tokenVm);
    const id = (await recordFor(w.attendanceId))!.id as string;
    const untouched = async () => {
      expect((await recordFor(w.attendanceId))!).toMatchObject({ status: 'pending_approval', rejected_at: null, rejected_by: null, rejection_reason: null });
      expect(await adminDataSource.query(
        `SELECT action FROM core.audit_log WHERE organisation_id = $1 AND entity_id::text = $2 AND action IN ('payroll_record.rejected', 'payroll_record.returned_to_draft')`, [orgId, id])).toEqual([]);
      expect(await adminDataSource.query(`SELECT 1 FROM core.notification WHERE related_entity_id::text = $1 AND type IN ('payroll_record_rejected', 'payroll_hours_rechecked')`, [id])).toEqual([]);
    };
    for (const reason of ['Rate should be £12.50', 'Should have been 12.50', 'Over by 1,250', 'Paid 1250p instead', 'Over by GBP 40']) {
      const res = await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'REJECTION_REASON_HAS_MONEY_FIGURE' });
      await untouched();
    }
    // Layer 2: the service refuses it for a direct caller too (no controller, no DTO).
    await expect(payrollService.reject(managerCtx(a), id, 'Rate should be £12.50')).rejects.toBeInstanceOf(BadRequestException);
    await untouched();
    // Plain numbers that are not money are accepted.
    const REASON = 'Clocked out at 14:30 on 12/12/2026, not 16:00; worked 7.5 hours over 2 shifts';
    const res = await http().post(`/rest/v1/payroll/records/${id}/reject`).set(auth(tokenA)).send({ reason: REASON });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'draft', rejectionReason: REASON });
  });

  it('humans can never record a generated statement or a notification (RLS)', async () => {
    await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
      `UPDATE ${businessTables(m).payroll_record} SET statement_status = 'failed' WHERE attendance_id = $1`, [worked.s3!.attendanceId]))).rejects.toMatchObject({ code: '42501' });
    await expect(tenantContext.runInWorkspaceContext(managerCtx(a), (m) => m.query(
      `UPDATE ${businessTables(m).payroll_record} SET statement_notified_at = now() WHERE attendance_id = $1`, [worked.s3!.attendanceId]))).rejects.toMatchObject({ code: '42501' });
  });

  it('(10) a query with no tenant context bound returns zero rows', async () => {
    for (const table of await readyBusinessTables(adminDataSource, 'payroll_record')) {
      expect(await dataSource.manager.query(`SELECT * FROM ${table}`)).toEqual([]);
    }
  });

  it('database backstops: no invented rows, no money edits, no deletes, no own-hours approval', async () => {
    const ctxA = managerCtx(a);
    // INSERT with invented figures for a real approved attendance is refused by the RLS mirror check (before any unique check).
    await expect(tenantContext.runInWorkspaceContext(ctxA, (m) => m.query(
      `INSERT INTO ${businessTables(m).payroll_record} (organisation_id, workspace_id, attendance_id, shift_id, staff_profile_id, worked_minutes, pay_rate_pence, amount_pence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [orgId, a.workspaceId, worked.s4!.attendanceId, worked.s4!.shiftId, staff[4]!.profileId, 600, 999999, 999999]))).rejects.toMatchObject({ code: '42501' });
    // The money snapshot is immutable for the runtime role (column-level UPDATE grant).
    await expect(tenantContext.runInWorkspaceContext(ctxA, (m) => m.query(
      `UPDATE ${businessTables(m).payroll_record} SET amount_pence = 1 WHERE attendance_id = $1`, [worked.s4!.attendanceId]))).rejects.toMatchObject({ code: '42501' });
    await expect(tenantContext.runInWorkspaceContext(ctxA, (m) => m.query(
      `DELETE FROM ${businessTables(m).payroll_record} WHERE attendance_id = $1`, [worked.s4!.attendanceId]))).rejects.toMatchObject({ code: '42501' });
    // Recording the staff member themselves as approver violates the UPDATE WITH CHECK (segregation of duties).
    await expect(tenantContext.runInWorkspaceContext(ctxA, (m) => m.query(
      `UPDATE ${businessTables(m).payroll_record} SET approved_by = $2 WHERE attendance_id = $1`, [worked.s4!.attendanceId, staff[4]!.userId]))).rejects.toMatchObject({ code: '42501' });
    // Staff cannot write their own record either.
    await expect(tenantContext.runInWorkspaceContext(
      { organisationId: orgId, workspaceId: staff[1]!.workspaceId, userId: staff[1]!.userId, role: '' } as AuthContext,
      (m) => m.query(`UPDATE ${businessTables(m).payroll_record} SET status = 'approved', approved_at = now(), approved_by = $2 WHERE attendance_id = $1 RETURNING id`, [worked.s1!.attendanceId, a.userId]),
    )).resolves.toEqual([[], 0]);
    expect((await recordFor(worked.s1!.attendanceId))!.status).toBe('draft');
  });

  it('a correction after finalisation is refused (409) and leaves the payroll record untouched', async () => {
    const before = (await recordFor(worked.s4!.attendanceId))!;
    const res = await http().post(`/rest/v1/attendance/${worked.s4!.attendanceId}/correct`).set(auth(tokenA))
      .send({ field: 'breakMinutes', newValue: '30', reason: 'Late correction attempt after payroll' });
    expect(res.status).toBe(409);
    const after = (await recordFor(worked.s4!.attendanceId))!;
    expect(after).toEqual(before);
  });

  it('finalise stays idempotent: a repeated finalise creates no second record', async () => {
    const fin = await http().patch(`/rest/v1/attendance/report/shift/${worked.s2!.shiftId}/finalise`).set(auth(tokenA));
    expect(fin.status).toBe(200);
    const rows = await adminDataSource.query(`SELECT count(*)::int AS n FROM ${businessTable(a.workspaceId!, 'payroll_record')} WHERE shift_id = $1`, [worked.s2!.shiftId]);
    expect(rows[0].n).toBe(1);
  });
});
