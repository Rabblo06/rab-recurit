import 'reflect-metadata';
import { randomUUID } from 'node:crypto';

import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { STAFF_TIME_OFF_CONFLICT_CODE } from '@rab/shared';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { AuditAction } from '../../../engine/core-modules/audit/audit.service';
import { bindBusinessSchema, unbindBusinessSchema } from '../../../engine/core-modules/tenant/business-tables';
import { applyOfferConfirmation, SEAT_RATE_DAY_AMBIGUOUS, trimmedStartFrom } from '../../offer/services/apply-offer-confirmation';
import { StaffProfile } from '../../staff/entities/staff-profile.entity';
import { STAFF_TIME_OFF_BLOCK_SQL } from '../../staff/services/staff-time-off-check';
import { CreateShiftAndSendDto } from '../../offer/dto/create-shift-and-send.dto';
import { SendBulkOfferDto } from '../../offer/dto/send-bulk-offer.dto';
import { OfferService } from '../../offer/services/offer.service';
import { CreateRequestRoleDto, REQUEST_ROLE_UNPRICED_CAP } from '../dto/create-request-role.dto';
import { SubmitShiftRequestDto } from '../dto/submit-shift-request.dto';
import { JobRole } from '../entities/job-role.entity';
import { Shift } from '../entities/shift.entity';
import { ShiftAssignment } from '../entities/shift-assignment.entity';
import { ShiftParty } from '../entities/shift-party.entity';
import { ShiftStaffRole } from '../entities/shift-staff-role.entity';
import { PayRateRequiredException } from '../utils/pay-rate-rules';
import { REQUEST_ROLE_UNPRICED } from '../utils/staff-role';
import { ROLE_CAP_LOCK_SQL, ROLE_NAME_LOCK_SQL, SchedulingService } from './scheduling.service';

jest.mock('../utils/shift-action-window', () => ({ assertShiftActionWindowOpen: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../staff/services/venue-team-scope', () => ({ assertVenueTeamSelection: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../staff/services/staff-availability', () => ({ assertStaffAvailabilityAcknowledged: jest.fn().mockResolvedValue([]) }));

/**
 * Venue Manager staffing requests (owner handoff 2026-12-03): POST /shifts/request/roles (layer 2: the service re-checks
 * the guard's permission, the venue scope and the workspace), the request's party name and per-person roles, and the
 * per-person rate snapshotted at confirmation. The database layers (RLS, tenant WITH CHECK, guard triggers, zero rows with
 * no tenant bound) are in __tests__/integration/request-party-roles.integration.spec.ts.
 */
const ctx = { userId: randomUUID(), organisationId: randomUUID(), workspaceId: randomUUID() } as any;
const ownerUserId = randomUUID();
const venueId = randomUUID();
const roleId = randomUUID();
const otherRole = randomUUID();
const staffId = randomUUID();
const staffUserId = randomUUID();

function fixture() {
  const duplicate = jest.fn().mockResolvedValue(null);
  const unpricedCount = jest.fn().mockResolvedValue(0);
  const qb: any = { where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(), getOne: duplicate, getCount: unpricedCount };
  const roles = new Map<string, Partial<JobRole>>([
    [roleId, { id: roleId, organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, name: 'Waiter', archivedAt: null }],
    [otherRole, { id: otherRole, organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, name: 'Bartender', archivedAt: null, defaultRatePence: 1700 }],
  ]);
  const manager: any = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('owner_user_id')) return [{ owner_user_id: ownerUserId }];
      // Decision 40: the organisation-local day of a per-person role's start (decision 102.1 prices it at submission).
      if (sql.includes('AT TIME ZONE')) return [{ day: '2027-01-04' }];
      return [];
    }),
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    create: jest.fn((_type: unknown, row: object) => row),
    save: jest.fn(async (row: object) => ({ id: randomUUID(), ...row })),
    insert: jest.fn().mockResolvedValue({}),
    findOne: jest.fn(async (type: unknown, options: { where: { id: string } }) => (type === JobRole ? (roles.get(options.where.id) ?? null) : null)),
  };
  const service: any = Object.create(SchedulingService.prototype);
  service.permissions = { userHasPermission: jest.fn().mockResolvedValue(true), userHasPermissionTx: jest.fn().mockResolvedValue(true) };
  service.resourceScope = { assertHasWorkspace: jest.fn(), resolveTx: jest.fn().mockResolvedValue({ kind: 'venue', venueIds: [venueId] }) };
  service.tenantContext = { runInWorkspaceContext: jest.fn((_ctx: unknown, fn: (m: unknown) => unknown) => fn(manager)) };
  service.venueService = {
    assertVenueAccessibleTx: jest.fn().mockResolvedValue({ id: venueId, name: 'Hall', organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, defaultBreakMinutes: 30 }),
    assertVenueNotArchived: jest.fn(),
  };
  service.assertJobRoleOwned = jest.fn().mockResolvedValue(undefined);
  service.assertStaffSelectable = jest.fn().mockResolvedValue(undefined);
  service.assertStaffAvailable = jest.fn().mockResolvedValue(undefined);
  service.resolvePayRate = jest.fn().mockResolvedValue(1500);
  service.listApprovers = jest.fn().mockResolvedValue([]);
  service.notificationService = { notify: jest.fn() };
  service.realtimeEvents = { recordForRecipients: jest.fn() };
  service.auditService = { record: jest.fn().mockResolvedValue(undefined) };
  return { service, manager, duplicate, unpricedCount, roles, qb };
}

const strict = { whitelist: true, forbidNonWhitelisted: true };

