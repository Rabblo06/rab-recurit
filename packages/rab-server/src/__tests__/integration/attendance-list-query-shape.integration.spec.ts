import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../app.module';
import { Organisation } from '../../modules/identity/entities';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { ListAttendanceDto } from '../../modules/attendance/dto/list-attendance.dto';
import { AttendanceService } from '../../modules/attendance/services/attendance.service';
import { attendanceListFromSql, attendanceListHydrateSql, attendanceListRoleVisibleSql } from '../../modules/attendance/services/attendance-list-sql';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '../../engine/core-modules/tenant/auth-context.interface';
import { businessTables, BusinessTables } from '../../engine/core-modules/tenant/business-tables';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { businessSchema, businessTable } from './helpers/hws-fixtures';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

/**
 * GET /attendance (manager list) performance fix. The former statements joined the effective job role on a COALESCE
 * expression (`JOIN job_role jr ON jr.id = COALESCE(ssr.job_role_id, s.job_role_id)`), which PostgreSQL cannot estimate:
 * it guessed ~0.5 % of the rows survive, and on a 4,797-row load seed chose a nested loop comparing every core."user" row
 * with every attendance row (9.6 million comparisons, ~0.9 s for the page and again for the count), with JIT compiling on
 * top. Real Postgres, runtime login, RLS on, no mocks. This file proves:
 *  1. Row-set equivalence with the FROZEN former statements (copied verbatim below): every sort key, both directions,
 *     every filter, offset pages walked to the end, for an Internal Manager (created_by scope), a co-manager of the same
 *     workspace and a Venue Manager (venue scope); per-person roles (core.shift_staff_role) resolve to the same role name.
 *  2. Scope and tenancy: another manager's staff, another venue and another organisation never appear; the hydrate
 *     step re-applies the read scope (an out-of-scope id handed to it directly returns nothing).
 *  3. Query shape: JIT off before the list statements; page 1 = count + keys + hydrate, later pages = keys + hydrate, the
 *     same number of statements for a page of 1 and of 50 (no N+1); neither the count nor the keys statement joins the
 *     role on the COALESCE expression.
 *  4. Plan shape (HWS on: the workspace schema holds only this file's rows, so its statistics are deterministic): the
 *     planner's row estimate for the service's FROM/WHERE is within 10x of the real row count, where the frozen former
 *     COALESCE join is below a tenth of it (the defect itself).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(300_000);

type Row = Record<string, unknown>;

/** FROZEN copy of ATTENDANCE_SUMMARY_SELECT + the former page statement's joins (pre-fix), used only as the oracle. */
function legacyFromSql(t: BusinessTables): string {
  return `FROM ${t.attendance} a
  JOIN ${t.shift_assignment} sa ON sa.id = a.shift_assignment_id
  JOIN ${t.shift} s ON s.id = a.shift_id
  JOIN ${t.venue} v ON v.id = s.venue_id
  LEFT JOIN core.shift_staff_role ssr ON ssr.shift_id = sa.shift_id AND ssr.staff_profile_id = sa.staff_profile_id
  JOIN ${t.job_role} jr ON jr.id = COALESCE(ssr.job_role_id, s.job_role_id)
  JOIN ${t.staff_profile} sp ON sp.id = a.staff_profile_id
  JOIN core."user" u ON u.id = sp.user_id
  LEFT JOIN ${t.payroll_record} pr ON pr.attendance_id = a.id`;
}

/** FROZEN copy of the former page-1 count statement's joins (pre-fix). */
function legacyCountFromSql(t: BusinessTables): string {
  return `FROM ${t.attendance} a
             JOIN ${t.shift} s ON s.id = a.shift_id
             JOIN ${t.venue} v ON v.id = s.venue_id
             LEFT JOIN core.shift_staff_role ssr ON ssr.shift_id = a.shift_id AND ssr.staff_profile_id = a.staff_profile_id
             JOIN ${t.job_role} jr ON jr.id = COALESCE(ssr.job_role_id, s.job_role_id)
             JOIN ${t.staff_profile} sp ON sp.id = a.staff_profile_id
             JOIN core."user" u ON u.id = sp.user_id`;
}

