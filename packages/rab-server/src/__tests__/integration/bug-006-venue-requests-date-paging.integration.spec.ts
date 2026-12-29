import 'reflect-metadata';
import { BadRequestException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { Organisation } from '../../modules/identity/entities';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { SchedulingService } from '../../modules/scheduling/services/scheduling.service';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { businessTable } from './helpers/hws-fixtures';

/**
 * BUG-006: `GET /shifts/requests` filters by shift date and pages on the server. The web Offers page used to fetch the
 * first 50 requests and filter their dates in the browser, so a request beyond the first 50 never appeared. Covers the
 * inclusive UTC-day filter and its boundaries, paging at exactly 50 / 51 / the last page (offset and cursor), the limit
 * cap, invalid parameters (400, also on a direct service call), tenant isolation, and zero rows with no tenant context.
 * Real Postgres, RLS on (runtime login), the real HTTP stack as a real Internal Manager; rows seeded on the admin
 * connection so `starts_at` can sit exactly on a day boundary.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(180_000);

const PATH = '/rest/v1/shifts/requests';

describeIfDb('BUG-006: GET /shifts/requests date filter and paging (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let scheduling: SchedulingService;
  let factory: TestIdentityFactory;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    scheduling = moduleRef.get(SchedulingService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const sql = <T = Record<string, unknown>>(text: string, params: unknown[] = []) => adminDataSource.query(text, params) as Promise<T[]>;

  interface Fixture {
    org: Organisation;
    manager: TestIdentity;
    managerToken: string;
    venueId: string;
    jobRoleId: string;
    vmUserId: string;
  }

  async function seedWorkspace(label: string): Promise<Fixture> {
    const org = await factory.createOrganisation(label);
    const manager = await factory.createInternalManager(org, { permissions: 'production' });
    const managerToken = await factory.login(manager);
    const venue = await tenantContext.runInTenantContext(
      { organisationId: org.id, workspaceId: manager.workspaceId, userId: manager.userId, role: '' },
      (m) => m.save(Venue, { organisationId: org.id, name: `Venue ${label}`, workspaceId: manager.workspaceId!, createdBy: manager.userId }),
    );
    const [role] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(manager.workspaceId!, 'job_role')} (organisation_id, name, default_rate_pence, created_by, workspace_id) VALUES ($1, $2, 1500, $3, $4) RETURNING id`,
      [org.id, `Role-${randomUUID().slice(0, 8)}`, manager.userId, manager.workspaceId],
    );
    const vm = await factory.createVenueManager(org, { owner: manager, venueIds: [venue.id] });
    return { org, manager, managerToken, venueId: venue.id, jobRoleId: role!.id, vmUserId: vm.userId };
  }

  /** One Venue-Manager request per `startsAt` (exact instants), all pending approval; ids in the order given. */
  async function seedRequestsAt(fx: Fixture, startsAt: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const at of startsAt) {
      const [row] = await sql<{ id: string }>(
        `INSERT INTO ${businessTable(fx.manager.workspaceId!, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by, workspace_id, status, requested_by)
         VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '4 hours', 1, 1500, $5, $6, 'pending_manager_approval', $7) RETURNING id`,
        [fx.org.id, fx.venueId, fx.jobRoleId, at, fx.manager.userId, fx.manager.workspaceId, fx.vmUserId],
      );
      ids.push(row!.id);
    }
    return ids;
  }

  /** `count` requests starting on `day` (UTC, 10:00 + i minutes), all created at the same instant (the id breaks the tie). */
  async function seedRequestsOnDay(fx: Fixture, day: string, count: number): Promise<string[]> {
    const rows = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(fx.manager.workspaceId!, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by, workspace_id, status, requested_by, created_at)
       SELECT $1, $2, $3, ($7::date + time '10:00') AT TIME ZONE 'UTC' + make_interval(mins => g), ($7::date + time '14:00') AT TIME ZONE 'UTC' + make_interval(mins => g),
              1, 1500, $4, $5, 'pending_manager_approval', $6, '2026-07-07T07:07:07.070707Z'::timestamptz
         FROM generate_series(1, $8::int) g RETURNING id`,
      [fx.org.id, fx.venueId, fx.jobRoleId, fx.manager.userId, fx.manager.workspaceId, fx.vmUserId, day, count],
    );
    return rows.map((r) => r.id);
  }

  const list = (token: string, query: Record<string, unknown>) => http().get(PATH).query(query).set(auth(token));
  const idsOf = (res: request.Response): string[] => res.body.data.map((r: { id: string }) => r.id);

  /** Walks the cursor to the end; fails on a cycle instead of looping forever. */
  async function walk(token: string, query: Record<string, unknown>) {
    const ids: string[] = [];
    const pageSizes: number[] = [];
    const totals: number[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const res: request.Response = await list(token, { ...query, ...(cursor ? { cursor } : {}) });
      expect(res.status).toBe(200);
      ids.push(...idsOf(res));
      pageSizes.push(res.body.data.length);
      totals.push(res.body.total);
      cursor = res.body.nextCursor;
      if (cursor === null) return { ids, pageSizes, totals };
    }
    throw new Error('cursor walk did not terminate');
  }

  // ------------------------------------------------------------------------------------------------------ date filter

  it('filters on the shift start by inclusive UTC days: both bounds, one bound, a single day, midnight on both edges', async () => {
    const fx = await seedWorkspace('b006-days');
    const [before, firstMidnight, d1, d2Late, nextMidnight, after] = await seedRequestsAt(fx, [
      '2031-02-28T23:59:59.999999Z',
      '2031-03-01T00:00:00.000000Z',
      '2031-03-01T10:00:00.000000Z',
      '2031-03-02T23:59:59.999999Z',
      '2031-03-03T00:00:00.000000Z',
      '2031-03-04T12:00:00.000000Z',
    ]);
    const set = (res: request.Response) => new Set(idsOf(res));

    const both = await list(fx.managerToken, { shiftDateFrom: '2031-03-01', shiftDateTo: '2031-03-02' });
    expect(both.status).toBe(200);
    expect(set(both)).toEqual(new Set([firstMidnight, d1, d2Late]));
    expect(both.body.total).toBe(3);

    expect(set(await list(fx.managerToken, { shiftDateFrom: '2031-03-03' }))).toEqual(new Set([nextMidnight, after]));
    expect(set(await list(fx.managerToken, { shiftDateTo: '2031-02-28' }))).toEqual(new Set([before]));
    expect(set(await list(fx.managerToken, { shiftDateFrom: '2031-03-03', shiftDateTo: '2031-03-03' }))).toEqual(new Set([nextMidnight]));

    // No bound: every request, exactly as before BUG-006 (Venue Offers and Up Next send none).
    const none = await list(fx.managerToken, {});
    expect(set(none)).toEqual(new Set([before, firstMidnight, d1, d2Late, nextMidnight, after]));
    expect(none.body.total).toBe(6);

    // `from` after `to` is an empty range, not an error (as the browser filter treated it).
    const empty = await list(fx.managerToken, { shiftDateFrom: '2031-03-04', shiftDateTo: '2031-03-01' });
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ data: [], total: 0, nextCursor: null });

    // The date filter composes with the existing view filter and search (ANDed, never widening).
    expect(set(await list(fx.managerToken, { shiftDateFrom: '2031-03-01', shiftDateTo: '2031-03-02', status: 'pending', q: 'b006-days' }))).toEqual(new Set([firstMidnight, d1, d2Late]));
    expect((await list(fx.managerToken, { shiftDateFrom: '2031-03-01', shiftDateTo: '2031-03-02', status: 'approved' })).body).toMatchObject({ data: [], total: 0 });
  });

  // ---------------------------------------------------------------------------------------------------------- paging

  it('exactly 50 matching requests: one full page, no next cursor, total 50', async () => {
    const fx = await seedWorkspace('b006-fifty');
    const inRange = await seedRequestsOnDay(fx, '2031-05-01', 50);
    await seedRequestsOnDay(fx, '2031-05-03', 2); // outside the range: never counted, never served
    const res = await list(fx.managerToken, { shiftDateFrom: '2031-05-01', shiftDateTo: '2031-05-02', limit: 50 });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(50);
    expect(res.body.data).toHaveLength(50);
    expect(res.body.nextCursor).toBeNull();
    expect(new Set(idsOf(res))).toEqual(new Set(inRange));
    // The default page size is the same 50.
    expect((await list(fx.managerToken, { shiftDateFrom: '2031-05-01', shiftDateTo: '2031-05-02' })).body.data).toHaveLength(50);
    // Offset page 2 is the (empty) last page.
    expect((await list(fx.managerToken, { shiftDateFrom: '2031-05-01', shiftDateTo: '2031-05-02', limit: 50, page: 2 })).body).toMatchObject({ data: [], total: 50, nextCursor: null });
  });

  it('51 matching requests: 50 then 1 by cursor and by offset, every one exactly once, total 51 on every page', async () => {
    const fx = await seedWorkspace('b006-fiftyone');
    const inRange = await seedRequestsOnDay(fx, '2031-06-10', 51);
    await seedRequestsOnDay(fx, '2031-06-12', 3);
    const range = { shiftDateFrom: '2031-06-10', shiftDateTo: '2031-06-11', limit: 50 };

    const walked = await walk(fx.managerToken, range);
    expect(walked.pageSizes).toEqual([50, 1]);
    expect(walked.totals).toEqual([51, 51]);
    expect(walked.ids).toHaveLength(51);
    expect(new Set(walked.ids)).toEqual(new Set(inRange));

    const page1 = await list(fx.managerToken, { ...range, page: 1 });
    const page2 = await list(fx.managerToken, { ...range, page: 2 });
    const page3 = await list(fx.managerToken, { ...range, page: 3 });
    expect([page1.body.data.length, page2.body.data.length, page3.body.data.length]).toEqual([50, 1, 0]);
    expect([page1.body.total, page2.body.total, page3.body.total]).toEqual([51, 51, 51]);
    // Offset and cursor agree on the order (created_at DESC, id DESC; all 51 share created_at, so the id decides).
    expect([...idsOf(page1), ...idsOf(page2)]).toEqual(walked.ids);
    // The cursor carries the position only: a cursor page with the filter changed still only returns in-range rows.
    const wider = await list(fx.managerToken, { shiftDateFrom: '2031-06-12', shiftDateTo: '2031-06-12', cursor: page1.body.nextCursor });
    expect(wider.status).toBe(200);
    expect(idsOf(wider).filter((id) => inRange.includes(id))).toEqual([]);
  });

  it('the largest page is 200; above it, zero or a non-number is a 400, never a silent clamp', async () => {
    const fx = await seedWorkspace('b006-limit');
    await seedRequestsOnDay(fx, '2031-07-01', 3);
    expect((await list(fx.managerToken, { shiftDateFrom: '2031-07-01', limit: 200 })).status).toBe(200);
    for (const limit of [201, 0, -1, 'abc', 1.5]) {
      const res = await list(fx.managerToken, { shiftDateFrom: '2031-07-01', limit });
      expect({ limit, status: res.status }).toEqual({ limit, status: 400 });
    }
  });

  // ------------------------------------------------------------------------------------------------- invalid params

  it('invalid dates and unknown fields are a 400 (organisationId, a raw status, anything undeclared), and a direct service call checks the day too', async () => {
    const fx = await seedWorkspace('b006-invalid');
    await seedRequestsOnDay(fx, '2031-08-01', 2);
    const badDays = ['2031-02-30', '2031-13-01', '2031-3-1', '20310301', '2031-03-01T00:00:00Z', '2031-03-01T00:00:00+01:00', 'yesterday', '', '0000-01-01'];
    for (const day of badDays) {
      for (const field of ['shiftDateFrom', 'shiftDateTo']) {
        const res = await list(fx.managerToken, { [field]: day });
        expect({ field, day, status: res.status }).toEqual({ field, day, status: 400 });
      }
    }
    const badFields: Record<string, unknown>[] = [
      { organisationId: fx.org.id },
      { workspaceId: fx.manager.workspaceId },
      { status: 'pending_manager_approval' },
      { shiftDate: '2031-08-01' },
      { from: '2031-08-01' },
      { cursor: 'not a cursor' },
    ];
    for (const query of badFields) {
      const res = await list(fx.managerToken, { shiftDateFrom: '2031-08-01', ...query });
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
    }
    // A cursor and a later offset page together are refused (which would win is not guessed).
    const first = await list(fx.managerToken, { shiftDateFrom: '2031-08-01', limit: 1 });
    expect(first.status).toBe(200);
    expect(typeof first.body.nextCursor).toBe('string');
    expect((await list(fx.managerToken, { shiftDateFrom: '2031-08-01', cursor: first.body.nextCursor, page: 2 })).status).toBe(400);
    expect((await list(fx.managerToken, { shiftDateFrom: '2031-08-01', cursor: first.body.nextCursor, page: 1 })).status).toBe(200);

    // Layer 2: jobs, CLI commands and other services call the service directly and never pass the DTO pipe.
    const ctx: AuthContext = { organisationId: fx.org.id, workspaceId: fx.manager.workspaceId, userId: fx.manager.userId, role: '' };
    for (const day of ['2031-02-30', '2031-03-01T00:00:00Z', '0000-01-01', 'garbage']) {
      await expect(scheduling.listVenueOffers(ctx, { shiftDateFrom: day })).rejects.toBeInstanceOf(BadRequestException);
      await expect(scheduling.listVenueOffers(ctx, { shiftDateTo: day })).rejects.toBeInstanceOf(BadRequestException);
    }
    expect((await scheduling.listVenueOffers(ctx, { shiftDateFrom: '2031-08-01', shiftDateTo: '2031-08-01' })).total).toBe(2);
  });

  // ------------------------------------------------------------------------------------------------ tenant isolation

  it("another organisation's requests in the same date range never appear, on any page, by cursor or offset", async () => {
    const a = await seedWorkspace('b006-tenant-a');
    const b = await seedWorkspace('b006-tenant-b');
    const aIds = await seedRequestsOnDay(a, '2031-09-15', 5);
    const bIds = await seedRequestsOnDay(b, '2031-09-15', 5);
    const range = { shiftDateFrom: '2031-09-15', shiftDateTo: '2031-09-15', limit: 2 };

    const walkedA = await walk(a.managerToken, range);
    expect(new Set(walkedA.ids)).toEqual(new Set(aIds));
    expect(walkedA.totals.every((t) => t === 5)).toBe(true);
    for (let page = 1; page <= 4; page++) {
      const res = await list(a.managerToken, { ...range, page });
      expect(idsOf(res).filter((id) => bIds.includes(id))).toEqual([]);
    }
    // B's real cursor replayed by A is only an ordering bound: never B's rows.
    const pageB = await list(b.managerToken, range);
    const replayed = await list(a.managerToken, { ...range, cursor: pageB.body.nextCursor });
    expect(replayed.status).toBe(200);
    expect(idsOf(replayed).filter((id) => bIds.includes(id))).toEqual([]);
    expect(idsOf(replayed).every((id) => aIds.includes(id))).toBe(true);
  });

  it('the same date-range query returns zero rows on the runtime login with no tenant context bound (RLS fails closed)', async () => {
    const fx = await seedWorkspace('b006-no-context');
    const ids = await seedRequestsOnDay(fx, '2031-10-20', 3);
    const table = businessTable(fx.manager.workspaceId!, 'shift');
    const query = `SELECT id FROM ${table} WHERE requested_by IS NOT NULL AND starts_at >= $1 AND starts_at < $2`;
    const bounds = [new Date('2031-10-20T00:00:00.000Z'), new Date('2031-10-21T00:00:00.000Z')];
    // The rows exist (admin connection)...
    expect((await sql<{ id: string }>(query, bounds)).map((r) => r.id).sort()).toEqual([...ids].sort());
    // ...and the runtime login with nothing bound sees none of them.
    expect(await dataSource.query(query, bounds)).toEqual([]);
  });
});
