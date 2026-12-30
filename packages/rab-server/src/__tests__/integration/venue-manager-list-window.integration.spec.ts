import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';

import { AppModule } from '../../app.module';
import { Organisation } from '../../modules/identity/entities';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { SentShiftView } from '../../modules/scheduling/dto/list-sent-shifts.dto';
import { VENUE_MANAGER_LIST_DAYS_BACK } from '../../modules/scheduling/constants/venue-manager-list-window';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { businessTable } from './helpers/hws-fixtures';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * Phase B M3 (SQL-REVIEW-DB-PRS.md §98 A, owner-approved as H40): a Venue Manager's default `GET /shifts`, `GET /offers`
 * and `GET /shifts/sent` show work whose shift (for `/offers`: the seat) starts at most 90 days ago, plus all future work,
 * in DATABASE time, only when no date filter is sent. `GET /shifts/sent/:id` is never windowed (History opens old
 * requests by id). Managers are unchanged. Every venue / own-request / organisation predicate and every RLS policy stays:
 * the window only removes rows. Run as the real runtime login, tenant context and RLS, over HTTP.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(300_000);

const VIEWS: SentShiftView[] = ['all', 'pending', 'accepted', 'confirmed', 'declined', 'expired'];
const DAY_MS = 86_400_000;