const SORT_COLUMNS: Record<string, string> = {
  clockInAt: 'a.clock_in_at', staff: 'u.first_name', venue: 'v.name', workedMinutes: 'a.worked_minutes', earnedPence: 'a.earned_pence',
};

describeIfDb('GET /attendance list: same rows as the former statements, sane plan, fixed query shape (integration)', () => {
  let app: INestApplication;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let attendance: AttendanceService;
  let factory: TestIdentityFactory;

  interface Fixture {
    org: Organisation;
    manager: TestIdentity;
    managerToken: string;
    coManager: TestIdentity;
    vm: TestIdentity;
    venueA: string;
    venueB: string;
    roleMain: string;
    rolePerson: string;
    managerStaff: string[];
    coManagerStaff: string[];
    managerRows: string[];
    coManagerRows: string[];
    personRoleRows: string[];
    otherOrgRows: string[];
  }
  let fx: Fixture;

  const sql = <T = Row>(text: string, params: unknown[] = []) => adminDataSource.query(text, params) as Promise<T[]>;
  const ctxOf = (who: TestIdentity): AuthContext => ({ organisationId: who.organisationId, workspaceId: who.workspaceId, userId: who.userId, role: who.roleKey });

  let slot = 0;
  /** One past shift + completed seat + clocked-out attendance (each its own day: no double-booking exclusion trips). */
  async function seedAttendance(o: {
    org: string; workspaceId: string; createdBy: string; venueId: string; jobRoleId: string; staffProfileId: string;
    clockInAt: string; worked: number; earned: number; status: string; personRoleId?: string;
  }): Promise<string> {
    const d = slot++;
    const [row] = await sql<{ id: string; shift_id: string }>(
      `WITH s AS (
         INSERT INTO ${businessTable(o.workspaceId, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, filled_count, pay_rate_pence, created_by, workspace_id, status)
         VALUES ($1, $2, $3, now() - make_interval(days => 500 + $8::int), now() - make_interval(days => 500 + $8::int) + interval '4 hours', 1, 1, 1500, $5, $6, 'completed')
         RETURNING id, starts_at, ends_at),
       a AS (
         INSERT INTO ${businessTable(o.workspaceId, 'shift_assignment')} (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period, workspace_id)
         SELECT $1, s.id, $7, 'completed', 1500, tstzrange(s.starts_at, s.ends_at, '[)'), $6 FROM s RETURNING id, shift_id)
       INSERT INTO ${businessTable(o.workspaceId, 'attendance')} (organisation_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status, worked_minutes, earned_pence, workspace_id)
       SELECT $1, a.id, a.shift_id, $7, $4::timestamptz, $4::timestamptz + interval '4 hours', $11, $9, $10, $6 FROM a RETURNING id, shift_id`,
      [o.org, o.venueId, o.jobRoleId, o.clockInAt, o.createdBy, o.workspaceId, o.staffProfileId, d, o.worked, o.earned, o.status],
    );
    if (o.personRoleId) {
      await sql(
        `INSERT INTO core.shift_staff_role (shift_id, staff_profile_id, organisation_id, workspace_id, job_role_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [row!.shift_id, o.staffProfileId, o.org, o.workspaceId, o.personRoleId, o.createdBy],
      );
    }
    return row!.id;
  }

  async function venueOf(org: Organisation, owner: TestIdentity, name: string): Promise<string> {
    const v = await tenantContext.runInTenantContext(
      { organisationId: org.id, workspaceId: owner.workspaceId, userId: owner.userId, role: '' },
      (m) => m.save(Venue, { organisationId: org.id, name, workspaceId: owner.workspaceId!, createdBy: owner.userId }),
    );
    return v.id;
  }

  async function jobRoleOf(org: Organisation, owner: TestIdentity, name: string): Promise<string> {
    const [role] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(owner.workspaceId!, 'job_role')} (organisation_id, name, default_rate_pence, created_by, workspace_id) VALUES ($1, $2, 1500, $3, $4) RETURNING id`,
      [org.id, `${name}-${randomUUID().slice(0, 8)}`, owner.userId, owner.workspaceId],
    );
    return role!.id;
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    tenantContext = moduleRef.get(TenantContextService);
    attendance = moduleRef.get(AttendanceService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });

    const org = await factory.createOrganisation('att-list-shape');
    const manager = await factory.createInternalManager(org, { permissions: 'production' });
    const coManager = await factory.createWorkspaceCoManager(org, manager, { permissions: 'production' });
    const venueA = await venueOf(org, manager, 'Shape Venue Alpha');
    const venueB = await venueOf(org, manager, 'Shape Venue Beta');
    const vm = await factory.createVenueManager(org, { owner: manager, venueIds: [venueA] });
    const roleMain = await jobRoleOf(org, manager, 'Shape Role Main');
    const rolePerson = await jobRoleOf(org, manager, 'Shape Role Person');
    const managerStaff: string[] = [];
    for (let i = 0; i < 6; i++) managerStaff.push((await factory.createStaff(org, { owner: manager, label: `shape-m${i}` })).profileId!);
    const coManagerStaff: string[] = [];
    for (let i = 0; i < 2; i++) coManagerStaff.push((await factory.createStaff(org, { owner: coManager, label: `shape-c${i}` })).profileId!);
    // Distinct first names so the staff sort is not all ties (createStaff names every profile the same).
    for (const [i, p] of [...managerStaff, ...coManagerStaff].entries()) {
      await sql(`UPDATE core."user" u SET first_name = $1 FROM ${businessTable(manager.workspaceId!, 'staff_profile')} sp WHERE sp.user_id = u.id AND sp.id = $2`, [
        ['Mia', 'Abe', 'Zed', 'Kai', 'Abe', 'Lou', 'Ned', 'Ola'][i], p,
      ]);
    }

    fx = { org, manager, managerToken: await factory.login(manager), coManager, vm, venueA, venueB, roleMain, rolePerson, managerStaff, coManagerStaff,
      managerRows: [], coManagerRows: [], personRoleRows: [], otherOrgRows: [] };

    const tie = '2025-03-01T09:00:00.123456Z';
    const statuses = ['clocked_out', 'approved', 'under_review'];
    for (let i = 0; i < 60; i++) {
      const staff = managerStaff[i % managerStaff.length]!;
      const personRole = i % 7 === 3;
      const id = await seedAttendance({
        org: org.id, workspaceId: manager.workspaceId!, createdBy: manager.userId, venueId: i % 3 === 0 ? venueB : venueA, jobRoleId: roleMain,
        staffProfileId: staff, clockInAt: i % 5 === 0 ? tie : new Date(Date.UTC(2025, 0, 1) + i * 3_600_000 * 7).toISOString(),
        worked: 60 + (i % 9) * 30, earned: 1000 + (i % 4) * 500, status: statuses[i % 3]!, personRoleId: personRole ? rolePerson : undefined,
      });
      fx.managerRows.push(id);
      if (personRole) fx.personRoleRows.push(id);
    }
    for (let i = 0; i < 6; i++) {
      fx.coManagerRows.push(await seedAttendance({
        org: org.id, workspaceId: manager.workspaceId!, createdBy: coManager.userId, venueId: venueA, jobRoleId: roleMain,
        staffProfileId: coManagerStaff[i % 2]!, clockInAt: new Date(Date.UTC(2025, 1, 1) + i * 3_600_000 * 9).toISOString(),
        worked: 120, earned: 2000, status: 'clocked_out',
      }));
    }

    // A second organisation with its own rows (its staff profile carries the first manager's user id as creator, below).
    const org2 = await factory.createOrganisation('att-list-shape-other');
    const m2 = await factory.createInternalManager(org2, { permissions: 'production' });
    const v2 = await venueOf(org2, m2, 'Shape Venue Other');
    const r2 = await jobRoleOf(org2, m2, 'Shape Role Other');
    const s2 = (await factory.createStaff(org2, { owner: m2, label: 'shape-o0' })).profileId!;
    for (let i = 0; i < 3; i++) {
      fx.otherOrgRows.push(await seedAttendance({
        org: org2.id, workspaceId: m2.workspaceId!, createdBy: m2.userId, venueId: v2, jobRoleId: r2, staffProfileId: s2,
        clockInAt: new Date(Date.UTC(2025, 2, 1) + i * 3_600_000).toISOString(), worked: 90, earned: 1500, status: 'clocked_out',
      }));
    }
    // The case only RLS can reject: the foreign staff profile names the FIRST manager as its creator, so the created_by scope
    // condition alone would match it (superuser fixture write; the product never writes this).
    await sql(`UPDATE ${businessTable(m2.workspaceId!, 'staff_profile')} SET created_by = $1 WHERE id = $2`, [manager.userId, s2]);

    const schema = businessSchema(manager.workspaceId!);
    for (const table of ['attendance', 'shift_assignment', 'shift', 'venue', 'job_role', 'staff_profile']) await sql(`ANALYZE "${schema}"."${table}"`);
  });

  afterAll(async () => {
    await sql(`DELETE FROM core.shift_staff_role WHERE organisation_id = $1`, [fx?.org.id]).catch(() => undefined);
    await app?.close();
    await adminDataSource?.destroy();
  });

  /** The former statements (frozen), run as the caller under the runtime login and RLS: every matching id in order, and the count. */
  async function legacy(who: TestIdentity, dto: ListAttendanceDto): Promise<{ ids: string[]; total: number; roleById: Map<string, string> }> {
    // The field policy (unchanged by this PR) ignores a filter or sort on a field the caller may not see: read the caller's
    // visibility off one row of the service and apply the same rule to the oracle.
    const [probe] = (await attendance.list(ctxOf(who), { limit: 1 } as ListAttendanceDto)).data as unknown as Row[];
    const earningsVisible = probe !== undefined && 'earnedPence' in probe;
    const workedVisible = probe !== undefined && 'workedMinutes' in probe;
    const sortKey = (dto.sort === 'earnedPence' && !earningsVisible) || (dto.sort === 'workedMinutes' && !workedVisible) ? 'clockInAt' : (dto.sort ?? 'clockInAt');
    return tenantContext.runInWorkspaceContext(ctxOf(who), async (m: EntityManager) => {
      const t = businessTables(m);
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      const conds: string[] = [];
      const [{ type }] = await m.query(`SELECT type FROM core.manager_profile WHERE user_id = $1 AND workspace_id = $2`, [who.userId, who.workspaceId]);
      if (type === 'venue') {
        const venues = (await m.query(`SELECT venue_id FROM ${t.manager_venue} mv JOIN core.manager_profile mp ON mp.id = mv.manager_profile_id WHERE mp.user_id = $1`, [who.userId])).map((r: Row) => r.venue_id);
        conds.push(`s.venue_id = ANY(${p(venues)}::uuid[])`);
      } else conds.push(`sp.created_by = ${p(who.userId)}`);
      if (dto.q) { const q = p(`%${dto.q}%`); conds.push(`(u.first_name ILIKE ${q} OR u.last_name ILIKE ${q} OR v.name ILIKE ${q})`); }
      if (dto.status) conds.push(`a.status = ${p(dto.status)}`);
      if (dto.staffProfileId) conds.push(`a.staff_profile_id = ${p(dto.staffProfileId)}`);
      if (dto.venueId) conds.push(`s.venue_id = ${p(dto.venueId)}`);
      if (dto.clockInFrom) conds.push(`a.clock_in_at >= ${p(new Date(dto.clockInFrom))}`);
      if (workedVisible && dto.workedMinutesMin !== undefined) conds.push(`a.worked_minutes >= ${p(dto.workedMinutesMin)}`);
      const where = `WHERE ${conds.join(' AND ')}`;
      const dir = (dto.direction ?? 'desc').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
      const rows: Row[] = await m.query(`SELECT a.id, jr.name AS role_name ${legacyFromSql(t)} ${where} ORDER BY ${SORT_COLUMNS[sortKey]} ${dir}, a.id ${dir}`, params);
      const [{ count }] = await m.query(`SELECT count(*)::int AS count ${legacyCountFromSql(t)} ${where}`, params);
      return { ids: rows.map((r) => r.id as string), total: count as number, roleById: new Map(rows.map((r) => [r.id as string, r.role_name as string])) };
    });
  }

  /** Every offset page of the service to the end. */
  async function walk(who: TestIdentity, dto: ListAttendanceDto): Promise<{ ids: string[]; total: number | null; roleById: Map<string, string>; pages: number }> {
    const ids: string[] = [];
    const roleById = new Map<string, string>();
    let total: number | null = null;
    let page = 1;
    for (;;) {
      const res = await attendance.list(ctxOf(who), { ...dto, page });
      if (page === 1) total = res.total;
      else expect(res.total).toBeNull();
      for (const r of res.data) { ids.push(r.id); roleById.set(r.id, r.roleName); }
      if (!res.hasMore) break;
      expect(res.data).toHaveLength(dto.limit ?? 50);
      page++;
      if (page > 100) throw new Error('walk did not end');
    }
    return { ids, total, roleById, pages: page };
  }

  it('every sort key and direction, walked in pages of 7: exactly the former rows, order, total and role names', async () => {
    for (const who of [fx.manager, fx.coManager, fx.vm]) {
      for (const sort of Object.keys(SORT_COLUMNS)) {
        for (const direction of ['asc', 'desc'] as const) {
          const dto = { sort, direction, limit: 7 } as ListAttendanceDto;
          const want = await legacy(who, dto);
          const got = await walk(who, dto);
          expect({ who: who.userId, sort, direction, ids: got.ids }).toEqual({ who: who.userId, sort, direction, ids: want.ids });
          expect(got.total).toBe(want.total);
          expect(got.total).toBe(want.ids.length);
          for (const id of got.ids) expect(got.roleById.get(id)).toBe(want.roleById.get(id));
        }
      }
    }
  });

  it('every filter: exactly the former rows and total', async () => {
    const filters: ListAttendanceDto[] = [
      { q: 'Abe' }, { q: 'Beta' }, { status: 'approved' }, { staffProfileId: fx.managerStaff[2] }, { venueId: fx.venueB },
      { clockInFrom: '2025-02-01T00:00:00.000Z' }, { workedMinutesMin: 200 }, { status: 'under_review', venueId: fx.venueA, q: 'Shape' },
      { staffProfileId: fx.coManagerStaff[0] }, { venueId: randomUUID() },
    ] as ListAttendanceDto[];
    for (const who of [fx.manager, fx.coManager, fx.vm]) {
      for (const f of filters) {
        const dto = { ...f, limit: 5 } as ListAttendanceDto;
        const want = await legacy(who, dto);
        const got = await walk(who, dto);
        expect({ f, ids: got.ids }).toEqual({ f, ids: want.ids });
        expect(got.total).toBe(want.total);
      }
    }
  });

  it('scope and tenancy: own scope only, per-person roles resolved, nothing from another manager, venue or organisation', async () => {
    const all = await walk(fx.manager, { limit: 50 } as ListAttendanceDto);
    expect(new Set(all.ids)).toEqual(new Set(fx.managerRows));
    for (const id of fx.personRoleRows) expect(all.roleById.get(id)).toMatch(/^Shape Role Person-/);
    expect(fx.managerRows.filter((id) => !fx.personRoleRows.includes(id)).every((id) => /^Shape Role Main-/.test(all.roleById.get(id)!))).toBe(true);
    const co = await walk(fx.coManager, { limit: 50 } as ListAttendanceDto);
    expect(new Set(co.ids)).toEqual(new Set(fx.coManagerRows));
    const vmRows = await walk(fx.vm, { limit: 50 } as ListAttendanceDto);
    const venueOfRow = new Map((await sql<{ id: string; venue_id: string }>(
      `SELECT a.id, s.venue_id FROM ${businessTable(fx.manager.workspaceId!, 'attendance')} a JOIN ${businessTable(fx.manager.workspaceId!, 'shift')} s ON s.id = a.shift_id WHERE a.id = ANY($1::uuid[])`,
      [[...fx.managerRows, ...fx.coManagerRows]],
    )).map((r) => [r.id, r.venue_id]));
    expect(vmRows.ids.length).toBeGreaterThan(0);
    expect(new Set(vmRows.ids)).toEqual(new Set([...fx.managerRows, ...fx.coManagerRows].filter((id) => venueOfRow.get(id) === fx.venueA)));
    for (const r of [all, co, vmRows]) for (const id of fx.otherOrgRows) expect(r.ids).not.toContain(id);

    // Over HTTP too (guard + permission + RLS): the same set, page 1 total.
    const res = await request(app.getHttpServer()).get('/rest/v1/attendance').query({ limit: 50 }).set({ Authorization: `Bearer ${fx.managerToken}` });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(fx.managerRows.length);
    expect(new Set(res.body.data.map((r: { id: string }) => r.id))).toEqual(new Set(fx.managerRows.slice().filter((id) => all.ids.slice(0, 50).includes(id))));
  });

  it('the hydrate step re-applies the read scope: an out-of-scope or foreign id handed to it directly returns nothing', async () => {
    const hydrate = (who: TestIdentity, ids: string[]) => tenantContext.runInWorkspaceContext(ctxOf(who), async (m: EntityManager) => {
      const t = businessTables(m);
      const summary = `SELECT a.id ${legacyFromSql(t)}`;
      return m.query(attendanceListHydrateSql(summary, 'sp.created_by = $2'), [ids, who.userId]) as Promise<Row[]>;
    });
    // The co-manager's rows are visible to the manager through RLS (same workspace), but outside the manager's scope.
    expect(await hydrate(fx.manager, [...fx.coManagerRows, ...fx.otherOrgRows])).toEqual([]);
    const own = await hydrate(fx.manager, [fx.managerRows[3]!, fx.managerRows[1]!]);
    expect(own.map((r) => r.id)).toEqual([fx.managerRows[3], fx.managerRows[1]]); // page order kept (WITH ORDINALITY)
  });

  it('the service wires the caller\'s own scope into the hydrate step: out-of-scope ids swapped into it come back empty', async () => {
    // Swap the page ids the service hands to its hydrate statement for ids the caller may NOT list, and check that the
    // production scope condition (not a hand-written one) drops them: created_by scope and venue scope.
    const original = tenantContext.runInWorkspaceContext.bind(tenantContext);
    let swap: string[] = [];
    let hydrated = 0;
    const spy = jest.spyOn(tenantContext, 'runInWorkspaceContext').mockImplementation(((ctx: AuthContext, fn: (m: EntityManager) => Promise<unknown>) =>
      original(ctx, (m: EntityManager) => {
        const query = m.query.bind(m);
        m.query = ((text: string, params?: unknown[]) => {
          if (text.includes('unnest($1::uuid[]) WITH ORDINALITY')) { hydrated++; return query(text, [swap, ...(params ?? []).slice(1)]); }
          return query(text, params);
        }) as typeof m.query;
        return fn(m);
      })) as typeof tenantContext.runInWorkspaceContext);
    try {
      const venueOfRow = new Map((await sql<{ id: string; venue_id: string }>(
        `SELECT a.id, s.venue_id FROM ${businessTable(fx.manager.workspaceId!, 'attendance')} a JOIN ${businessTable(fx.manager.workspaceId!, 'shift')} s ON s.id = a.shift_id WHERE a.id = ANY($1::uuid[])`,
        [fx.managerRows],
      )).map((r) => [r.id, r.venue_id]));
      const cases: Array<[TestIdentity, string[], string[]]> = [
        // Internal manager: the co-manager's rows (same workspace, visible to RLS) and the foreign organisation's rows.
        [fx.manager, [...fx.coManagerRows, ...fx.otherOrgRows], [fx.managerRows[0]!]],
        // Co-manager: the first manager's rows.
        [fx.coManager, fx.managerRows.slice(0, 5), [fx.coManagerRows[0]!]],
        // Venue manager (venue A only): venue B rows.
        [fx.vm, fx.managerRows.filter((id) => venueOfRow.get(id) === fx.venueB).slice(0, 5), fx.managerRows.filter((id) => venueOfRow.get(id) === fx.venueA).slice(0, 1)],
      ];
      for (const [who, outOfScope, inScope] of cases) {
        expect(outOfScope.length).toBeGreaterThan(0);
        hydrated = 0;
        swap = outOfScope;
        expect((await attendance.list(ctxOf(who), { limit: 5 } as ListAttendanceDto)).data).toEqual([]);
        expect(hydrated).toBe(1);
        swap = inScope; // control: the same swap with an in-scope id returns it
        expect((await attendance.list(ctxOf(who), { limit: 5 } as ListAttendanceDto)).data.map((r) => r.id)).toEqual(inScope);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('query shape: JIT off from the bind (M6: no own statement); page 1 = count + keys + hydrate, later pages = keys + hydrate, same count for 1 and 50 rows', async () => {
    const original = tenantContext.runInWorkspaceContext.bind(tenantContext);
    const log: string[] = [];
    const spy = jest.spyOn(tenantContext, 'runInWorkspaceContext').mockImplementation(((ctx: AuthContext, fn: (m: EntityManager) => Promise<unknown>) =>
      original(ctx, (m: EntityManager) => {
        const query = m.query.bind(m);
        m.query = ((text: string, params?: unknown[]) => { log.push(text); return query(text, params); }) as typeof m.query;
        return fn(m);
      })) as typeof tenantContext.runInWorkspaceContext);
    const listStatements = async (dto: ListAttendanceDto) => {
      log.length = 0;
      const jitInside = await attendance.list(ctxOf(fx.manager), dto).then(() => log.some((s) => s.includes(`set_config('jit'`)));
      // M6 (layer 1): JIT is off from the transaction's binding statement (jit-off.spec.ts, tenant-context-framing), so the
      // list no longer sends its own set_config('jit', ...). The list's statements start at its count / keys query.
      expect(jitInside).toBe(false);
      const first = log.findIndex((s) => /^SELECT count\(\*\)::int AS count FROM |^SELECT a\.id FROM /.test(s));
      expect(first).toBeGreaterThanOrEqual(0);
      return log.slice(first);
    };
    try {
      const page1 = await listStatements({ limit: 50 } as ListAttendanceDto);
      expect(page1).toHaveLength(3);
      expect(page1[0]).toMatch(/^SELECT count\(\*\)::int AS count FROM /);
      expect(page1[1]).toMatch(/^SELECT a\.id FROM /);
      expect(page1[2]).toMatch(/unnest\(\$1::uuid\[\]\) WITH ORDINALITY/);
      for (const s of page1.slice(0, 2)) {
        expect(s).not.toMatch(/JOIN\s+\S+\s+jr\s+ON\s+jr\.id\s*=\s*COALESCE/);
        expect(s).toContain('(SELECT jr.id FROM ');
      }
      expect(await listStatements({ limit: 1 } as ListAttendanceDto)).toHaveLength(3);
      const page2 = await listStatements({ limit: 7, page: 2 } as ListAttendanceDto);
      expect(page2).toHaveLength(2);
      expect(page2[0]).toMatch(/^SELECT a\.id FROM /);
      // A page past the end: keys only, no hydrate statement.
      expect(await listStatements({ limit: 50, page: 9 } as ListAttendanceDto)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('plan shape: the role check keeps the row estimate within 10x of the real count; the former COALESCE join did not', async () => {
    // The defect is a planner estimate, independent of who runs it: the statement text comes from the service's own
    // builders (bound to the manager's workspace), and EXPLAIN runs on the fixture connection so the estimate reflects the
    // workspace schema's ANALYZEd statistics alone (RLS predicates on shared core tables would collapse any small fixture
    // to a 1-row guess and hide the difference this test is about).
    const texts = await tenantContext.runInWorkspaceContext(ctxOf(fx.manager), async (m: EntityManager) => ({
      now: `SELECT a.id ${attendanceListFromSql(m)} WHERE sp.created_by = $1 AND ${attendanceListRoleVisibleSql(m)}`,
      before: `SELECT a.id ${legacyCountFromSql(businessTables(m))} WHERE sp.created_by = $1`,
    }));
    const estimate = async (text: string) => {
      const [{ 'QUERY PLAN': plan }] = await sql<Row>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, [fx.manager.userId]);
      const top = (typeof plan === 'string' ? JSON.parse(plan) : (plan as Array<{ Plan: Row }>))[0].Plan;
      return { planRows: Number(top['Plan Rows']), actualRows: Number(top['Actual Rows']) };
    };
    const now = await estimate(texts.now);
    expect(now.actualRows).toBe(fx.managerRows.length);
    expect(now.planRows).toBeGreaterThanOrEqual(now.actualRows / 10);
    const before = await estimate(texts.before);
    expect(before.actualRows).toBe(fx.managerRows.length);
    expect(before.planRows).toBeLessThan(before.actualRows / 10);
  });
});
