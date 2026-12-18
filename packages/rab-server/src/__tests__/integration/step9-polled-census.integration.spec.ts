import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { Organisation } from '../../modules/identity/entities';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { getRequestContext, subscribeToRequestMetrics, type RequestCompletePayload } from '../../engine/observability/request-context';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { businessSchema } from './helpers/hws-fixtures';

/**
 * Step 9 (measurement only, off in CI): per polled request, the statements the API sends, the bytes PostgreSQL sends back
 * (pg protocol, DB -> API) and the shared buffers the statements touched (pg_stat_statements, the runtime login's own rows
 * only), on a workspace seeded with 90 days of realistic history. One request at a time, after two warm-ups.
 *
 *   RUN_STEP9_CENSUS=true STEP9_CENSUS_OUT=<file.json> npx jest step9-polled-census.integration.spec.ts --runInBand
 *
 * pg_stat_statements must be loaded on the disposable cluster (shared_preload_libraries) and created in its `postgres`
 * database; the spec reads it through a second superuser connection to that database. Text only, never parameters.
 */
const RUN = integrationTestDatabaseReady() && process.env.RUN_STEP9_CENSUS === 'true';
const describeIfEnabled = RUN ? describe : describe.skip;
jest.setTimeout(900_000);

const SAMPLES = Number(process.env.STEP9_CENSUS_SAMPLES ?? 3);
const HISTORY_DAYS = Number(process.env.STEP9_HISTORY_DAYS ?? 90);

interface Stmt {
  text: string;
  bytesIn: number;
}
const wire = { bytesIn: 0, bytesOut: 0 };
const byRequest = new Map<string, Stmt[]>();

/* eslint-disable @typescript-eslint/no-require-imports */
const pg = require('pg');
const PgConnection = require('pg/lib/connection');
/* eslint-enable @typescript-eslint/no-require-imports */
const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

if (RUN && !pg.Client.prototype.__step9Patched) {
  pg.Client.prototype.__step9Patched = true;
  const origQuery = pg.Client.prototype.query;
  pg.Client.prototype.query = function patchedQuery(this: unknown, config: unknown, values?: unknown, callback?: unknown) {
    const text = typeof config === 'string' ? config : (config as { text?: string } | null)?.text;
    const ctx = getRequestContext();
    if (typeof text !== 'string' || !ctx) return origQuery.call(this, config, values, callback);
    const stmt: Stmt = { text: collapse(text), bytesIn: 0 };
    const list = byRequest.get(ctx.requestId) ?? [];
    list.push(stmt);
    byRequest.set(ctx.requestId, list);
    const startIn = wire.bytesIn;
    const done = () => {
      stmt.bytesIn = wire.bytesIn - startIn;
    };
    const result = origQuery.call(this, config, values, callback);
    if (result && typeof result.then === 'function') result.then(done, done);
    return result;
  };
  const origAttach = PgConnection.prototype.attachListeners;
  PgConnection.prototype.attachListeners = function patchedAttach(this: unknown, stream: NodeJS.ReadWriteStream) {
    stream.on('data', (buf: Buffer) => {
      wire.bytesIn += buf.length;
    });
    return origAttach.call(this, stream);
  };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};