describe('POST /shifts/request/roles: CreateRequestRoleDto', () => {
  it('trims the name and accepts a name of 1..255 characters', async () => {
    const dto = plainToInstance(CreateRequestRoleDto, { venueId, name: '  Host  ' });
    expect(dto.name).toBe('Host');
    expect(await validate(dto, strict)).toHaveLength(0);
    expect(await validate(plainToInstance(CreateRequestRoleDto, { venueId, name: 'a'.repeat(255) }), strict)).toHaveLength(0);
  });

  it.each([
    ['blank name', { venueId, name: '   ' }],
    ['overlong name', { venueId, name: 'a'.repeat(256) }],
    ['forged rate', { venueId, name: 'Host', defaultRatePence: 1 }],
    ['forged organisationId', { venueId, name: 'Host', organisationId: randomUUID() }],
    ['forged workspaceId', { venueId, name: 'Host', workspaceId: randomUUID() }],
    ['forged createdBy', { venueId, name: 'Host', createdBy: randomUUID() }],
    ['missing venue', { name: 'Host' }],
  ])('rejects a %s (400 at the ValidationPipe)', async (_label, body) => {
    expect((await validate(plainToInstance(CreateRequestRoleDto, body), strict)).length).toBeGreaterThan(0);
  });
});

describe('SchedulingService.createRequestRole (layer 2)', () => {
  it('creates a name-only role in the session workspace, owned by the workspace owner, serialised and audited', async () => {
    const { service, manager } = fixture();
    const role = await service.createRequestRole(ctx, { venueId, name: '  Host  ' });
    expect(role).toMatchObject({ name: 'Host', workspaceId: ctx.workspaceId, archivedAt: null });
    // Saved as the workspace owner's role at a 0 default, but the Venue Manager gets the pay-free projection (review I1, F2):
    // no created_by, no default rate, no organisation id.
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({ createdBy: ownerUserId, defaultRatePence: 0, organisationId: ctx.organisationId }));
    expect(Object.keys(role).sort()).toEqual(['archivedAt', 'id', 'name', 'workspaceId']);
    expect(role).not.toHaveProperty('createdBy');
    expect(role).not.toHaveProperty('defaultRatePence');
    expect(role).not.toHaveProperty('organisationId');
    expect(service.permissions.userHasPermissionTx).toHaveBeenCalledWith(manager, ctx, 'staffing_request.create');
    // F5: the lock key is derived IN SQL from bound parameters (workspace, raw name), never concatenated in TypeScript.
    expect(manager.query).toHaveBeenCalledWith(ROLE_NAME_LOCK_SQL, [ctx.workspaceId, 'Host']);
    expect(ROLE_NAME_LOCK_SQL).toBe("SELECT pg_advisory_xact_lock(hashtextextended('request-role:' || $1 || ':' || lower(btrim($2)), 0))");
    // The per-workspace cap lock comes first: before the name lock and before the cap count.
    expect(ROLE_CAP_LOCK_SQL).toBe("SELECT pg_advisory_xact_lock(hashtextextended('request-role-cap:' || $1, 0))");
    const capLock = manager.query.mock.calls.findIndex(([sql]: [string]) => sql === ROLE_CAP_LOCK_SQL);
    const nameLock = manager.query.mock.calls.findIndex(([sql]: [string]) => sql === ROLE_NAME_LOCK_SQL);
    expect(manager.query.mock.calls[capLock][1]).toEqual([ctx.workspaceId]);
    expect(manager.query.mock.invocationCallOrder[capLock]).toBeLessThan(manager.query.mock.invocationCallOrder[nameLock]);
    // The advisory lock is taken BEFORE the duplicate read.
    const lockOrder = manager.query.mock.calls.findIndex(([sql]: [string]) => sql.includes('pg_advisory_xact_lock'));
    expect(lockOrder).toBeGreaterThanOrEqual(0);
    expect(manager.query.mock.invocationCallOrder[lockOrder]).toBeLessThan(manager.createQueryBuilder.mock.invocationCallOrder[0]);
    expect(service.auditService.record).toHaveBeenCalledWith(manager, ctx, AuditAction.JOB_ROLE_CREATED, expect.objectContaining({
      entityType: 'job_role', metadata: { name: 'Host', source: 'venue_manager_request', venueId },
    }));
  });

  it('403 without staffing_request:create, before any read or write', async () => {
    const { service, manager } = fixture();
    service.permissions.userHasPermissionTx.mockResolvedValue(false);
    await expect(service.createRequestRole(ctx, { venueId, name: 'Host' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.resourceScope.resolveTx).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it.each([
    ['an Internal Manager (owner scope)', { kind: 'owner', ownerUserId: 'x', delegated: false }],
    ['a delegated workspace member', { kind: 'owner', ownerUserId: 'x', delegated: true }],
    ['a staff session that somehow holds the flag', { kind: 'owner', ownerUserId: 'self', delegated: false }],
  ])('403 for %s even with the permission (Venue Managers only)', async (_label, scope) => {
    const { service, manager } = fixture();
    service.resourceScope.resolveTx.mockResolvedValue(scope);
    await expect(service.createRequestRole(ctx, { venueId, name: 'Host' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('404 for a venue outside the caller\'s assigned venues, without reading it', async () => {
    const { service, manager } = fixture();
    await expect(service.createRequestRole(ctx, { venueId: randomUUID(), name: 'Host' })).rejects.toBeInstanceOf(NotFoundException);
    expect(service.venueService.assertVenueAccessibleTx).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('404 for an assigned venue of another workspace or organisation (session wins)', async () => {
    for (const venue of [
      { id: venueId, organisationId: ctx.organisationId, workspaceId: randomUUID() },
      { id: venueId, organisationId: randomUUID(), workspaceId: ctx.workspaceId },
      { id: venueId, organisationId: ctx.organisationId, workspaceId: null },
    ]) {
      const { service, manager } = fixture();
      service.venueService.assertVenueAccessibleTx.mockResolvedValue(venue);
      await expect(service.createRequestRole(ctx, { venueId, name: 'Host' })).rejects.toBeInstanceOf(NotFoundException);
      expect(manager.save).not.toHaveBeenCalled();
    }
  });

  it('409 for an archived venue', async () => {
    const { service, manager } = fixture();
    service.venueService.assertVenueNotArchived.mockImplementation(() => { throw new ConflictException('archived'); });
    await expect(service.createRequestRole(ctx, { venueId, name: 'Host' })).rejects.toBeInstanceOf(ConflictException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('404 when the session workspace is not an active workspace with an owner', async () => {
    const { service, manager } = fixture();
    manager.query.mockImplementation(async () => []);
    await expect(service.createRequestRole(ctx, { venueId, name: 'Host' })).rejects.toBeInstanceOf(NotFoundException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('409 for a case-insensitive duplicate in the workspace', async () => {
    const { service, manager, duplicate } = fixture();
    duplicate.mockResolvedValue({ id: roleId, name: 'host' });
    await expect(service.createRequestRole(ctx, { venueId, name: ' HOST ' })).rejects.toBeInstanceOf(ConflictException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('409 REQUEST_ROLE_LIMIT at 50 outstanding unpriced Venue-Manager roles (the 51st); 49 still creates (F6)', async () => {
    const atCap = fixture();
    atCap.unpricedCount.mockResolvedValue(REQUEST_ROLE_UNPRICED_CAP);
    await expect(atCap.service.createRequestRole(ctx, { venueId, name: 'Runner' })).rejects.toMatchObject({
      status: 409, response: expect.objectContaining({ code: 'REQUEST_ROLE_LIMIT' }),
    });
    expect(atCap.manager.save).not.toHaveBeenCalled();
    expect(atCap.service.auditService.record).not.toHaveBeenCalled();
    // The count is scoped to the session tenant and to roles this path created (their job_role.created audit row).
    const clauses = atCap.qb.andWhere.mock.calls.map(([sql]: [unknown]) => (typeof sql === 'string' ? sql : '')).join(' ');
    expect(clauses).toContain('role.archivedAt IS NULL');
    expect(clauses).toContain('role.defaultRatePence = 0');
    expect(clauses).toContain("a.metadata->>'source' = 'venue_manager_request'");
    expect(atCap.qb.where).toHaveBeenCalledWith(expect.stringContaining('role.workspaceId = :workspace'), { org: ctx.organisationId, workspace: ctx.workspaceId });

    const below = fixture();
    below.unpricedCount.mockResolvedValue(REQUEST_ROLE_UNPRICED_CAP - 1);
    await expect(below.service.createRequestRole(ctx, { venueId, name: 'Runner' })).resolves.toMatchObject({ name: 'Runner' });
  });

  it('409 when the unique key catches a concurrent create (23505)', async () => {
    const { service, manager } = fixture();
    const { QueryFailedError } = jest.requireActual('typeorm');
    manager.save.mockRejectedValue(Object.assign(new QueryFailedError('INSERT', [], new Error('dup')), { code: '23505' }));
    await expect(service.createRequestRole(ctx, { venueId, name: 'Host' })).rejects.toBeInstanceOf(ConflictException);
  });

  it.each([
    ['a rate', { venueId, name: 'Host', defaultRatePence: 100 }],
    ['an organisationId', { venueId, name: 'Host', organisationId: randomUUID() }],
    ['a workspaceId', { venueId, name: 'Host', workspaceId: randomUUID() }],
    ['a blank name', { venueId, name: '  ' }],
    ['an overlong name', { venueId, name: 'x'.repeat(256) }],
  ])('400 for %s from an internal caller (no DTO pipe)', async (_label, body) => {
    const { service, manager } = fixture();
    await expect(service.createRequestRole(ctx, body)).rejects.toBeInstanceOf(BadRequestException);
    expect(manager.save).not.toHaveBeenCalled();
  });
});

describe('SchedulingService.submitRequest: party name and per-person roles', () => {
  const base = {
    venueId, jobRoleId: roleId, startsAt: '2027-01-04T20:00:00Z', endsAt: '2027-01-05T03:00:00Z', staffRequired: 2,
  };

  it('validates the DTO with a party name and a per-person role; a forged organisationId or rate is a 400', async () => {
    const otherStaff = randomUUID();
    const dto = plainToInstance(SubmitShiftRequestDto, {
      ...base, partyName: '  Winter reception  ', staffProfileIds: [staffId, otherStaff],
      staffAssignments: [{ staffProfileId: staffId, jobRoleId: otherRole, startsAt: '2027-01-04T21:00:00Z', endsAt: '2027-01-05T02:00:00Z' }],
    });
    expect(dto.partyName).toBe('Winter reception');
    expect(await validate(dto, strict)).toHaveLength(0);
    for (const forged of [{ organisationId: randomUUID() }, { payRatePence: 9999 }, { partyName: 'x'.repeat(201) }]) {
      expect((await validate(plainToInstance(SubmitShiftRequestDto, { ...base, staffProfileIds: [staffId], ...forged }), strict)).length).toBeGreaterThan(0);
    }
    const forgedRow = plainToInstance(SubmitShiftRequestDto, {
      ...base, staffProfileIds: [staffId],
      staffAssignments: [{ staffProfileId: staffId, jobRoleId: otherRole, payRatePence: 1, startsAt: base.startsAt, endsAt: base.endsAt }],
    });
    expect((await validate(forgedRow, strict)).length).toBeGreaterThan(0);
  });

  it('records the party name and ONLY the roles that differ from the request role, with the session tenant', async () => {
    const { service, manager } = fixture();
    const sameRoleStaff = randomUUID();
    await service.submitRequest(ctx, {
      ...base, partyName: '  Winter reception  ', staffProfileIds: [staffId, sameRoleStaff],
      staffAssignments: [
        { staffProfileId: staffId, jobRoleId: otherRole, startsAt: '2027-01-04T21:00:00Z', endsAt: '2027-01-05T02:00:00Z' },
        { staffProfileId: sameRoleStaff, jobRoleId: roleId, startsAt: base.startsAt, endsAt: base.endsAt },
      ],
    });
    const shift = manager.save.mock.results[0];
    const saved = await shift.value;
    expect(manager.insert).toHaveBeenCalledWith(ShiftParty, {
      shiftId: saved.id, organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, partyName: 'Winter reception', createdBy: ctx.userId,
    });
    expect(manager.insert).toHaveBeenCalledWith(ShiftStaffRole, [{
      shiftId: saved.id, staffProfileId: staffId, organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, jobRoleId: otherRole, createdBy: ctx.userId,
    }]);
    // The shift keeps the request's own role and its resolved rate; the per-person role never prices the shift.
    expect(manager.create).toHaveBeenCalledWith(Shift, expect.objectContaining({ jobRoleId: roleId, payRatePence: 1500 }));
    expect(service.resolvePayRate).toHaveBeenCalledTimes(1);
    expect(service.auditService.record).toHaveBeenCalledWith(manager, ctx, AuditAction.SHIFT_REQUEST_SUBMITTED, expect.objectContaining({
      metadata: expect.objectContaining({ staffJobRoles: { [staffId]: otherRole }, partyName: 'Winter reception' }),
    }));
  });

  it('writes no party row for a blank party name and no role rows without overrides', async () => {
    const { service, manager } = fixture();
    await service.submitRequest(ctx, { ...base, partyName: '   ', staffProfileIds: [staffId] });
    expect(manager.insert).not.toHaveBeenCalledWith(ShiftParty, expect.anything());
    expect(manager.insert).not.toHaveBeenCalledWith(ShiftStaffRole, expect.anything());
  });

  it.each([
    ['an unknown (or RLS-hidden) role', () => randomUUID(), undefined],
    ['a role of another workspace', () => otherRole, { workspaceId: randomUUID() }],
    ['a role of another organisation', () => otherRole, { organisationId: randomUUID() }],
  ])('404 for %s as a per-person role, before anything is written', async (_label, pick, patch) => {
    const { service, manager, roles } = fixture();
    if (patch) roles.set(otherRole, { ...roles.get(otherRole), ...patch });
    await expect(service.submitRequest(ctx, {
      ...base, staffProfileIds: [staffId], staffAssignments: [{ staffProfileId: staffId, jobRoleId: pick(), startsAt: base.startsAt, endsAt: base.endsAt }],
    })).rejects.toBeInstanceOf(NotFoundException);
    expect(manager.save).not.toHaveBeenCalled();
    expect(manager.insert).not.toHaveBeenCalled();
  });

  it('409 for an archived per-person role', async () => {
    const { service, manager, roles } = fixture();
    roles.set(otherRole, { ...roles.get(otherRole), archivedAt: new Date() });
    await expect(service.submitRequest(ctx, {
      ...base, staffProfileIds: [staffId], staffAssignments: [{ staffProfileId: staffId, jobRoleId: otherRole, startsAt: base.startsAt, endsAt: base.endsAt }],
    })).rejects.toBeInstanceOf(ConflictException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('400 for an overlong party name from an internal caller', async () => {
    const { service, manager } = fixture();
    await expect(service.submitRequest(ctx, { ...base, partyName: 'p'.repeat(201), staffProfileIds: [staffId] })).rejects.toBeInstanceOf(BadRequestException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it.each([
    ['no venue rate and a £0 default', { defaultRatePence: 0 }],
    ['no venue rate and no default at all', { defaultRatePence: undefined }],
  ])('decision 102.1 (b): 409 REQUEST_ROLE_UNPRICED at submission for a per-person role with %s; nothing is written', async (_label, patch) => {
    const { service, manager, roles } = fixture();
    roles.set(otherRole, { ...roles.get(otherRole), ...patch });
    await expect(service.submitRequest(ctx, {
      ...base, staffProfileIds: [staffId], staffAssignments: [{ staffProfileId: staffId, jobRoleId: otherRole, startsAt: base.startsAt, endsAt: base.endsAt }],
    })).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: REQUEST_ROLE_UNPRICED }) });
    expect(manager.save).not.toHaveBeenCalled();
    expect(manager.insert).not.toHaveBeenCalled();
    expect(service.auditService.record).not.toHaveBeenCalled();
  });

  it('decision 102.1 (b): a per-person venue rate of £0 in force on that person\'s start is refused at submission', async () => {
    const { service, manager, qb } = fixture();
    qb.getOne.mockResolvedValueOnce({ payRatePence: 0 });
    await expect(service.submitRequest(ctx, {
      ...base, staffProfileIds: [staffId], staffAssignments: [{ staffProfileId: staffId, jobRoleId: otherRole, startsAt: base.startsAt, endsAt: base.endsAt }],
    })).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: REQUEST_ROLE_UNPRICED }) });
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('decision 102.1 (b): the per-person role is priced on THAT person\'s own start (organisation-local day), not the request start', async () => {
    const { service, manager } = fixture();
    await service.submitRequest(ctx, {
      ...base, staffProfileIds: [staffId], staffAssignments: [{ staffProfileId: staffId, jobRoleId: otherRole, startsAt: '2027-01-04T22:00:00Z', endsAt: '2027-01-05T02:00:00Z' }],
    });
    const dayCalls = manager.query.mock.calls.filter(([sql]: [string]) => sql.includes('AT TIME ZONE'));
    expect(dayCalls.map(([, params]: [string, unknown[]]) => params)).toEqual([['2027-01-04T22:00:00.000Z']]);
    expect(manager.save).toHaveBeenCalledTimes(1);
  });

  it('403 without staffing_request:create', async () => {
    const { service, manager } = fixture();
    service.permissions.userHasPermission.mockResolvedValue(false);
    await expect(service.submitRequest(ctx, { ...base, staffProfileIds: [staffId] })).rejects.toBeInstanceOf(ForbiddenException);
    expect(manager.save).not.toHaveBeenCalled();
  });
});

describe('SchedulingService.createJobRole: same name lock as the Venue Manager path (F5)', () => {
  it('takes the role-name advisory lock in the transaction before the insert', async () => {
    const { service, manager } = fixture();
    service.resourceScope.resolveTx.mockResolvedValue({ kind: 'owner', ownerUserId: ctx.userId, delegated: false });
    await service.createJobRole(ctx, { name: 'Host', defaultRatePence: 1500 });
    expect(manager.query).toHaveBeenCalledWith(ROLE_NAME_LOCK_SQL, [ctx.workspaceId, 'Host']);
    const lock = manager.query.mock.calls.findIndex(([sql]: [string]) => sql === ROLE_NAME_LOCK_SQL);
    expect(manager.query.mock.invocationCallOrder[lock]).toBeLessThan(manager.save.mock.invocationCallOrder[0]);
    // The console never takes the Venue Manager cap lock (one lock order only: cap → name, never name → cap).
    expect(manager.query).not.toHaveBeenCalledWith(ROLE_CAP_LOCK_SQL, expect.anything());
  });
});

describe('Offer routes refuse a per-person role (F1)', () => {
  const row = { staffProfileId: staffId, startsAt: '2027-01-04T18:00:00.000Z', endsAt: '2027-01-04T23:00:00.000Z', jobRoleId: otherRole };

  it('the bulk-send and create-and-send DTOs reject staffAssignments[].jobRoleId (forbidNonWhitelisted)', async () => {
    const bulk = plainToInstance(SendBulkOfferDto, { staffProfileIds: [staffId], staffAssignments: [row] });
    expect((await validate(bulk, strict)).length).toBeGreaterThan(0);
    const withOffers = plainToInstance(CreateShiftAndSendDto, { staffAssignments: [row] });
    const errors = await validate(withOffers, strict);
    expect(JSON.stringify(errors)).toContain('jobRoleId');
  });

  it('OfferService.sendBulk / createShiftAndSend: 400 for an internal caller, before any transaction', async () => {
    const offers: any = Object.create(OfferService.prototype);
    offers.tenantContext = { runInWorkspaceContext: jest.fn() };
    await expect(offers.sendBulk(ctx, randomUUID(), { staffProfileIds: [staffId], staffAssignments: [row] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(offers.createShiftAndSend(ctx, { staffAssignments: [row] })).rejects.toBeInstanceOf(BadRequestException);
    expect(offers.tenantContext.runInWorkspaceContext).not.toHaveBeenCalled();
  });
});

describe('SchedulingService.getRequestedStaff: the approver sees each person\'s role and rate (F2)', () => {
  const shift = { id: randomUUID(), venueId, jobRoleId: roleId, payRatePence: 1500, startsAt: new Date('2027-01-04T18:00:00Z'), endsAt: new Date('2027-01-04T23:00:00Z') };
  const sameRole = randomUUID();
  const differentRole = randomUUID();
  function readFixture(scope: object, payRateVisible: boolean) {
    const rows = [
      { staffProfileId: sameRole, firstName: 'A', lastName: 'A', email: 'a@example.test', stillActive: true, startsAt: shift.startsAt, endsAt: shift.endsAt, jobRoleId: roleId, roleName: 'Waiter' },
      { staffProfileId: differentRole, firstName: 'B', lastName: 'B', email: 'b@example.test', stillActive: true, startsAt: shift.startsAt, endsAt: shift.endsAt, jobRoleId: otherRole, roleName: 'Bartender' },
    ];
    const qb: any = new Proxy({}, { get: (_t, key) => (key === 'getRawMany' ? async () => rows : key === 'then' ? undefined : () => qb) });
    const manager: any = { findOne: jest.fn().mockResolvedValue(shift), createQueryBuilder: jest.fn().mockReturnValue(qb) };
    const service: any = Object.create(SchedulingService.prototype);
    service.permissions = { userHasPermissionTx: jest.fn().mockResolvedValue(true) };
    service.tenantContext = { runInWorkspaceContext: jest.fn((_c: unknown, fn: (m: unknown) => unknown) => fn(manager)) };
    service.assertShiftViewable = jest.fn().mockResolvedValue(undefined);
    service.resourceScope = { resolveTx: jest.fn().mockResolvedValue(scope) };
    service.memberAccess = {
      resolveTx: jest.fn().mockResolvedValue({ canRead: true }),
      qbWhere: jest.fn().mockReturnValue({ sql: '1=1', named: {} }),
      isFieldVisible: jest.fn((_p: unknown, field: string) => (field === 'payRate' ? payRateVisible : true)),
    };
    service.availabilityService = { findBusyStaffIds: jest.fn().mockResolvedValue(new Set()) };
    service.resolvePayRate = jest.fn().mockResolvedValue(2400);
    return service;
  }

  it('an owner-scope manager gets roleDiffersFromShift and the rate resolved for the person\'s own role', async () => {
    const service = readFixture({ kind: 'owner', ownerUserId: ctx.userId, delegated: false }, true);
    const result = await service.getRequestedStaff(ctx, shift.id);
    expect(result.find((r: any) => r.staffProfileId === differentRole)).toMatchObject({ jobRoleId: otherRole, roleName: 'Bartender', roleDiffersFromShift: true, payRatePence: 2400 });
    expect(result.find((r: any) => r.staffProfileId === sameRole)).toMatchObject({ jobRoleId: roleId, roleDiffersFromShift: false, payRatePence: 1500 });
    expect(service.resolvePayRate).toHaveBeenCalledWith(expect.anything(), { venueId, jobRoleId: otherRole, startsAt: shift.startsAt.toISOString() });
  });

  it('an unpriced per-person role shows payRatePence null (decision 39 refuses it at send), the list still loads', async () => {
    const service = readFixture({ kind: 'owner', ownerUserId: ctx.userId, delegated: false }, true);
    service.resolvePayRate = jest.fn().mockRejectedValue(new PayRateRequiredException());
    const result = await service.getRequestedStaff(ctx, shift.id);
    expect(result.find((r: any) => r.staffProfileId === differentRole)).toMatchObject({ roleDiffersFromShift: true, payRatePence: null });
    expect(result.find((r: any) => r.staffProfileId === sameRole)).toMatchObject({ payRatePence: 1500 });
  });

  it('any other preview error still fails closed (no silent null)', async () => {
    const service = readFixture({ kind: 'owner', ownerUserId: ctx.userId, delegated: false }, true);
    service.resolvePayRate = jest.fn().mockRejectedValue(new Error('organisationLocalDate: no organisation time zone is visible'));
    await expect(service.getRequestedStaff(ctx, shift.id)).rejects.toThrow('no organisation time zone');
  });

  it.each([
    ['a delegated member whose Shift field policy hides pay rates', { kind: 'owner', ownerUserId: 'x', delegated: true }, false],
    ['a Venue Manager (venue scope), even if the field were visible', { kind: 'venue', venueIds: [venueId] }, true],
  ])('no rate for %s', async (_label, scope, visible) => {
    const service = readFixture(scope, visible);
    const result = await service.getRequestedStaff(ctx, shift.id);
    expect(result.find((r: any) => r.staffProfileId === differentRole)).toMatchObject({ roleDiffersFromShift: true });
    for (const r of result) expect(r).not.toHaveProperty('payRatePence');
    expect(service.resolvePayRate).not.toHaveBeenCalled();
  });
});

describe('applyOfferConfirmation: per-person role rate snapshot', () => {
  const bound: unknown[] = [];
  afterEach(() => {
    for (const m of bound.splice(0)) unbindBusinessSchema(m as never);
  });

  function confirmFixture(personRole: string | null, opts: { venueRate?: number | null; defaultRate?: number; localDay?: string; timeOffOn?: string; resolvedMarker?: boolean; staffRateOn?: (day: string) => number } = {}) {
    const shift = { id: randomUUID(), venueId, jobRoleId: roleId, status: 'offered', startsAt: new Date('2027-01-04T18:00:00Z'), endsAt: new Date('2027-01-05T02:00:00Z') };
    // The seat's booked window (21:00Z -> 03:00Z) differs from the shift's: the rate window is judged on THIS start.
    const assignment = { id: randomUUID(), shiftId: shift.id, staffProfileId: staffId, workspaceId: ctx.workspaceId, status: 'staff_accepted', period: '["2027-01-04 21:00:00+00","2027-01-05 03:00:00+00")' } as any;
    const offer = { id: randomUUID(), status: 'staff_accepted', staffProfileId: staffId, offerKind: 'standard' } as any;
    const venueRate = opts.venueRate === undefined ? 1800 : opts.venueRate;
    const qb: any = {
      where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), orderBy: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(venueRate == null ? null : { payRatePence: venueRate }),
    };
    const dayQueries: unknown[][] = [];
    const manager: any = {
      // A live (fake) transaction, bound as a binder would bind it (businessTables(manager)).
      queryRunner: { isReleased: false, isTransactionActive: true },
      findOne: jest.fn(async (type: unknown) => {
        if (type === Shift) return shift;
        if (type === ShiftStaffRole) return personRole ? { shiftId: shift.id, staffProfileId: staffId, jobRoleId: personRole } : null;
        if (type === JobRole) return { id: personRole, defaultRatePence: opts.defaultRate ?? 1700 };
        // The seat's staff member, read for the decision-42 time-off re-check at confirmation.
        if (type === StaffProfile) return { id: staffId, userId: staffUserId };
        return null;
      }),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      update: jest.fn(),
      findOneByOrFail: jest.fn().mockResolvedValue(offer),
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        // Decision 42 at confirmation: the per-staff time-off lock (answered by the default [] below), then the block query,
        // seen by a manager of the bound workspace. No approved time off unless the case sets `timeOffOn`. Matched before
        // the AT TIME ZONE day query below, which this statement also contains.
        if (sql === STAFF_TIME_OFF_BLOCK_SQL) return [{ first_day: '2027-01-04', last_day: '2027-01-05', reader: true, blocked_on: opts.timeOffOn ?? null }];
        if (sql.includes("SET status = 'manager_confirmed'")) return [[{ id: offer.id }], 1];
        if (sql.includes('SET filled_count')) return [[{ filled_count: 1, required_count: 2, pay_rate_pence: '1500', status: 'offered' }], 1];
        // The replacement/standby trim: nothing trimmed unless a case says otherwise (TypeORM's UPDATE shape, [rows, count]).
        if (sql.includes('SET period = tstzrange(now()')) return [[], 0];
        // Decision 41 path (a shift with the resolved-rate marker): the staff member's own rate in force on the day.
        if (sql.includes('core.staff_role_rate')) return opts.staffRateOn ? [{ pay_rate_pence: String(opts.staffRateOn(String(params![2]))) }] : [];
        // Owner decision 40: the organisation-local calendar date of the seat's start (PostgreSQL computes it).
        if (sql.includes('AT TIME ZONE')) return dayQueries.push(params ?? []), [{ day: opts.localDay ?? '2027-01-04' }];
        // A request shift never carries the resolved-rate marker (decision 97); a case may model a console shift that does.
        if (sql.includes('core.shift_resolved_rate')) return [{ resolved: opts.resolvedMarker === true }];
        return [];
      }),
    };
    bindBusinessSchema(manager, 'core', null);
    bound.push(manager);
    return { manager, offer, assignment, qb, dayQueries };
  }
  const confirm = (f: ReturnType<typeof confirmFixture>) =>
    applyOfferConfirmation(f.manager, { record: jest.fn() } as any, { notify: jest.fn() } as any, { record: jest.fn() } as any, ctx, f.offer, f.assignment, ctx.userId);

  it.each([
    ['no per-person role: the shift rate re-read at confirmation', null, 1500],
    ['a different role with a venue rate: the venue rate', otherRole, 1800],
  ])('%s', async (_label, personRole, expected) => {
    const f = confirmFixture(personRole);
    await confirm(f);
    expect(f.manager.update).toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: expected }));
  });

  it('a different role with no venue rate falls back to the role default (same precedence as the shift)', async () => {
    const f = confirmFixture(otherRole, { venueRate: null, defaultRate: 1650 });
    await confirm(f);
    expect(f.manager.update).toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: 1650 }));
  });

  it('offer.confirmed audit carries effectiveJobRoleId + payRateSnapshotPence only when the role differs (F2)', async () => {
    for (const [personRole, expected] of [[otherRole, { effectiveJobRoleId: otherRole, payRateSnapshotPence: 1800 }], [null, null]] as const) {
      const f = confirmFixture(personRole);
      const audit = { record: jest.fn() };
      await applyOfferConfirmation(f.manager, audit as any, { notify: jest.fn() } as any, { record: jest.fn() } as any, ctx, f.offer, f.assignment, ctx.userId);
      const call = audit.record.mock.calls.find(([, , action]: unknown[]) => action === AuditAction.OFFER_CONFIRMED);
      expect(call).toBeDefined();
      if (expected) expect(call[3].metadata).toMatchObject(expected);
      else {
        expect(call[3].metadata).not.toHaveProperty('effectiveJobRoleId');
        expect(call[3].metadata).not.toHaveProperty('payRateSnapshotPence');
      }
    }
  });

  it('409 REQUEST_ROLE_UNPRICED for a different role with no rate at all; nothing is confirmed', async () => {
    const f = confirmFixture(otherRole, { venueRate: null, defaultRate: 0 });
    await expect(confirm(f)).rejects.toMatchObject({ response: expect.objectContaining({ code: REQUEST_ROLE_UNPRICED }) });
    expect(f.manager.update).not.toHaveBeenCalledWith(ShiftAssignment, expect.anything(), expect.anything());
  });

  it('decision 39 (#349): a per-person role whose venue rate in force is 0 is refused at confirmation, never confirmed at £0', async () => {
    const f = confirmFixture(otherRole, { venueRate: 0, defaultRate: 1700 });
    await expect(confirm(f)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: REQUEST_ROLE_UNPRICED }) });
    expect(f.manager.update).not.toHaveBeenCalledWith(ShiftAssignment, expect.anything(), expect.anything());
  });

  /**
   * Decision 102.2 (c), "refuse when unsure". Organisation in Europe/Paris (UTC+1 in January). The seat starts 23:30 local on
   * 4 Jan (22:30Z); the replacement is approved at 00:30 local on 5 Jan (23:30Z), so the trim moves the seat's start to
   * now() = 5 Jan local. Both instants are 4 Jan in UTC: only organisation-local days tell them apart.
   */
  function crossDayReplacement(rateOn: (day: string) => number, opts: { kind?: 'replacement' | 'standby'; staffRate?: boolean } = {}) {
    const f = opts.staffRate ? confirmFixture(null, { resolvedMarker: true, staffRateOn: rateOn }) : confirmFixture(otherRole);
    f.offer.offerKind = opts.kind ?? 'replacement';
    f.assignment.period = '["2027-01-04 22:30:00+00","2027-01-05 04:00:00+00")';
    const parisDay = (iso: string) => new Date(new Date(iso).getTime() + 3_600_000).toISOString().slice(0, 10);
    const days: string[] = [];
    const base = f.manager.query.getMockImplementation()!;
    f.manager.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql === STAFF_TIME_OFF_BLOCK_SQL) return base(sql, params);
      if (sql.includes('AT TIME ZONE')) return [{ day: parisDay(String(params![0])) }];
      if (sql.includes('core.staff_role_rate')) days.push(String(params![2]));
      // The trim: the database moves the seat's start to the approval instant and returns it (UPDATE -> [rows, count]).
      if (sql.includes('SET period = tstzrange(now()')) return [[{ starts_at: '2027-01-04T23:30:00Z' }], 1];
      if (sql.includes('SET filled_count')) return [[{ filled_count: 1, required_count: 2, pay_rate_pence: '1500', status: 'in_progress' }], 1];
      return base(sql, params);
    });
    f.qb.andWhere.mockImplementation((clause: string, p?: { day?: string }) => {
      if (clause.startsWith('r.effective_from <=') && p?.day) days.push(p.day);
      return f.qb;
    });
    f.qb.getOne.mockImplementation(async () => ({ payRatePence: rateOn(days[days.length - 1]!) }));
    return { f, days };
  }

  it('decision 102.2 (c): a replacement whose rate differs between the booked start\'s day and its own start\'s day is refused (409 SEAT_RATE_DAY_AMBIGUOUS); nothing is snapshotted', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-04T23:30:00Z') });
    try {
      // Venue rate A (1800) ends 4 Jan, rate B (2500) starts 5 Jan.
      const { f, days } = crossDayReplacement((day) => (day <= '2027-01-04' ? 1800 : 2500));
      await expect(confirm(f)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: SEAT_RATE_DAY_AMBIGUOUS }) });
      // Both days were priced: the booked start's (4 Jan) first, then the trimmed start's (5 Jan).
      expect(days).toEqual(['2027-01-04', '2027-01-05']);
      expect(f.manager.update).not.toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: expect.anything() }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('decision 102.2 (c): agree case: the same rate on both days confirms at that rate, judged on the pre-trim start first (#311)', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-04T23:30:00Z') });
    try {
      const { f, days } = crossDayReplacement(() => 1800);
      await confirm(f);
      expect(f.manager.query.mock.calls.some(([sql]: [string]) => sql.includes('SET period = tstzrange(now()'))).toBe(true);
      expect(days).toEqual(['2027-01-04', '2027-01-05']);
      expect(f.manager.update).toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: 1800 }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('decision 102.2 (c): a later-day refusal (no rate in force then) also refuses the confirmation', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-04T23:30:00Z') });
    try {
      const { f } = crossDayReplacement((day) => (day <= '2027-01-04' ? 1800 : 0));
      await expect(confirm(f)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: REQUEST_ROLE_UNPRICED }) });
      expect(f.manager.update).not.toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: expect.anything() }));
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['a standby (venue rate of a per-person role)', { kind: 'standby' as const }],
    ['a replacement priced from the staff member own rate (decision 41 marker)', { staffRate: true }],
  ])('decision 102.2 (c): %s differing across the local midnight is refused (409 SEAT_RATE_DAY_AMBIGUOUS)', async (_label, opts) => {
    jest.useFakeTimers({ now: new Date('2027-01-04T23:30:00Z') });
    try {
      const { f, days } = crossDayReplacement((day) => (day <= '2027-01-04' ? 1900 : 2600), opts);
      await expect(confirm(f)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: SEAT_RATE_DAY_AMBIGUOUS }) });
      expect(days).toEqual(['2027-01-04', '2027-01-05']);
      expect(f.manager.update).not.toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: expect.anything() }));
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['a plain object', {}],
    ['rows without a count', [{ starts_at: '2027-01-04T23:30:00Z' }]],
    ['a returned row without its start', [[{}], 1]],
    ['a count that does not match the rows', [[], 1]],
    ['two trimmed rows', [[{ starts_at: '2027-01-04T23:30:00Z' }, { starts_at: '2027-01-04T23:30:00Z' }], 2]],
    ['an unreadable start', [[{ starts_at: 'not a time' }], 1]],
  ])('security review L1: an unrecognised trim result (%s) is refused, never read as "not trimmed"', (_label, value) => {
    expect(() => trimmedStartFrom(value)).toThrow(ConflictException);
  });

  it('security review L1: the trim result shapes that are understood', () => {
    expect(trimmedStartFrom([[], 0])).toBeNull();
    expect(trimmedStartFrom([[{ starts_at: '2027-01-04T23:30:00Z' }], 1])).toEqual(new Date('2027-01-04T23:30:00Z'));
  });

  it('decision 102.2 (c): a replacement whose start was not trimmed (no row returned) is priced once, on its booked start', async () => {
    const f = confirmFixture(otherRole);
    f.offer.offerKind = 'replacement';
    await confirm(f);
    expect(f.dayQueries).toEqual([['2027-01-04T21:00:00.000Z']]);
    expect(f.manager.update).toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: 1800 }));
  });

  it('decision 40 (#349): the per-person venue rate window uses the ORGANISATION-LOCAL date of the seat window start, both ends inclusive', async () => {
    // 21:00Z on 4 Jan is 5 Jan in, e.g., Pacific/Auckland: the window is compared with the organisation-local '2027-01-05'.
    const f = confirmFixture(otherRole, { localDay: '2027-01-05' });
    await confirm(f);
    expect(f.dayQueries).toEqual([['2027-01-04T21:00:00.000Z']]);
    expect(f.qb.andWhere).toHaveBeenCalledWith('r.effective_from <= CAST(:day AS date)', { day: '2027-01-05' });
    expect(f.qb.andWhere).toHaveBeenCalledWith('(r.effective_to IS NULL OR r.effective_to >= CAST(:day AS date))', { day: '2027-01-05' });
    expect(f.manager.update).toHaveBeenCalledWith(ShiftAssignment, f.assignment.id, expect.objectContaining({ payRateSnapshotPence: 1800 }));
  });

  it('decision 42: approved time off on the seat day stops a per-person-role confirmation (409 STAFF_TIME_OFF); nothing is confirmed', async () => {
    const f = confirmFixture(otherRole, { timeOffOn: '2027-01-04' });
    await expect(confirm(f)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: STAFF_TIME_OFF_CONFLICT_CODE }) });
    const calls: [string, unknown[]?][] = f.manager.query.mock.calls;
    const lock = calls.findIndex(([sql]) => sql.includes("'staff_time_off:'"));
    const block = calls.findIndex(([sql]) => sql === STAFF_TIME_OFF_BLOCK_SQL);
    // The per-staff lock is taken first, then the seat's own window is checked for this person (profile AND user).
    expect(calls[lock][1]).toEqual([staffId]);
    expect(lock).toBeLessThan(block);
    expect(calls[block][1]).toEqual(['2027-01-04T21:00:00.000Z', '2027-01-05T03:00:00.000Z', staffId, staffUserId]);
    // Refused before the offer claim: no offer, seat or shift write, and no rate snapshot.
    expect(calls.some(([sql]) => sql.includes("SET status = 'manager_confirmed'"))).toBe(false);
    expect(calls.some(([sql]) => sql.includes('SET filled_count'))).toBe(false);
    expect(f.manager.update).not.toHaveBeenCalled();
  });
});
