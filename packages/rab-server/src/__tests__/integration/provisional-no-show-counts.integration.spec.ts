import 'reflect-metadata';
import { ReportKey } from '@rab/shared';
import { Client } from 'pg';
import type { EntityManager } from 'typeorm';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { bindBusinessSchema, CORE_BUSINESS_SCHEMA, unbindBusinessSchema } from '../../engine/core-modules/tenant/business-tables';
import { AttendanceService } from '../../modules/attendance/services/attendance.service';
import { loadShiftVacancy } from '../../modules/offer/services/shift-vacancy';
import { buildReportCsv, ReportExportJob } from '../../modules/reports/services/report-builders';
import { provisionServerPath, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * BUG-008: since BUG-004 the Worker no longer moves a late seat to `no_show`; it FLAGS it (the completed
 * `no-show:<assignment>` worker_event) and the seat stays `confirmed`. The three provisional no-show counts read that flag
 * again (`provisionalNoShowSql`): the AI attendance summary, the shift vacancy read and the attendance-exceptions report.
 * Real PostgreSQL, the runtime login under RLS, the real statements:
 *  - a flagged, unresolved seat counts as provisional, next to a legacy unreviewed `no_show` seat;
 *  - attendance, a Check In or a cancelled flag resolves it; an unflagged seat never counts;
 *  - another organisation's worker_event — even one carrying THIS seat's key — never counts;
 *  - no tenant context bound → zero.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

interface Org {
  w: SeededWorkspace;
  S: string;
  venue: string;
  shift: string;
  seats: Record<string, string>;
}

describeIfDb('BUG-008: provisional no-show counts read the Worker flag (integration, runtime login, RLS)', () => {
  const resolved = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let a: Org;
  let b: Org;
  const startsAt = new Date(Date.now() - 2 * 3_600_000);
  const endsAt = new Date(startsAt.getTime() + 8 * 3_600_000);
  const londonDay = startsAt.toLocaleDateString('en-CA', { timeZone: 'Europe/London' });

  const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;

  async function seedOrg(label: string): Promise<Org> {
    const w = await seedWorkspace(admin, `${label}-${SFX}`);
    expect(await provisionServerPath(resolved.appUrl, w)).toBe('READY');
    const S = w.schema;
    // The workspace owner is its internal manager: what the staff_profile / attendance read policies require of a manager.
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, w.owner, w.id]);
    const venue = await one(`INSERT INTO ${S}.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `${label} venue`, w.owner]);
    const role = await one(`INSERT INTO ${S}.job_role (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `${label} role`, w.owner]);
    const shift = await one(
      `INSERT INTO ${S}.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 10, 1500, $7) RETURNING id`,
      [w.org, w.id, venue, role, startsAt, endsAt, w.owner],
    );
    return { w, S, venue, shift, seats: {} };
  }

  /** One staff member and one seat on the org's shift; `staff` is the staff member's last name (the report's staff column). */
  async function seat(o: Org, key: string, status: 'confirmed' | 'no_show', opts: { reviewed?: boolean; checkedIn?: boolean } = {}): Promise<string> {
    const user = await one(`INSERT INTO core."user" (organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Seat', $3, 'active') RETURNING id`, [
      o.w.org,
      `b008-${key}-${o.w.label}@b008.invalid`,
      key,
    ]);
    const profile = await one(`INSERT INTO ${o.S}.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
      o.w.org,
      o.w.id,
      user,
      `B008-${key}-${SFX}`,
      o.w.owner,
    ]);
    const id = await one(
      `INSERT INTO ${o.S}.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period, confirmed_at,
                                            checked_in_at, check_in_source, check_in_location_verified, attendance_reviewed_at, attendance_reviewed_by)
       VALUES ($1, $2, $3, $4, $5, 1500, tstzrange($6, $7, '[)'), now() - interval '1 day', $8, CASE WHEN $8::timestamptz IS NULL THEN NULL ELSE 'staff' END,
               CASE WHEN $8::timestamptz IS NULL THEN NULL ELSE true END, $9, $10) RETURNING id`,
      [o.w.org, o.w.id, o.shift, profile, status, startsAt, endsAt, opts.checkedIn ? new Date(startsAt.getTime() + 40 * 60_000) : null, opts.reviewed ? new Date() : null, opts.reviewed ? o.w.owner : null],
    );
    o.seats[key] = id;
    return id;
  }

  /** The Worker's flag exactly as shift-monitor.job.ts leaves it (claim + complete/cancel in one transaction). */
  const flag = (orgOf: Org, assignmentId: string, status: 'completed' | 'cancelled') =>
    admin.query(
      `INSERT INTO core.worker_event (organisation_id, workspace_id, event_key, event_type, entity_type, entity_id, status, claimed_at, processed_at)
       VALUES ($1, $2, $3, 'no_show', 'shift_assignment', $4, $5, now(), now())`,
      [orgOf.w.org, orgOf.w.id, `no-show:${assignmentId}`, assignmentId, status],
    );

  beforeAll(async () => {
    admin = new Client({ connectionString: resolved.adminUrl });
    app = new Client({ connectionString: resolved.appUrl });
    await admin.connect();
    await app.connect();
    a = await seedOrg('b008a');
    b = await seedOrg('b008b');

    // Organisation A: every way a seat can look after BUG-004.
    await flag(a, await seat(a, 'flagged', 'confirmed'), 'completed'); // provisional (the BUG-004 flag)
    await seat(a, 'legacy', 'no_show'); // provisional (flagged before BUG-004, never reviewed)
    await seat(a, 'confirmedns', 'no_show', { reviewed: true }); // manager-confirmed no-show
    const attended = await seat(a, 'attended', 'confirmed'); // flagged, then a late arrival clocked in: resolved
    await flag(a, attended, 'completed');
    await admin.query(
      `INSERT INTO ${a.S}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status)
       SELECT organisation_id, workspace_id, id, shift_id, staff_profile_id, $2, 'clocked_in' FROM ${a.S}.shift_assignment WHERE id = $1`,
      [attended, new Date(startsAt.getTime() + 45 * 60_000)],
    );
    await flag(a, await seat(a, 'checkedin', 'confirmed', { checkedIn: true }), 'completed'); // flagged, then checked in: resolved
    await flag(a, await seat(a, 'withdrawn', 'confirmed'), 'cancelled'); // the Worker withdrew its own flag
    await seat(a, 'onduty', 'confirmed'); // never flagged
    // Organisation B carries the ledger row for A's seat key: under RLS (and the query's own organisation equality) it is invisible to A.
    await flag(b, await seat(a, 'foreignkey', 'confirmed'), 'completed');

    // Organisation B: one flagged seat of its own.
    await flag(b, await seat(b, 'flagged', 'confirmed'), 'completed');
  });

  afterAll(async () => {
    for (const o of [a, b]) {
      if (!o) continue;
      await admin?.query(`DELETE FROM core.worker_event WHERE organisation_id = $1`, [o.w.org]).catch(() => undefined);
      await admin?.query(`DELETE FROM core.manager_profile WHERE organisation_id = $1`, [o.w.org]).catch(() => undefined);
    }
    await app?.end();
    await admin?.end();
  });

  /**
   * A tenant-bound transaction on the RUNTIME login, always rolled back: the GUCs the tenant binder sets (none for `null`),
   * the workspace's schema on the search path, and a manager the business-table helpers accept.
   */
  async function asTenant<T>(o: Org | null, fn: (m: EntityManager) => Promise<T>, schemaOf: Org | null = o): Promise<T> {
    await app.query('BEGIN');
    const manager = {
      queryRunner: { isReleased: false, isTransactionActive: true },
      query: async (sql: string, params: unknown[] = []) => (await app.query(sql, params)).rows,
    } as unknown as EntityManager;
    try {
      if (o) {
        await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
          o.w.org,
          o.w.id,
          o.w.owner,
        ]);
      }
      // `null` binds nothing: the statements still read the schema that holds the rows (`schemaOf`), with no tenant GUC set.
      if (schemaOf) {
        await app.query(`SELECT set_config('search_path', $1, true)`, [schemaOf.S]);
        bindBusinessSchema(manager, schemaOf.S, schemaOf.w.id);
      } else {
        bindBusinessSchema(manager, CORE_BUSINESS_SCHEMA, null);
      }
      return await fn(manager);
    } finally {
      unbindBusinessSchema(manager);
      await app.query('ROLLBACK');
    }
  }

  /** The real AttendanceService.assistantAttendanceSummary with its collaborators reduced to this tenant transaction. */
  function summaryFor(o: Org | null, schemaOf: Org | null = o) {
    const service = Object.create(AttendanceService.prototype) as AttendanceService;
    Object.assign(service, {
      tenantContext: { runInWorkspaceContext: (_ctx: unknown, fn: (m: EntityManager) => Promise<unknown>) => asTenant(o, fn, schemaOf) },
      permissions: { userHasPermissionTx: async () => true },
      resourceScope: { resolveTx: async () => ({ kind: 'owner', ownerUserId: o?.w.owner, delegated: false }) },
      env: { get: () => 10 },
    });
    const ctx = { userId: o?.w.owner ?? '00000000-0000-4000-8000-000000000000', organisationId: o?.w.org } as never;
    return service.assistantAttendanceSummary(ctx, { from: new Date(startsAt.getTime() - 3_600_000), to: new Date(startsAt.getTime() + 3_600_000) });
  }

  const job = (o: Org): ReportExportJob => ({
    id: '00000000-0000-4000-8000-0000000000c1',
    organisation_id: o.w.org,
    workspace_id: o.w.id,
    requested_by: o.w.owner,
    report_key: ReportKey.ATTENDANCE_EXCEPTIONS,
    period_from: londonDay,
    period_to: londonDay,
    venue_id: null,
    payroll_run_id: null,
    include_pay: false,
    include_hours: false,
    scope_kind: 'owner',
    scope_owner_user_id: o.w.owner,
    scope_venue_ids: [],
  });
  /** The report's No-show rows as `<staff last name>|<detail>`, sorted. */
  const noShowRows = (csv: string) =>
    csv
      .split('\n')
      .slice(1)
      .map((line) => line.split('","').map((c) => c.replace(/^"|"$/g, '')))
      .filter((cells) => cells[4] === 'No-show')
      .map((cells) => `${cells[3]!.replace(/^Seat /, '')}|${cells[5]}`)
      .sort();

  it('AI attendance summary: a flagged unresolved seat and a legacy unreviewed no_show are provisional; attendance, Check In, a cancelled flag, no flag and a foreign ledger row are not', async () => {
    const summary = await summaryFor(a);
    expect(summary.noShows).toEqual({ confirmed: 1, provisional: 2 });
  });

  it('shift vacancy: provisionalNoShows reads the flag; occupied seats and the vacancy formula are unchanged', async () => {
    const vacancy = await asTenant(a, (m) => loadShiftVacancy(m, a.shift));
    expect(vacancy).toMatchObject({ requiredCount: 10, confirmedNoShows: 1, provisionalNoShows: 2 });
    // occupiedSeatSql is untouched: the six confirmed seats plus the legacy unreviewed no_show.
    expect(vacancy.occupied).toBe(7);
    expect(vacancy.vacancy).toBe(3);
  });

  it('attendance-exceptions report: one No-show row per provisional or confirmed no-show, none for a resolved, withdrawn, unflagged or foreign-keyed seat', async () => {
    const { csv } = await asTenant(a, (m) => buildReportCsv(m, job(a), { lateGraceMinutes: 10 }));
    expect(noShowRows(csv)).toEqual(['confirmedns|Confirmed by a manager', 'flagged|Not yet reviewed', 'legacy|Not yet reviewed']);
  });

  it('another organisation: its own flag counts for it only, and organisation A’s seats never appear', async () => {
    expect((await summaryFor(b)).noShows).toEqual({ confirmed: 0, provisional: 1 });
    expect((await asTenant(b, (m) => loadShiftVacancy(m, b.shift))).provisionalNoShows).toBe(1);
    // B's context cannot even see A's shift (404 upstream): the vacancy read comes back empty.
    expect(await asTenant(b, (m) => loadShiftVacancy(m, a.shift))).toMatchObject({ requiredCount: 0, provisionalNoShows: 0, confirmedNoShows: 0 });
    const { csv } = await asTenant(b, (m) => buildReportCsv(m, job(b), { lateGraceMinutes: 10 }));
    expect(noShowRows(csv)).toEqual(['flagged|Not yet reviewed']);
  });

  it('no tenant context bound: zero everywhere (fail closed), and the worker_event ledger reads no row', async () => {
    expect((await summaryFor(null, a)).noShows).toEqual({ confirmed: 0, provisional: 0 });
    expect(await asTenant(null, (m) => loadShiftVacancy(m, a.shift), a)).toMatchObject({ requiredCount: 0, provisionalNoShows: 0 });
    const { csv } = await asTenant(null, (m) => buildReportCsv(m, job(a), { lateGraceMinutes: 10 }), a);
    expect(noShowRows(csv)).toEqual([]);
    expect(await asTenant(null, async () => (await app.query(`SELECT count(*)::int AS n FROM core.worker_event WHERE event_key LIKE 'no-show:%'`)).rows[0].n, a)).toBe(0);
  });
});