describeIfEnabled('step 9: polled endpoints ranked by DB bytes and statements per request', () => {
  let app: INestApplication;
  let adminDataSource: DataSource;
  let stats: Client;
  let factory: TestIdentityFactory;
  let tenantContext: TenantContextService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource,
      tenantContext: (tenantContext = moduleRef.get(TenantContextService)),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
    // The same validated admin URL as createAdminDataSource (never read from the environment directly: DEAD-07).
    const statsUrl = new URL(resolveIntegrationTestDatabase(process.env).adminUrl);
    statsUrl.pathname = '/postgres';
    stats = new Client({ connectionString: statsUrl.toString(), application_name: 'step9-census-stats' });
    await stats.connect();
  });

  afterAll(async () => {
    await stats?.end();
    await app?.close();
    await adminDataSource?.destroy();
  });

  const sql = <T = Record<string, unknown>>(text: string, params: unknown[] = []) => adminDataSource.query(text, params) as Promise<T[]>;

  it('records statements, DB->API bytes and shared buffers for each polled request', async () => {
    const org: Organisation = await factory.createOrganisation('step9');
    const manager: TestIdentity = await factory.createInternalManager(org, { permissions: 'production' });
    const ws = manager.workspaceId!;
    const schema = businessSchema(ws);
    const staff: TestIdentity[] = [];
    for (let i = 0; i < 20; i++) staff.push(await factory.createStaff(org, { owner: manager, label: `step9-staff-${i}` }));

    // ---- master data: 4 job roles, 6 venues (the Venue Manager is on venue 1) ----------------------------------------
    await sql(
      `INSERT INTO "${schema}".job_role (organisation_id, workspace_id, name, default_rate_pence, created_by)
       SELECT $1, $2, n, 1100 + 100 * g, $3 FROM unnest(ARRAY['Bartender','Waiter','Chef','Porter']) WITH ORDINALITY t(n, g)`,
      [org.id, ws, manager.userId],
    );
    await sql(
      `INSERT INTO "${schema}".venue (organisation_id, workspace_id, name, type, address, lat, lng, geofence_radius_m, enforce_geofence, status, created_by)
       SELECT $1, $2, 'Venue ' || g, 'hotel', '{"line1":"1 Example St","city":"London"}'::jsonb, 51.5 + g * 0.001, -0.12, 200, false, 'active', $3
         FROM generate_series(1, 6) g`,
      [org.id, ws, manager.userId],
    );
    const [venue1] = await sql<{ id: string }>(`SELECT id FROM "${schema}".venue WHERE name = 'Venue 1'`);
    const vm = await factory.createVenueManager(org, { owner: manager, venueIds: [venue1!.id], permissions: 'production', label: 'step9-vm' });

    // ---- history: shifts / seats / offers / attendance over HISTORY_DAYS + 14 days ahead (Agent 2's sweep shape) -------
    // ~3 shifts / staff / week (0.43 seats per staff per day, 2-4 seats per shift), round-robin staff per day so a staff
    // member never holds two overlapping seats. Shifts at venue 1 are Venue Manager requests (requested_by = the VM).
    // Fixture seed only: superuser, replica role (no triggers / FK checks), never a runtime path.
    await sql(`SET session_replication_role = replica`);
    await sql(`SELECT setseed(0.2026121800)`);
    await sql(
      `CREATE TEMP TABLE s9_sp AS SELECT id, row_number() OVER (ORDER BY id) - 1 AS k, count(*) OVER () AS cnt FROM "${schema}".staff_profile`,
    );
    await sql(`CREATE TEMP TABLE s9_v AS SELECT id, row_number() OVER (ORDER BY name) - 1 AS k, count(*) OVER () AS cnt FROM "${schema}".venue`);
    await sql(`CREATE TEMP TABLE s9_jr AS SELECT id, row_number() OVER (ORDER BY name) - 1 AS k FROM "${schema}".job_role`);
    await sql(
      `CREATE TEMP TABLE s9_sh AS
       SELECT gen_random_uuid() AS id, d, j,
              date_trunc('day', now()) + d * interval '1 day' + ((6 + (j % 7) * 2) * interval '1 hour') AS st,
              2 + (j % 3) AS req
         FROM generate_series(-$1::int, 14) d, generate_series(0, ceil((SELECT max(cnt) FROM s9_sp) * 0.43 / 3)::int - 1) j`,
      [HISTORY_DAYS],
    );
    await sql(
      `INSERT INTO "${schema}".shift (id, organisation_id, venue_id, job_role_id, starts_at, ends_at, break_minutes, required_count, filled_count, pay_rate_pence, status, created_by, workspace_id, published_at, created_at, requested_by)
       SELECT s.id, $1, v.id, (SELECT id FROM s9_jr WHERE k = s.j % 4), s.st, s.st + interval '8 hours', 30, s.req,
              CASE WHEN s.st + interval '8 hours' <= now() THEN s.req ELSE least(s.req, 1 + (s.j % 2)) END,
              1200, CASE WHEN s.st + interval '8 hours' <= now() THEN 'completed' WHEN s.st <= now() THEN 'in_progress' ELSE 'partially_filled' END,
              $3, $2, s.st - interval '7 days', s.st - interval '8 days', CASE WHEN v.k = 0 THEN $4::uuid END
         FROM s9_sh s JOIN s9_v v ON v.k = ((s.d + 1000) * 7 + s.j) % v.cnt`,
      [org.id, ws, manager.userId, vm.userId],
    );
    await sql(
      `CREATE TEMP TABLE s9_seat AS
       SELECT gen_random_uuid() AS id, s.id AS shift_id, s.st, s.d, s.j, g AS slot,
              (SELECT id FROM s9_sp WHERE k = ((s.d + 1000) * 37 + s.j * 4 + g) % (SELECT max(cnt) FROM s9_sp)) AS sp,
              CASE WHEN s.st + interval '8 hours' <= now() THEN 'completed'
                   WHEN s.st <= now() THEN 'confirmed'
                   WHEN g < 1 + (s.j % 2) THEN 'confirmed'
                   WHEN g = 2 THEN 'offered'
                   ELSE 'staff_accepted' END AS a_status
         FROM s9_sh s, generate_series(0, 3) g WHERE g < s.req`,
    );
    await sql(
      `INSERT INTO "${schema}".shift_assignment (id, organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, confirmed_at, period, workspace_id, created_at)
       SELECT id, $1, shift_id, sp, a_status, 1200, $3, CASE WHEN a_status IN ('confirmed','completed') THEN st - interval '4 days' END,
              tstzrange(st, st + interval '8 hours'), $2, st - interval '5 days' FROM s9_seat`,
      [org.id, ws, manager.userId],
    );
    await sql(
      `INSERT INTO "${schema}".job_offer (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, responded_at, estimated_pay_pence, created_by, workspace_id, staff_accepted_at, manager_confirmed_at, confirmed_by, created_at, offer_kind)
       SELECT $1, id, sp,
              CASE a_status WHEN 'completed' THEN 'manager_confirmed' WHEN 'confirmed' THEN 'manager_confirmed' WHEN 'offered' THEN 'pending' ELSE 'staff_accepted' END,
              least(st - interval '5 days', now() - interval '2 hours'), greatest(st - interval '1 hour', now() + interval '1 day'),
              CASE WHEN a_status <> 'offered' THEN least(st - interval '5 days', now() - interval '2 hours') + interval '30 minutes' END,
              9600, $3, $2,
              CASE WHEN a_status <> 'offered' THEN least(st - interval '5 days', now() - interval '2 hours') + interval '30 minutes' END,
              CASE WHEN a_status IN ('confirmed','completed') THEN least(st - interval '5 days', now() - interval '2 hours') + interval '1 hour' END,
              CASE WHEN a_status IN ('confirmed','completed') THEN $3::uuid END,
              least(st - interval '5 days', now() - interval '2 hours'), 'standard'
         FROM s9_seat`,
      [org.id, ws, manager.userId],
    );
    // Noise: a declined / withdrawn / expired offer for every other seat, each on its own non-booking seat row.
    await sql(
      `CREATE TEMP TABLE s9_noise AS
       SELECT gen_random_uuid() AS id, shift_id, st, j, slot,
              (SELECT id FROM s9_sp WHERE k = ((d + 1000) * 37 + j * 4 + slot + 7) % (SELECT max(cnt) FROM s9_sp)) AS sp,
              (ARRAY['declined','withdrawn','cancelled'])[1 + (slot % 3)] AS a_status
         FROM s9_seat WHERE (slot + j) % 2 = 0`,
    );
    await sql(
      `INSERT INTO "${schema}".shift_assignment (id, organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, period, workspace_id, created_at)
       SELECT id, $1, shift_id, sp, a_status, 1200, $3, tstzrange(st, st + interval '8 hours'), $2, st - interval '6 days' FROM s9_noise ON CONFLICT DO NOTHING`,
      [org.id, ws, manager.userId],
    );
    await sql(
      `INSERT INTO "${schema}".job_offer (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, responded_at, estimated_pay_pence, created_by, workspace_id, decline_reason, created_at, offer_kind)
       SELECT $1, n.id, n.sp, CASE n.a_status WHEN 'declined' THEN 'declined' WHEN 'withdrawn' THEN 'withdrawn' ELSE 'expired' END,
              least(n.st - interval '6 days', now() - interval '3 hours'), least(n.st - interval '2 days', now() - interval '1 hour'),
              CASE WHEN n.a_status = 'declined' THEN least(n.st - interval '6 days', now() - interval '3 hours') + interval '2 hours' END,
              9600, $3, $2, CASE WHEN n.a_status = 'declined' THEN 'unavailable' END, least(n.st - interval '6 days', now() - interval '3 hours'), 'standard'
         FROM s9_noise n JOIN "${schema}".shift_assignment sa ON sa.id = n.id`,
      [org.id, ws, manager.userId],
    );
    await sql(
      `INSERT INTO "${schema}".attendance (organisation_id, shift_assignment_id, shift_id, staff_profile_id, workspace_id, clock_in_at, clock_out_at, status, worked_minutes, earned_pence, clock_in_method, clock_out_method, break_minutes, location_verified, created_at, clock_in_time_source, clock_out_time_source)
       SELECT $1, id, shift_id, sp, $2, st, CASE WHEN a_status = 'completed' THEN st + interval '8 hours' END,
              CASE WHEN a_status = 'confirmed' THEN 'clocked_in' WHEN st < now() - interval '3 days' THEN 'approved' ELSE 'clocked_out' END,
              CASE WHEN a_status = 'completed' THEN 450 END, CASE WHEN a_status = 'completed' THEN 9000 END,
              'staff', CASE WHEN a_status = 'completed' THEN 'manual' END, 30, true, st, 'server', CASE WHEN a_status = 'completed' THEN 'server' END
         FROM s9_seat WHERE a_status = 'completed' OR (a_status = 'confirmed' AND st <= now())`,
      [org.id, ws],
    );
    // Deterministic "someone is clocked in now": the seeded start times depend on the time of day the census runs, so when no
    // started seat exists yet, clock in the busiest staff member on their next confirmed seat (one hour ago).
    await sql(
      `INSERT INTO "${schema}".attendance (organisation_id, shift_assignment_id, shift_id, staff_profile_id, workspace_id, clock_in_at, status, clock_in_method, break_minutes, location_verified, created_at, clock_in_time_source)
       SELECT $1, s.id, s.shift_id, s.sp, $2, now() - interval '1 hour', 'clocked_in', 'staff', 30, true, now() - interval '1 hour', 'server'
         FROM s9_seat s
        WHERE s.a_status = 'confirmed' AND s.st > now()
          AND NOT EXISTS (SELECT 1 FROM "${schema}".attendance a WHERE a.status = 'clocked_in')
          AND NOT EXISTS (SELECT 1 FROM "${schema}".attendance a WHERE a.shift_assignment_id = s.id)
        ORDER BY (SELECT count(*) FROM "${schema}".job_offer o WHERE o.staff_profile_id = s.sp) DESC, s.st
        LIMIT 1`,
      [org.id, ws],
    );
    // Notifications (core): staff every 8 h (90 % read), the Venue Manager every 144 min (70 % read), the manager every
    // 48 min (50 % never read).
    await sql(
      `INSERT INTO core.notification (organisation_id, user_id, type, title, message, related_entity_type, related_entity_id, read_at, created_at)
       SELECT $1, u.id, 'offer_sent', 'New shift offer', 'You have a new shift offer at Venue 1 for Bartender (synthetic).', 'job_offer', gen_random_uuid(),
              CASE WHEN random() < u.read_share THEN t + interval '1 hour' END, t
         FROM (SELECT unnest($2::uuid[]) AS id, unnest($3::float8[]) AS read_share, unnest($4::interval[]) AS every) u
         CROSS JOIN LATERAL generate_series(now() - make_interval(days => $5), now() - interval '1 minute', u.every) t`,
      [
        org.id,
        [manager.userId, vm.userId, ...staff.map((s) => s.userId)],
        [0.5, 0.7, ...staff.map(() => 0.9)],
        ['48 minutes', '144 minutes', ...staff.map(() => '8 hours')],
        HISTORY_DAYS,
      ],
    );
    await sql(`SET session_replication_role = DEFAULT`);
    await sql(`ANALYZE`);

    // The measured staff member: clocked in now if anyone is, then the most offers (about 70 at 90 days). The pipeline: a live shift.
    const [measured] = await sql<{ id: string }>(
      `SELECT o.staff_profile_id AS id FROM "${schema}".job_offer o
        GROUP BY 1 ORDER BY bool_or(EXISTS (SELECT 1 FROM "${schema}".attendance a WHERE a.staff_profile_id = o.staff_profile_id AND a.status = 'clocked_in')) DESC, count(*) DESC, 1 LIMIT 1`,
    );
    const staffMember = staff.find((s) => s.profileId === measured!.id) ?? staff[0]!;
    const [pipelineShift] = await sql<{ id: string }>(
      `SELECT s.id FROM "${schema}".shift s WHERE s.status = 'partially_filled' AND s.requested_by IS NULL ORDER BY s.starts_at LIMIT 1`,
    );

    const staffTokens = await factory.loginTokens(staffMember);
    const vmTokens = await factory.loginTokens(vm);
    const webLogin = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    const setCookie = (webLogin.headers['set-cookie'] as unknown as string[]).find((c) => /^(__Host-)?crewflow_session=/.test(c))!;
    type Cred = { kind: 'bearer'; token: string } | { kind: 'cookie'; cookie: string };
    const staffCred: Cred = { kind: 'bearer', token: staffTokens.accessToken };
    const vmCred: Cred = { kind: 'bearer', token: vmTokens.accessToken };
    const webCred: Cred = { kind: 'cookie', cookie: setCookie.split(';')[0]! };

    const scenarios: Array<{ name: string; poll: string; cred: Cred; path: string; revalidate?: boolean }> = [
      { name: 'staff GET /offers/mine?scope=current&limit=50', poll: 'staff home 30 s (Flutter / iPhone)', cred: staffCred, path: '/rest/v1/offers/mine?scope=current&limit=50' },
      { name: 'staff GET /offers/mine?scope=all&limit=50', poll: 'staff calendar (iPhone: every page)', cred: staffCred, path: '/rest/v1/offers/mine?scope=all&limit=50' },
      { name: 'staff GET /attendance/me/active', poll: 'staff home 30 s', cred: staffCred, path: '/rest/v1/attendance/me/active' },
      { name: 'staff GET /notifications/unread-count', poll: 'staff bell 60 s', cred: staffCred, path: '/rest/v1/notifications/unread-count' },
      { name: 'staff GET /notifications', poll: 'staff inbox (open)', cred: staffCred, path: '/rest/v1/notifications' },
      { name: 'vm GET /shifts/sent?view=all&page=1&limit=50', poll: 'VM sent 30 s', cred: vmCred, path: '/rest/v1/shifts/sent?view=all&page=1&limit=50' },
      { name: 'vm GET /notifications/unread-count', poll: 'VM bell 60 s', cred: vmCred, path: '/rest/v1/notifications/unread-count' },
      { name: 'web GET /notifications/unread-count', poll: 'web bell 60 s (120 s with realtime)', cred: webCred, path: '/rest/v1/notifications/unread-count' },
      { name: 'web GET /notifications', poll: 'web bell (open)', cred: webCred, path: '/rest/v1/notifications' },
      { name: 'web GET /shifts/requests?page=1&limit=50', poll: 'web venue offers 10-30 s', cred: webCred, path: '/rest/v1/shifts/requests?page=1&limit=50' },
      { name: 'web GET /shifts/:id/pipeline', poll: 'web pipeline 15 s', cred: webCred, path: `/rest/v1/shifts/${pipelineShift!.id}/pipeline` },
      { name: 'web GET /dashboard/summary', poll: 'web dashboard (open)', cred: webCred, path: '/rest/v1/dashboard/summary' },
      // Conditional GET (Step 9): the client already holds the current tag (a browser / URLSession revalidating).
      { name: 'staff GET /notifications/unread-count (If-None-Match, unchanged)', poll: 'staff bell 60 s, revalidating', cred: staffCred, path: '/rest/v1/notifications/unread-count', revalidate: true },
      { name: 'web GET /notifications/unread-count (If-None-Match, unchanged)', poll: 'web bell 60 s, revalidating', cred: webCred, path: '/rest/v1/notifications/unread-count', revalidate: true },
      { name: 'web GET /notifications (If-None-Match, unchanged)', poll: 'web bell (open), revalidating', cred: webCred, path: '/rest/v1/notifications', revalidate: true },
      { name: 'web GET /auth/me', poll: 'web shell (start / visible)', cred: webCred, path: '/rest/v1/auth/me' },
    ];

    const [{ dbid }] = (await stats.query<{ dbid: number }>(`SELECT oid::int AS dbid FROM pg_database WHERE datname = current_setting('crewflow.step9_db', true) OR datname = $1`, [
      new URL(process.env.TEST_DATABASE_URL ?? '').pathname.slice(1),
    ])).rows;
    const [{ userid }] = (await stats.query<{ userid: number }>(`SELECT oid::int AS userid FROM pg_roles WHERE rolname = 'crewflow_owner'`)).rows;

    async function once(cred: Cred, path: string, withStats: boolean, ifNoneMatch?: string) {
      let captured: RequestCompletePayload | undefined;
      const unsubscribe = subscribeToRequestMetrics((p) => {
        if (!captured) captured = p;
      });
      if (withStats) await stats.query('SELECT pg_stat_statements_reset()');
      const in0 = wire.bytesIn;
      const base = request(app.getHttpServer()).get(path).set('x-crewflow-background', '1');
      const req = ifNoneMatch ? base.set('If-None-Match', ifNoneMatch) : base;
      const res = cred.kind === 'bearer' ? await req.set('Authorization', `Bearer ${cred.token}`) : await req.set('Cookie', [cred.cookie]);
      unsubscribe();
      await new Promise((r) => setTimeout(r, 30));
      const stmts = captured ? byRequest.get(captured.requestId) ?? [] : [];
      const bytesIn = wire.bytesIn - in0; // before the stats read below, whose own reply must not count
      let buffers = { calls: 0, hit: 0, read: 0, rows: 0 };
      let perStatement: Array<{ query: string; calls: number; hit: number; read: number; rows: number }> = [];
      if (withStats) {
        const r = await stats.query<{ query: string; calls: string; hit: string; read: string; rows: string }>(
          `SELECT query, calls::text, shared_blks_hit::text AS hit, shared_blks_read::text AS read, rows::text
             FROM pg_stat_statements WHERE dbid = $1 AND userid = $2 ORDER BY shared_blks_hit + shared_blks_read DESC`,
          [dbid, userid],
        );
        perStatement = r.rows.map((x) => ({ query: collapse(x.query).slice(0, 400), calls: Number(x.calls), hit: Number(x.hit), read: Number(x.read), rows: Number(x.rows) }));
        buffers = perStatement.reduce((a, x) => ({ calls: a.calls + x.calls, hit: a.hit + x.hit, read: a.read + x.read, rows: a.rows + x.rows }), buffers);
      }
      return {
        etag: res.headers.etag as string | undefined,
        status: res.status,
        responseBytes: Buffer.byteLength(res.text ?? ''),
        sqlCount: captured?.sqlCount ?? -1,
        wireStatements: stmts.length,
        bytesIn,
        stmts,
        buffers,
        perStatement,
      };
    }

    const results = [];
    for (const s of scenarios) {
      await once(s.cred, s.path, false);
      const warm = await once(s.cred, s.path, false);
      const tag = s.revalidate ? warm.etag : undefined;
      if (s.revalidate && !tag) throw new Error(`${s.name}: no ETag to revalidate with`);
      const samples = [];
      for (let i = 0; i < SAMPLES; i++) samples.push(await once(s.cred, s.path, true, tag));
      const last = samples[samples.length - 1]!;
      results.push({
        name: s.name,
        poll: s.poll,
        status: last.status,
        sqlCountApi: median(samples.map((x) => x.sqlCount)),
        wireStatements: median(samples.map((x) => x.wireStatements)),
        dbToApiBytes: median(samples.map((x) => x.bytesIn)),
        responseBytes: median(samples.map((x) => x.responseBytes)),
        sharedBuffers: median(samples.map((x) => x.buffers.hit + x.buffers.read)),
        pgssCalls: median(samples.map((x) => x.buffers.calls)),
        statements: last.stmts.map((st) => ({ bytesIn: st.bytesIn, text: st.text.slice(0, 600) })),
        topBufferStatements: last.perStatement.slice(0, 8),
      });
    }
    const counts = await sql<{ offers: number; my_offers: number; notifications: number; manager_unread: number }>(
      `SELECT (SELECT count(*)::int FROM "${schema}".job_offer) AS offers,
              (SELECT count(*)::int FROM "${schema}".job_offer WHERE staff_profile_id = $1) AS my_offers,
              (SELECT count(*)::int FROM core.notification WHERE organisation_id = $2) AS notifications,
              (SELECT count(*)::int FROM core.notification WHERE user_id = $3 AND read_at IS NULL) AS manager_unread`,
      [staffMember.profileId, org.id, manager.userId],
    );
    // ---- plans of every statement Step 9 adds or replaces, as the runtime role under the caller's own tenant context ----
    const [pShift] = await sql<{ venue_id: string; job_role_id: string }>(`SELECT venue_id, job_role_id FROM "${schema}".shift WHERE id = $1`, [pipelineShift!.id]);
    const ctxOf = (who: TestIdentity) => ({ organisationId: org.id, workspaceId: ws, userId: who.userId, role: who.roleKey });
    const X = 'EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF, SUMMARY OFF) ';
    const explain: Array<{ label: string; who: TestIdentity; sql: string; params: unknown[]; analyze?: boolean }> = [
      { label: 'offers/mine + attendance: staff profile, BEFORE (full row)', who: staffMember, sql: `SELECT sp.* FROM "${schema}".staff_profile sp WHERE sp.user_id = $1 LIMIT 1`, params: [staffMember.userId] },
      { label: 'offers/mine: staff profile, AFTER (id only)', who: staffMember, sql: `SELECT "StaffProfile"."id" AS "StaffProfile_id" FROM "${schema}"."staff_profile" "StaffProfile" WHERE (("StaffProfile"."user_id" = $1)) LIMIT 1`, params: [staffMember.userId] },
      { label: 'attendance active: attendance, BEFORE (full row)', who: staffMember, sql: `SELECT a.* FROM "${schema}".attendance a WHERE a.staff_profile_id = $1 AND a.status IN ($2, $3) LIMIT 1`, params: [staffMember.profileId, 'clocked_in', 'on_break'] },
      { label: 'attendance active: AFTER (one statement, ids only)', who: staffMember, sql: `SELECT "a"."id" AS "id" FROM "${schema}"."attendance" "a" INNER JOIN "${schema}"."staff_profile" "sp" ON "sp"."id" = "a"."staff_profile_id" WHERE "sp"."user_id" = $1 AND "a"."status" IN ($2, $3) LIMIT 1`, params: [staffMember.userId, 'clocked_in', 'on_break'] },
      { label: 'pipeline: names, BEFORE', who: manager, sql: `SELECT v.name AS "venueName", jr.name AS "roleName" FROM "${schema}"."venue" v, "${schema}"."job_role" jr WHERE v.id=$1 AND jr.id=$2`, params: [pShift!.venue_id, pShift!.job_role_id] },
      { label: 'pipeline: clocks + names, AFTER (one statement)', who: manager, sql: `SELECT clock_timestamp() AS now, now() AS db_now, (SELECT v.name FROM "${schema}"."venue" v WHERE v.id=$1) AS "venueName", (SELECT jr.name FROM "${schema}"."job_role" jr WHERE jr.id=$2) AS "roleName"`, params: [pShift!.venue_id, pShift!.job_role_id] },
      { label: 'dashboard: staff total, BEFORE', who: manager, sql: `SELECT COUNT(*)::int AS total FROM "${schema}"."staff_profile" WHERE workspace_id = $1 AND created_by = $2 AND (TRUE)`, params: [ws, manager.userId] },
      { label: 'dashboard: staff active, BEFORE', who: manager, sql: `SELECT COUNT(*)::int AS active FROM "${schema}"."staff_profile" WHERE workspace_id = $1 AND created_by = $2 AND employment_status = 'active' AND (TRUE)`, params: [ws, manager.userId] },
      { label: 'dashboard: staff total + active, AFTER (one statement)', who: manager, sql: `SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE employment_status = 'active'))::int AS active FROM "${schema}"."staff_profile" WHERE workspace_id = $1 AND created_by = $2 AND (TRUE)`, params: [ws, manager.userId] },
      { label: 'member access: object rules, AFTER (= ANY of objects; custom members only)', who: manager, sql: 'SELECT role_id, object_key, can_read, record_filter FROM core.role_object_permission WHERE role_id = ANY($1::uuid[]) AND object_key = ANY($2::text[])', params: [[manager.userId], ['staff', 'venue', 'shift']] },
      { label: 'member access: field rules, AFTER (= ANY of objects; custom members only)', who: manager, sql: 'SELECT role_id, object_key, field_key, can_read FROM core.role_field_permission WHERE role_id = ANY($1::uuid[]) AND object_key = ANY($2::text[])', params: [[manager.userId], ['staff', 'venue', 'shift']] },
      { label: 'unread count (manager, 1,333 unread), BEFORE', who: manager, sql: 'SELECT COUNT(1) AS "cnt" FROM "core"."notification" "n" WHERE "n"."user_id" = $1 AND "n"."read_at" IS NULL', params: [manager.userId] },
      { label: 'unread count + revision (manager), AFTER (one statement)', who: manager, sql: 'SELECT COALESCE((SELECT r.revision FROM core.notification_inbox_revision r WHERE r.organisation_id = $1 AND r.user_id = $2), 0)::text AS revision, (SELECT count(*) FROM core.notification n WHERE n.user_id = $2 AND n.read_at IS NULL)::int AS count', params: [org.id, manager.userId] },
      { label: 'inbox revision (304 / cache-hit path), AFTER', who: manager, sql: 'SELECT r.revision::text AS revision FROM core.notification_inbox_revision r WHERE r.organisation_id = $1 AND r.user_id = $2', params: [org.id, manager.userId] },
      { label: 'commit-time bump (trigger body), AFTER — plan only, not executed', who: manager, analyze: false, sql: 'INSERT INTO core.notification_inbox_revision AS r (organisation_id, user_id) SELECT split_part(p.pair, \':\', 1)::uuid, split_part(p.pair, \':\', 2)::uuid FROM unnest(string_to_array($1, \',\')) AS p(pair) ORDER BY 1, 2 ON CONFLICT (organisation_id, user_id) DO UPDATE SET revision = r.revision + 1, updated_at = now()', params: [`${org.id}:${manager.userId}`] },
    ];
    const plans: Array<{ label: string; sql: string; plan: string[] }> = [];
    // The inbox-revision statements exist only once that migration is in (PR 9a2); a checkout without it plans the rest.
    const [{ hasRevision }] = await sql<{ hasRevision: boolean }>(`SELECT to_regclass('core.notification_inbox_revision') IS NOT NULL AS "hasRevision"`);
    for (const e of explain) {
      if (!hasRevision && e.sql.includes('notification_inbox_revision')) continue;
      const prefix = e.analyze === false ? 'EXPLAIN (COSTS OFF) ' : X;
      const rows = await tenantContext.runInTenantContext(ctxOf(e.who), (m) => m.query(prefix + e.sql, e.params) as Promise<Array<Record<string, string>>>);
      plans.push({ label: e.label, sql: e.sql.replace(/"workspace_[0-9a-f]{32}"/g, '"workspace_<id>"'), plan: rows.map((r) => Object.values(r)[0]!) });
    }

    const out = process.env.STEP9_CENSUS_OUT ?? `${process.cwd()}/../../.audit/step9/census.json`;
    mkdirSync(out.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
    writeFileSync(out, JSON.stringify({ historyDays: HISTORY_DAYS, samples: SAMPLES, volumes: counts[0], results, plans }, null, 2));
    for (const r of results) expect(r.status).toBe(r.name.includes('If-None-Match') ? 304 : 200);
  });
});