describeIfDb('M3: Venue Manager lists are 90 days back plus all future work (server default, database time) (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;

  let org: Organisation;
  let manager: TestIdentity & { token: string };
  let venueA: string;
  let venueB: string;
  let jobRoleId: string;
  let vmA: TestIdentity & { token: string };
  let vmB: TestIdentity & { token: string };
  let staff: string[];
  /** Seeded at venue A, requested by vmA: start offsets in days relative to the database's now(). */
  let old: { shift: string; offer: string };
  let otherOrgShift: string;
  let staffIdx = 0;

  const sql = <T = Record<string, unknown>>(text: string, params: unknown[] = []) => adminDataSource.query(text, params) as Promise<T[]>;
  const http = (path: string, token: string) => request(app.getHttpServer()).get(path).set({ Authorization: `Bearer ${token}` });

  /**
   * One request (shift) at `venueId` requested by `requestedBy`, starting `startExpr` (SQL over now()), with one seat and
   * one pending offer for a fresh staff member (so every request appears in `/offers` too; one seat per staff + shift).
   */
  async function seed(o: { venueId: string; requestedBy: string | null; startExpr: string }): Promise<{ shift: string; offer: string }> {
    const ws = manager.workspaceId!;
    const sp = staff[staffIdx++ % staff.length]!;
    const [s] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(ws, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by, workspace_id, status, requested_by)
       VALUES ($1, $2, $3, ${o.startExpr}, ${o.startExpr} + interval '4 hours', 1, 1500, $4, $5, 'offered', $6) RETURNING id`,
      [org.id, o.venueId, jobRoleId, manager.userId, ws, o.requestedBy],
    );
    const [a] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(ws, 'shift_assignment')} (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period, workspace_id)
       SELECT $1, s.id, $2, 'offered', 1500, tstzrange(s.starts_at, s.ends_at, '[)'), $3 FROM ${businessTable(ws, 'shift')} s WHERE s.id = $4 RETURNING id`,
      [org.id, sp, ws, s!.id],
    );
    const [off] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(ws, 'job_offer')} (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, estimated_pay_pence, created_by, workspace_id)
       VALUES ($1, $2, $3, 'pending', now() - interval '1 hour', now() + interval '1 day', 6000, $4, $5) RETURNING id`,
      [org.id, a!.id, sp, manager.userId, ws],
    );
    return { shift: s!.id, offer: off!.id };
  }

  const ids = (res: request.Response): string[] => (res.body.data as Array<{ id: string }>).map((r) => r.id);
  const offerShiftIds = (res: request.Response): string[] => (res.body.data as Array<{ shiftId: string }>).map((r) => r.shiftId);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    tenantContext = moduleRef.get(TenantContextService);
    dataSource = moduleRef.get(DataSource);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });

    org = await factory.createOrganisation('m3-window');
    const mgr = await factory.createInternalManager(org, { permissions: 'production' });
    manager = { ...mgr, token: await factory.login(mgr) };
    const venue = (name: string) => tenantContext.runInTenantContext(
      { organisationId: org.id, workspaceId: manager.workspaceId, userId: manager.userId, role: '' },
      (m) => m.save(Venue, { organisationId: org.id, name, workspaceId: manager.workspaceId!, createdBy: manager.userId }),
    );
    venueA = (await venue('M3 Venue A')).id;
    venueB = (await venue('M3 Venue B')).id;
    const [role] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(manager.workspaceId!, 'job_role')} (organisation_id, name, default_rate_pence, created_by, workspace_id) VALUES ($1, $2, 1500, $3, $4) RETURNING id`,
      [org.id, `Role-${randomUUID().slice(0, 8)}`, manager.userId, manager.workspaceId],
    );
    jobRoleId = role!.id;
    const withToken = async (who: TestIdentity) => ({ ...who, token: await factory.login(who) });
    vmA = await withToken(await factory.createVenueManager(org, { owner: manager, venueIds: [venueA] }));
    vmB = await withToken(await factory.createVenueManager(org, { owner: manager, venueIds: [venueB] }));
    staff = [];
    for (let i = 0; i < 4; i++) staff.push((await factory.createStaff(org, { owner: manager, label: `m3-${i}` })).profileId!);

    old = await seed({ venueId: venueA, requestedBy: vmA.userId, startExpr: `now() - interval '200 days'` });

    // Another organisation: a request in the window carrying vmA's user id as requester (only the organisation predicate
    // and RLS keep it out).
    const org2 = await factory.createOrganisation('m3-window-other');
    const manager2 = await factory.createInternalManager(org2, { permissions: 'production' });
    const venue2 = await tenantContext.runInTenantContext(
      { organisationId: org2.id, workspaceId: manager2.workspaceId, userId: manager2.userId, role: '' },
      (m) => m.save(Venue, { organisationId: org2.id, name: 'M3 Other Org Venue', workspaceId: manager2.workspaceId!, createdBy: manager2.userId }),
    );
    const [role2] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(manager2.workspaceId!, 'job_role')} (organisation_id, name, default_rate_pence, created_by, workspace_id) VALUES ($1, $2, 1500, $3, $4) RETURNING id`,
      [org2.id, `Role-${randomUUID().slice(0, 8)}`, manager2.userId, manager2.workspaceId],
    );
    const [s2] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(manager2.workspaceId!, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by, workspace_id, status, requested_by)
       VALUES ($1, $2, $3, now() + interval '3 days', now() + interval '3 days 4 hours', 1, 1500, $4, $5, 'pending_manager_approval', $6) RETURNING id`,
      [org2.id, venue2.id, role2!.id, manager2.userId, manager2.workspaceId, vmA.userId],
    );
    otherOrgShift = s2!.id;
  });

  afterAll(async () => {
    await app?.close();
    await adminDataSource?.destroy();
  });

  it('the constant is the owner\'s 90 days', () => {
    expect(VENUE_MANAGER_LIST_DAYS_BACK).toBe(90);
  });

  it('boundary on all three lists: 90 d − 1 min ago is listed, 90 d + 1 min ago is not, 2 years ahead is listed', async () => {
    // Seeded immediately before the reads: the ±1 minute edges are measured against the database's now() at read time.
    const inside = await seed({ venueId: venueA, requestedBy: vmA.userId, startExpr: `now() - interval '90 days' + interval '1 minute'` });
    const outside = await seed({ venueId: venueA, requestedBy: vmA.userId, startExpr: `now() - interval '90 days' - interval '1 minute'` });
    const future = await seed({ venueId: venueA, requestedBy: vmA.userId, startExpr: `now() + interval '2 years'` });

    const shifts = await http('/rest/v1/shifts?limit=200', vmA.token);
    expect(shifts.status).toBe(200);
    expect(ids(shifts)).toEqual(expect.arrayContaining([inside.shift, future.shift]));
    expect(ids(shifts)).not.toContain(outside.shift);
    expect(ids(shifts)).not.toContain(old.shift);

    const offers = await http('/rest/v1/offers?limit=200', vmA.token);
    expect(offers.status).toBe(200);
    expect(ids(offers)).toEqual(expect.arrayContaining([inside.offer, future.offer]));
    expect(ids(offers)).not.toContain(outside.offer);
    expect(ids(offers)).not.toContain(old.offer);

    const listed = new Set<string>();
    for (const view of VIEWS) {
      const res = await http(`/rest/v1/shifts/sent?view=${view}&limit=200`, vmA.token);
      expect(res.status).toBe(200);
      for (const id of ids(res)) listed.add(id);
    }
    expect([...listed]).toEqual(expect.arrayContaining([inside.shift, future.shift]));
    expect(listed.has(outside.shift)).toBe(false);
    expect(listed.has(old.shift)).toBe(false);
  });

  it('/shifts/sent: every tab count equals the windowed rows of that view; submitted = all + expired', async () => {
    await seed({ venueId: venueA, requestedBy: vmA.userId, startExpr: `now() + interval '10 days'` });
    await seed({ venueId: venueA, requestedBy: vmA.userId, startExpr: `now() - interval '30 days'` });
    const first = await http('/rest/v1/shifts/sent?limit=1', vmA.token);
    expect(first.status).toBe(200);
    const counts = first.body.counts as Record<SentShiftView | 'submitted', number>;
    for (const view of VIEWS) {
      const res = await http(`/rest/v1/shifts/sent?view=${view}&limit=200`, vmA.token);
      expect(res.body.data).toHaveLength(counts[view]);
      expect(res.body.total).toBe(counts[view]);
      expect(ids(res)).not.toContain(old.shift);
    }
    expect(counts.submitted).toBe(counts.all + counts.expired);
    expect(counts.submitted).toBeGreaterThanOrEqual(2);
  });

  it('GET /shifts/sent/:id is not windowed: the caller\'s own 200-day-old request is 200', async () => {
    const res = await http(`/rest/v1/shifts/sent/${old.shift}`, vmA.token);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(old.shift);
  });

  it('denial: Venue Manager A never sees venue B\'s rows in the window (lists) and gets 404 (not 403) by id', async () => {
    const atB = await seed({ venueId: venueB, requestedBy: vmB.userId, startExpr: `now() + interval '5 days'` });
    const oldAtB = await seed({ venueId: venueB, requestedBy: vmB.userId, startExpr: `now() - interval '200 days'` });
    expect(ids(await http('/rest/v1/shifts?limit=200', vmA.token))).not.toContain(atB.shift);
    expect(ids(await http('/rest/v1/offers?limit=200', vmA.token))).not.toContain(atB.offer);
    for (const view of VIEWS) expect(ids(await http(`/rest/v1/shifts/sent?view=${view}&limit=200`, vmA.token))).not.toContain(atB.shift);
    expect((await http(`/rest/v1/shifts/sent/${atB.shift}`, vmA.token)).status).toBe(404);
    expect((await http(`/rest/v1/shifts/sent/${oldAtB.shift}`, vmA.token)).status).toBe(404);
    // B's own manager sees B's request in the window, and opens the old one by id.
    expect(ids(await http('/rest/v1/shifts?limit=200', vmB.token))).toContain(atB.shift);
    expect((await http(`/rest/v1/shifts/sent/${oldAtB.shift}`, vmB.token)).status).toBe(200);
    // Explicit dates do not escape the venue scope either.
    const from = new Date(Date.now() - 210 * DAY_MS).toISOString();
    const to = new Date(Date.now() - 190 * DAY_MS).toISOString();
    const explicit = await http(`/rest/v1/shifts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=200`, vmA.token);
    expect(explicit.status).toBe(200);
    expect(ids(explicit)).toContain(old.shift);
    expect(ids(explicit)).not.toContain(oldAtB.shift);
    const explicitOffers = await http(`/rest/v1/offers?shiftDateFrom=${from.slice(0, 10)}&limit=200`, vmA.token);
    expect(explicitOffers.status).toBe(200);
    expect(ids(explicitOffers)).toContain(old.offer);
    expect(ids(explicitOffers)).not.toContain(oldAtB.offer);
  });

  it('denial: another organisation\'s request (carrying this Venue Manager\'s user id) is in no list and 404 by id', async () => {
    expect(ids(await http('/rest/v1/shifts?limit=200', vmA.token))).not.toContain(otherOrgShift);
    expect(offerShiftIds(await http('/rest/v1/offers?limit=200', vmA.token))).not.toContain(otherOrgShift);
    for (const view of VIEWS) expect(ids(await http(`/rest/v1/shifts/sent?view=${view}&limit=200`, vmA.token))).not.toContain(otherOrgShift);
    expect((await http(`/rest/v1/shifts/sent/${otherOrgShift}`, vmA.token)).status).toBe(404);
  });

  it('a Manager is unchanged: their own 200-day-old shift and offer are still in their default lists', async () => {
    const shifts = await http('/rest/v1/shifts?limit=200', manager.token);
    expect(shifts.status).toBe(200);
    expect(ids(shifts)).toContain(old.shift);
    const offers = await http('/rest/v1/offers?limit=200', manager.token);
    expect(offers.status).toBe(200);
    expect(ids(offers)).toContain(old.offer);
  });

  it('explicit dates win for a Venue Manager; a lone `from` on /shifts is ignored as before, so the default window applies', async () => {
    const from = new Date(Date.now() - 210 * DAY_MS).toISOString();
    const to = new Date(Date.now() - 190 * DAY_MS).toISOString();
    expect(ids(await http(`/rest/v1/shifts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, vmA.token))).toEqual([old.shift]);
    expect(ids(await http(`/rest/v1/shifts?from=${encodeURIComponent(from)}&limit=200`, vmA.token))).not.toContain(old.shift);
    expect(ids(await http(`/rest/v1/offers?sentAtFrom=${new Date(Date.now() - 2 * DAY_MS).toISOString().slice(0, 10)}&limit=200`, vmA.token))).toContain(old.offer);
  });

  it('no way for the client to widen the window: an unknown query parameter is a 400 on all three lists', async () => {
    for (const path of ['/rest/v1/shifts?window=all', '/rest/v1/offers?window=all', '/rest/v1/shifts/sent?window=all', '/rest/v1/shifts/sent?daysBack=10000']) {
      expect((await http(path, vmA.token)).status).toBe(400);
    }
  });

  it('keyset paging across the window: the cursor walk of /shifts/sent neither repeats nor skips a windowed row', async () => {
    for (let i = 0; i < 4; i++) await seed({ venueId: venueA, requestedBy: vmA.userId, startExpr: `now() + make_interval(days => ${20 + i})` });
    const full = ids(await http('/rest/v1/shifts/sent?view=all&limit=200', vmA.token));
    const walked: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const res: request.Response = await http(`/rest/v1/shifts/sent?view=all&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, vmA.token);
      expect(res.status).toBe(200);
      walked.push(...ids(res));
      cursor = res.body.nextCursor as string | null;
      if (!cursor) break;
    }
    expect(walked).toEqual(full);
    expect(new Set(walked).size).toBe(walked.length);
    expect(walked).not.toContain(old.shift);
  });

  it('no tenant context bound: the runtime login reads zero shift / offer rows', async () => {
    const ws = manager.workspaceId!;
    const windowed = `SELECT id FROM ${businessTable(ws, 'shift')} WHERE venue_id = $1 AND starts_at >= now() - make_interval(days => $2)`;
    // The rows exist (admin connection)...
    expect((await sql(windowed, [venueA, VENUE_MANAGER_LIST_DAYS_BACK])).length).toBeGreaterThan(0);
    // ...and the runtime login with nothing bound sees none of them, nor any shift or offer at all.
    expect(await dataSource.query(windowed, [venueA, VENUE_MANAGER_LIST_DAYS_BACK])).toEqual([]);
    expect(await dataSource.query(`SELECT id FROM ${businessTable(ws, 'shift')}`)).toEqual([]);
    expect(await dataSource.query(`SELECT id FROM ${businessTable(ws, 'job_offer')}`)).toEqual([]);
  });

  it('the three /shifts statements TypeORM sends for a Venue Manager carry the window (text logged for SQL-REVIEW)', async () => {
    const spy = jest.spyOn(PostgresQueryRunner.prototype, 'query');
    try {
      expect((await http('/rest/v1/shifts?limit=2', vmA.token)).status).toBe(200);
      const texts = spy.mock.calls.map(([text]) => String(text)).filter((t) => /FROM ("[^"]+"\.)?"shift" "shift"/.test(t));
      const windowed = texts.filter((t) => /"shift"\."starts_at" >= now\(\) - make_interval\(days => \$\d+\)/.test(t));
      expect(windowed.length).toBeGreaterThanOrEqual(2);
      // Text only (never parameters), for the PR's verbatim SQL record.
      if (process.env.M3_LOG_SQL === 'true' || process.env.CI === 'true') {
        for (const t of windowed) console.log(`[M3 /shifts statement] ${t}`);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
