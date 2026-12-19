/**
 * BUG-005 (#431 Q2, owner decision 2026-12-19): an offer still `pending` after its `expires_at` (the Worker has not
 * marked it yet) is EXPIRED at action time. Accept, decline, withdraw and the pipeline cancel all answer 409 "This offer
 * has expired.", the expiry COMMITS even though the request fails (audit `offer.expired`, sender notified), and the
 * offer is never recorded as declined or withdrawn. Abuse cases: nobody outside the offer's scope (another staff member,
 * another organisation) can trigger the expiry — they get the same 404 as before and the offer stays untouched.
 * Real Postgres (disposable test DB), RLS on, production roles; no mocks.
 */
import 'reflect-metadata';
import { EmploymentStatus } from '@rab/shared';
import { ConflictException, INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { JobRole } from '../../modules/scheduling/entities/job-role.entity';
import { Shift } from '../../modules/scheduling/entities/shift.entity';
import { StaffProfile } from '../../modules/staff/entities/staff-profile.entity';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { OfferService } from '../../modules/offer/services/offer.service';
import { VenueOfferPipelineService } from '../../modules/offer/services/venue-offer-pipeline.service';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { businessTable } from './helpers/hws-fixtures';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

describeIfDb('BUG-005: an offer past its expiry is expired at action time, never declined or withdrawn (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let admin: DataSource;
  let tenantContext: TenantContextService;
  let offers: OfferService;
  let pipeline: VenueOfferPipelineService;
  let factory: TestIdentityFactory;

  let org: { id: string };
  let owner: TestIdentity; // internal manager: owns the workspace, the venue, the shifts and sent the offers
  let staff1: TestIdentity; // the offer's recipient
  let staff2: TestIdentity; // another staff member of the same workspace
  let foreignManager: TestIdentity; // another organisation entirely
  let foreignStaff: TestIdentity;
  let venueId: string;
  let jobRoleId: string;

  const ctxOf = (who: TestIdentity, workspaceId: string | null = who.workspaceId): AuthContext => ({ organisationId: who.organisationId, workspaceId, userId: who.userId, role: '' });
  const staffCtx = (who: TestIdentity): AuthContext => ctxOf(who, owner.workspaceId);

  let shiftSeq = 0;
  async function seedShift(): Promise<string> {
    return tenantContext.runInTenantContext(ctxOf(owner), async (m) => {
      // A distinct day per shift: staff1 gets an offer on each of them, and overlapping offers are refused.
      const startsAt = new Date(Date.now() + (3 + shiftSeq++) * 24 * 3600 * 1000);
      const endsAt = new Date(startsAt.getTime() + 6 * 3600 * 1000);
      const shift = await m.save(Shift, {
        organisationId: org.id, venueId, jobRoleId, startsAt, endsAt, defaultStartsAt: startsAt, defaultEndsAt: endsAt, breakMinutes: 0,
        requiredCount: 3, payRatePence: 1500, status: 'open', createdBy: owner.userId, workspaceId: owner.workspaceId!,
      } as Partial<Shift>);
      return shift.id;
    });
  }

  /** A real offer to staff1 whose deadline has passed, still `pending` (the Worker has not reached it). */
  async function expiredButUnmarkedOffer(): Promise<{ shiftId: string; offerId: string; assignmentId: string }> {
    const shiftId = await seedShift();
    const offer = await offers.send(ctxOf(owner), shiftId, { staffProfileId: staff1.profileId! });
    await admin.query(`UPDATE ${businessTable(owner.workspaceId!, 'job_offer')} SET expires_at = now() - interval '1 minute' WHERE id = $1`, [offer.id]);
    expect(await offerRow(offer.id)).toMatchObject({ status: 'pending' });
    return { shiftId, offerId: offer.id, assignmentId: offer.shiftAssignmentId };
  }

  const offerRow = async (offerId: string) =>
    (await admin.query(`SELECT status, decline_reason FROM ${businessTable(owner.workspaceId!, 'job_offer')} WHERE id = $1`, [offerId]))[0] as { status: string; decline_reason: string | null };
  const assignmentStatus = async (assignmentId: string) =>
    ((await admin.query(`SELECT status FROM ${businessTable(owner.workspaceId!, 'shift_assignment')} WHERE id = $1`, [assignmentId]))[0] as { status: string }).status;
  const audits = (action: string, offerId: string) =>
    admin.query(`SELECT actor_user_id, metadata FROM core.audit_log WHERE organisation_id = $1 AND action = $2 AND entity_id = $3`, [org.id, action, offerId]) as Promise<
      Array<{ actor_user_id: string | null; metadata: Record<string, unknown> }>
    >;
  const expiryNotices = (offerId: string) =>
    admin.query(`SELECT user_id FROM core.notification WHERE related_entity_id = $1 AND type = 'offer_expired'`, [offerId]) as Promise<Array<{ user_id: string }>>;

  /** The shared outcome: 409 with the expiry text, the expiry committed and audited once, nothing declined or withdrawn. */
  async function expectExpiredNotActioned(action: Promise<unknown>, offerId: string, assignmentId: string, actor: TestIdentity, attemptedAction?: string) {
    const error = await action.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).message).toBe('This offer has expired.');
    // The expiry committed although the request failed (it was not rolled back with the 409).
    expect(await offerRow(offerId)).toEqual({ status: 'expired', decline_reason: null });
    // Expiry moves only the offer (owner decision 2026-11-06): the seat stays `offered`, never declined / withdrawn.
    expect(await assignmentStatus(assignmentId)).toBe('offered');
    const expired = await audits('offer.expired', offerId);
    expect(expired).toHaveLength(1);
    expect(expired[0]!.actor_user_id).toBe(actor.userId);
    if (attemptedAction) expect(expired[0]!.metadata).toMatchObject({ attemptedAction });
    expect(await audits('offer.declined', offerId)).toHaveLength(0);
    expect(await audits('offer.withdrawn', offerId)).toHaveLength(0);
    expect((await expiryNotices(offerId)).map((n) => n.user_id)).toEqual([owner.userId]); // the sender is told
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    offers = moduleRef.get(OfferService);
    pipeline = moduleRef.get(VenueOfferPipelineService);
    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });

    const seeded = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'bug005' });
    org = seeded.organisation;
    owner = seeded.managers[0]!;
    await tenantContext.runInTenantContext(ctxOf(owner), async (m) => {
      const v = await m.save(Venue, { organisationId: org.id, name: `BUG-005 Venue ${randomUUID().slice(0, 6)}`, createdBy: owner.userId, workspaceId: owner.workspaceId! });
      const jr = await m.save(JobRole, { organisationId: org.id, name: `BUG-005 Role ${randomUUID().slice(0, 6)}`, defaultRatePence: 1500, createdBy: owner.userId, workspaceId: owner.workspaceId! });
      venueId = v.id;
      jobRoleId = jr.id;
    });
    staff1 = await factory.createStaff(org, { owner, label: 'bug005-s1' });
    staff2 = await factory.createStaff(org, { owner, label: 'bug005-s2' });
    for (const s of [staff1, staff2]) {
      await tenantContext.runInTenantContext(ctxOf(owner), (m) => m.update(StaffProfile, { id: s.profileId! }, { employmentStatus: EmploymentStatus.ACTIVE }));
    }
    const foreign = await factory.createOrganisationWithManagers(1, { permissions: 'production', workspace: true, label: 'bug005-foreign' });
    foreignManager = foreign.managers[0]!;
    foreignStaff = await factory.createStaff(foreign.organisation, { owner: foreignManager, label: 'bug005-fs' });
  });

  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  it('staff DECLINE of an expired-but-unmarked offer: 409, the offer is EXPIRED (not declined), audited and the sender told', async () => {
    const { offerId, assignmentId } = await expiredButUnmarkedOffer();
    await expectExpiredNotActioned(offers.decline(staffCtx(staff1), offerId, { reason: 'Cannot make it that day, sorry' } as never), offerId, assignmentId, staff1, 'decline');
  });

  it('manager WITHDRAW of an expired-but-unmarked offer: 409, EXPIRED (not withdrawn)', async () => {
    const { offerId, assignmentId } = await expiredButUnmarkedOffer();
    await expectExpiredNotActioned(offers.withdraw(ctxOf(owner), offerId), offerId, assignmentId, owner, 'withdraw');
  });

  it('pipeline CANCEL of an expired-but-unmarked pending offer: 409, EXPIRED (not withdrawn)', async () => {
    const { shiftId, offerId, assignmentId } = await expiredButUnmarkedOffer();
    await expectExpiredNotActioned(pipeline.cancel(ctxOf(owner), shiftId, offerId, 'No longer needed for this shift'), offerId, assignmentId, owner, 'cancel');
  });

  it('staff ACCEPT of an expired-but-unmarked offer: 409, EXPIRED (unchanged behaviour, same shared side effects)', async () => {
    const { offerId, assignmentId } = await expiredButUnmarkedOffer();
    await expectExpiredNotActioned(offers.staffAccept(staffCtx(staff1), offerId), offerId, assignmentId, staff1);
  });

  it('a repeat of any action on the now-EXPIRED offer is refused and changes nothing (no second expiry audit)', async () => {
    const { shiftId, offerId } = await expiredButUnmarkedOffer();
    await expect(offers.decline(staffCtx(staff1), offerId, { reason: 'Cannot make it that day, sorry' } as never)).rejects.toBeInstanceOf(ConflictException);
    await expect(offers.decline(staffCtx(staff1), offerId, { reason: 'Cannot make it that day, sorry' } as never)).rejects.toThrow();
    await expect(offers.withdraw(ctxOf(owner), offerId)).rejects.toThrow();
    await expect(offers.staffAccept(staffCtx(staff1), offerId)).rejects.toThrow();
    await expect(pipeline.cancel(ctxOf(owner), shiftId, offerId)).rejects.toThrow();
    expect(await offerRow(offerId)).toEqual({ status: 'expired', decline_reason: null });
    expect(await audits('offer.expired', offerId)).toHaveLength(1);
  });

  it('control: an offer still inside its expiry is declined / withdrawn exactly as before', async () => {
    const declined = await offers.send(ctxOf(owner), await seedShift(), { staffProfileId: staff1.profileId! });
    expect((await offers.decline(staffCtx(staff1), declined.id, { reason: 'Cannot make it that day, sorry' } as never)).status).toBe('declined');
    expect(await audits('offer.expired', declined.id)).toHaveLength(0);
    const withdrawn = await offers.send(ctxOf(owner), await seedShift(), { staffProfileId: staff1.profileId! });
    expect((await offers.withdraw(ctxOf(owner), withdrawn.id)).status).toBe('withdrawn');
    expect(await audits('offer.expired', withdrawn.id)).toHaveLength(0);
  });

  it('abuse: another staff member, and another organisation, get 404 and can NOT trigger the expiry — the offer stays pending', async () => {
    const { shiftId, offerId } = await expiredButUnmarkedOffer();
    await expect(offers.decline(staffCtx(staff2), offerId, { reason: 'Not my offer but trying anyway' } as never)).rejects.toBeInstanceOf(NotFoundException);
    await expect(offers.staffAccept(staffCtx(staff2), offerId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(offers.decline(ctxOf(foreignStaff, foreignManager.workspaceId), offerId, { reason: 'Foreign tenant decline attempt' } as never)).rejects.toBeInstanceOf(NotFoundException);
    await expect(offers.withdraw(ctxOf(foreignManager), offerId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(pipeline.cancel(ctxOf(foreignManager), shiftId, offerId)).rejects.toBeInstanceOf(NotFoundException);
    expect(await offerRow(offerId)).toEqual({ status: 'pending', decline_reason: null });
    expect(await audits('offer.expired', offerId)).toHaveLength(0);
  });
});
