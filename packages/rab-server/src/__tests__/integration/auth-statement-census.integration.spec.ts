import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { Organisation } from '../../modules/identity/entities';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { getRequestContext, subscribeToRequestMetrics, type RequestCompletePayload } from '../../engine/observability/request-context';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { businessTable } from './helpers/hws-fixtures';

/**
 * Auth-cache phase 1 (measurement only): the statement census per request type the screens poll. For each request it
 * records every SQL statement the API sends (text only, never parameters), the transaction count, and the bytes the
 * database sent to the API on the wire (pg protocol bytes, after TLS), sequentially, one request at a time.
 *
 *   RUN_AUTH_CENSUS=true AUTH_CENSUS_OUT=<file.json> npx jest auth-statement-census.integration.spec.ts --runInBand
 *   AUTH_CENSUS_CACHES=on additionally turns on the four existing caches (their code default is on since 1 Jan 2027, so a
 *   run that wants them off sets each to false, as ci-routing-cache-census.yaml does).
 *
 * D-3 (owner 2027-01-01, the routing cache off versus on): each request also records the Redis commands it sent (ioredis
 * Redis.prototype.sendCommand, command names only, never keys or values; a pipeline's commands share one round trip) and
 * its wall time, and the output names the cache switches this process ran with. A single switch can be turned on from the
 * environment (e.g. WORKSPACE_METADATA_CACHE_ENABLED=true) without AUTH_CENSUS_CACHES; .github/workflows/
 * ci-routing-cache-census.yaml runs it both ways and compares them.
 */
const RUN = integrationTestDatabaseReady() && process.env.RUN_AUTH_CENSUS === 'true';
const describeIfEnabled = RUN ? describe : describe.skip;
jest.setTimeout(600_000);

const SAMPLES = 5;
const CACHES_ON = process.env.AUTH_CENSUS_CACHES === 'on';
if (RUN && CACHES_ON) {
  for (const k of ['AUTH_CONTEXT_CACHE_ENABLED', 'USER_SESSION_CACHE_ENABLED', 'CORE_ENTITY_CACHE_ENABLED', 'WORKSPACE_METADATA_CACHE_ENABLED']) process.env[k] = 'true';
}

// ---- wire instrumentation (pg 8: Client.prototype.query and Connection.prototype.attachListeners) ----------------
interface Stmt {
  text: string;
  bytesIn: number;
}
const wire = { bytesIn: 0, bytesOut: 0, statements: 0 };
const byRequest = new Map<string, Stmt[]>();
const background: string[] = [];
// D-3: Redis commands per request (names only) and the ones sent outside any request (BullMQ, epoch bumps, ...).
const redisByRequest = new Map<string, string[]>();
let redisBackground = 0;
const CACHE_SWITCHES = [
  'AUTH_CONTEXT_CACHE_ENABLED',
  'USER_SESSION_CACHE_ENABLED',
  'CORE_ENTITY_CACHE_ENABLED',
  'WORKSPACE_METADATA_CACHE_ENABLED',
  'NOTIFICATION_UNREAD_CACHE_ENABLED',
  'METADATA_L1_CACHE_ENABLED',
] as const;
/** Owner 1 Jan 2027 12:30 (+ review M-1): every switch above defaults ON except AUTH_CONTEXT and METADATA_L1 (strict booleans:
 * unset or empty = default). */
const DEFAULT_OFF = new Set<string>(['AUTH_CONTEXT_CACHE_ENABLED', 'METADATA_L1_CACHE_ENABLED']);
const switchOn = (k: (typeof CACHE_SWITCHES)[number]): boolean => (DEFAULT_OFF.has(k) ? process.env[k] === 'true' : process.env[k] !== 'false');

/* eslint-disable @typescript-eslint/no-var-requires */
const pg = require('pg');
const PgConnection = require('pg/lib/connection');
const IoRedis = require('ioredis');
/* eslint-enable @typescript-eslint/no-var-requires */

if (RUN && !IoRedis.prototype.__censusPatched) {
  IoRedis.prototype.__censusPatched = true;
  const origSend = IoRedis.prototype.sendCommand;
  IoRedis.prototype.sendCommand = function patchedSendCommand(this: unknown, command: { name?: string }, ...rest: unknown[]) {
    const ctx = getRequestContext();
    const name = String(command?.name ?? '?').toUpperCase();
    if (ctx) {
      const list = redisByRequest.get(ctx.requestId) ?? [];
      list.push(name);
      redisByRequest.set(ctx.requestId, list);
    } else {
      redisBackground += 1;
    }
    return origSend.call(this, command, ...rest);
  };
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

if (RUN && !pg.Client.prototype.__censusPatched) {
  pg.Client.prototype.__censusPatched = true;
  const origQuery = pg.Client.prototype.query;
  pg.Client.prototype.query = function patchedQuery(this: unknown, config: unknown, values?: unknown, callback?: unknown) {
    const text = typeof config === 'string' ? config : (config as { text?: string } | null)?.text;
    if (typeof text !== 'string') return origQuery.call(this, config, values, callback);
    wire.statements += 1;
    const ctx = getRequestContext();
    const stmt: Stmt = { text: collapse(text), bytesIn: 0 };
    if (ctx) {
      const list = byRequest.get(ctx.requestId) ?? [];
      list.push(stmt);
      byRequest.set(ctx.requestId, list);
    } else {
      background.push(stmt.text.slice(0, 160));
    }
    const startIn = wire.bytesIn;
    const done = () => {
      stmt.bytesIn = wire.bytesIn - startIn;
    };
    if (typeof values === 'function') {
      const cb = values as (...a: unknown[]) => void;
      return origQuery.call(this, config, (...a: unknown[]) => {
        done();
        cb(...a);
      });
    }
    if (typeof callback === 'function') {
      const cb = callback as (...a: unknown[]) => void;
      return origQuery.call(this, config, values, (...a: unknown[]) => {
        done();
        cb(...a);
      });
    }
    const result = origQuery.call(this, config, values);
    if (result && typeof result.then === 'function') {
      result.then(done, done);
    }
    return result;
  };
  const origAttach = PgConnection.prototype.attachListeners;
  PgConnection.prototype.attachListeners = function patchedAttach(this: unknown, stream: NodeJS.ReadWriteStream & { write: (...a: unknown[]) => boolean }) {
    stream.on('data', (buf: Buffer) => {
      wire.bytesIn += buf.length;
    });
    const origWrite = stream.write.bind(stream);
    stream.write = (chunk: unknown, ...rest: unknown[]) => {
      if (Buffer.isBuffer(chunk)) wire.bytesOut += chunk.length;
      else if (typeof chunk === 'string') wire.bytesOut += Buffer.byteLength(chunk);
      return origWrite(chunk, ...rest);
    };
    return origAttach.call(this, stream);
  };
}

// ---- classification (by statement text; reviewed by hand in the plan) ---------------------------------------------
function classify(t: string): string {
  if (/^(BEGIN|START TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/i.test(t)) return 'tx-control';
  if (/auth_find_session_by_web_token_hash/.test(t)) return 'session(cookie lookup)';
  if (/resolve_membership_for_session|resolve_membership_for_user/.test(t)) return 'workspace-resolution(membership)';
  if (/workspace_schema_registry|resolve_workspace_schema/.test(t)) return 'workspace-resolution(schema)';
  if (/WITH user_row AS/.test(t)) return 'auth+permission(snapshot)';
  if (/security_version|session_version|user_version|role_permission_version/.test(t) && !/user_session/.test(t)) return 'auth(version vector)';
  if (/user_session|session_family|last_seen_at/.test(t)) return 'session(liveness)';
  if (/effective_permission_keys|user_permission_override|role_permission/.test(t)) return 'permission';
  if (/set_config|SET LOCAL|search_path|SET ROLE|RESET ROLE|current_user/.test(t)) return 'tenant-binding';
  if (/platform_admin|is_active_platform_admin/.test(t)) return 'auth(platform admin)';
  return 'business';
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};

describeIfEnabled('auth-cache phase 1: statement census per polled request', () => {
  let app: INestApplication;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let factory: TestIdentityFactory;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    tenantContext = moduleRef.get(TenantContextService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource: moduleRef.get(DataSource), adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  const sql = <T = Record<string, unknown>>(text: string, params: unknown[] = []) => adminDataSource.query(text, params) as Promise<T[]>;

  it('records statements and bytes for each polled request', async () => {
    // ---- fixture: one workspace, a venue, a job role, staff with offers, a venue manager on the venue ------------
    const org: Organisation = await factory.createOrganisation('census');
    const manager: TestIdentity = await factory.createInternalManager(org, { permissions: 'production' });
    const ws = manager.workspaceId!;
    const venue = await tenantContext.runInTenantContext({ organisationId: org.id, workspaceId: ws, userId: manager.userId, role: '' }, (m) =>
      m.save(Venue, { organisationId: org.id, name: 'Census venue', workspaceId: ws, createdBy: manager.userId }),
    );
    const [role] = await sql<{ id: string }>(
      `INSERT INTO ${businessTable(ws, 'job_role')} (organisation_id, name, default_rate_pence, created_by, workspace_id) VALUES ($1, $2, 1500, $3, $4) RETURNING id`,
      [org.id, `Role-${randomUUID().slice(0, 8)}`, manager.userId, ws],
    );
    const staff = await factory.createStaff(org, { owner: manager, label: 'census-staff' });
    for (let i = 0; i < 8; i++) {
      await factory.createStaff(org, { owner: manager, label: `census-extra-${i}` });
    }
    const vm = await factory.createVenueManager(org, { owner: manager, venueIds: [venue.id], permissions: 'production', label: 'census-vm' });
    let pipelineShiftId = '';
    for (let i = 0; i < 6; i++) {
      const start = new Date(Date.now() + (2 + i) * 86_400_000);
      const end = new Date(start.getTime() + 4 * 3_600_000);
      const [row] = await sql<{ shift_id: string }>(
        `WITH s AS (
           INSERT INTO ${businessTable(ws, 'shift')} (organisation_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by, workspace_id, status)
           VALUES ($1, $2, $3, $4, $5, 2, 1500, $6, $7, 'offered') RETURNING id),
         a AS (
           INSERT INTO ${businessTable(ws, 'shift_assignment')} (organisation_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period, workspace_id)
           SELECT $1, s.id, $8, 'offered', 1500, tstzrange($4, $5, '[)'), $7 FROM s RETURNING id, shift_id),
         o AS (
           INSERT INTO ${businessTable(ws, 'job_offer')} (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, estimated_pay_pence, created_by, workspace_id)
           SELECT $1, a.id, $8, 'pending', now(), now() + interval '1 day', 6000, $6, $7 FROM a RETURNING id)
         SELECT shift_id FROM a`,
        [org.id, venue.id, role!.id, start, end, manager.userId, ws, staff.profileId],
      );
      pipelineShiftId = row!.shift_id;
    }

    // ---- credentials as each real client holds them ---------------------------------------------------------------
    const staffTokens = await factory.loginTokens(staff); // staff_app, Bearer (Flutter / iOS)
    const vmTokens = await factory.loginTokens(vm); // venue_manager_app, Bearer
    const webLogin = await factory.loginRaw(manager, { applicationTarget: 'manager_web' });
    const setCookie = (webLogin.headers['set-cookie'] as unknown as string[]).find((c) => /^(__Host-)?crewflow_session=/.test(c))!;
    const cookiePair = setCookie.split(';')[0]!;

    type Cred = { kind: 'bearer'; token: string } | { kind: 'cookie'; cookie: string };
    const staffCred: Cred = { kind: 'bearer', token: staffTokens.accessToken };
    const vmCred: Cred = { kind: 'bearer', token: vmTokens.accessToken };
    const webCred: Cred = { kind: 'cookie', cookie: cookiePair };

    const scenarios: Array<{ name: string; screen: string; cred: Cred; path: string }> = [
      { name: 'staff GET /offers/mine?scope=current&limit=50', screen: 'staff home (Flutter/iOS), 30 s poll', cred: staffCred, path: '/rest/v1/offers/mine?scope=current&limit=50' },
      { name: 'staff GET /attendance/me/active', screen: 'staff home (Flutter/iOS), 30 s poll', cred: staffCred, path: '/rest/v1/attendance/me/active' },
      { name: 'staff GET /notifications/unread-count', screen: 'staff bell (Flutter/iOS), 60 s poll', cred: staffCred, path: '/rest/v1/notifications/unread-count' },
      { name: 'vm GET /shifts/sent?view=all&page=1&limit=50', screen: 'VM sent shifts (Flutter/iOS), 30 s poll', cred: vmCred, path: '/rest/v1/shifts/sent?view=all&page=1&limit=50' },
      { name: 'vm GET /auth/capabilities', screen: 'VM refresh (start/resume)', cred: vmCred, path: '/rest/v1/auth/capabilities' },
      { name: 'vm GET /notifications/unread-count', screen: 'VM bell, 60 s poll', cred: vmCred, path: '/rest/v1/notifications/unread-count' },
      { name: 'web GET /notifications/unread-count', screen: 'web bell, 60 s poll', cred: webCred, path: '/rest/v1/notifications/unread-count' },
      { name: 'web GET /auth/me', screen: 'web shell (start/visible)', cred: webCred, path: '/rest/v1/auth/me' },
      { name: 'web GET /auth/capabilities', screen: 'web shell (start)', cred: webCred, path: '/rest/v1/auth/capabilities' },
      { name: 'web GET /ai/availability', screen: 'web shell (visible)', cred: webCred, path: '/rest/v1/ai/availability' },
      { name: 'web GET /shifts/requests?page=1&limit=50', screen: 'web venue offers, 30 s poll', cred: webCred, path: '/rest/v1/shifts/requests?page=1&limit=50' },
      { name: 'web GET /shifts/:id/pipeline', screen: 'web offer pipeline, 15 s poll', cred: webCred, path: `/rest/v1/shifts/${pipelineShiftId}/pipeline` },
      { name: 'web GET /dashboard/summary', screen: 'web dashboard', cred: webCred, path: '/rest/v1/dashboard/summary' },
    ];

    async function once(cred: Cred, path: string) {
      let captured: RequestCompletePayload | undefined;
      const unsubscribe = subscribeToRequestMetrics((p) => {
        if (!captured) captured = p;
      });
      const in0 = wire.bytesIn;
      const out0 = wire.bytesOut;
      const bg0 = background.length;
      const req = request(app.getHttpServer()).get(path).set('x-crewflow-background', '1');
      const t0 = process.hrtime.bigint();
      const res = cred.kind === 'bearer' ? await req.set('Authorization', `Bearer ${cred.token}`) : await req.set('Cookie', [cred.cookie]);
      const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
      unsubscribe();
      await new Promise((r) => setTimeout(r, 30)); // late socket data of the last statement
      const stmts = captured ? byRequest.get(captured.requestId) ?? [] : [];
      const redisCommands = captured ? redisByRequest.get(captured.requestId) ?? [] : [];
      return {
        wallMs,
        redisCommands,
        status: res.status,
        responseBytes: Buffer.byteLength(res.text ?? ''),
        sqlCount: captured?.sqlCount ?? -1,
        transactionCount: captured?.transactionCount ?? -1,
        stmts,
        bytesIn: wire.bytesIn - in0,
        bytesOut: wire.bytesOut - out0,
        backgroundDuring: background.length - bg0,
      };
    }

    const results = [];
    await sql("SELECT 'census-marker-begin'");
    const capturedAtBegin = wire.statements;
    for (const s of scenarios) {
      await once(s.cred, s.path);
      await once(s.cred, s.path); // two warm-ups
      const samples = [];
      for (let i = 0; i < SAMPLES; i++) samples.push(await once(s.cred, s.path));
      const last = samples[samples.length - 1]!;
      const statements = last.stmts.map((st) => ({ class: classify(st.text), bytesIn: st.bytesIn, text: st.text.slice(0, 400) }));
      const byClass: Record<string, number> = {};
      for (const st of statements) byClass[st.class] = (byClass[st.class] ?? 0) + 1;
      results.push({
        name: s.name,
        screen: s.screen,
        status: last.status,
        wireStatements: median(samples.map((x) => x.stmts.length)),
        sqlCountApi: median(samples.map((x) => x.sqlCount)),
        transactionCount: median(samples.map((x) => x.transactionCount)),
        dbToApiBytes: median(samples.map((x) => x.bytesIn)),
        apiToDbBytes: median(samples.map((x) => x.bytesOut)),
        responseBytes: median(samples.map((x) => x.responseBytes)),
        backgroundStatementsDuring: samples.reduce((a, x) => a + x.backgroundDuring, 0),
        redisCommands: median(samples.map((x) => x.redisCommands.length)),
        redisCommandNames: last.redisCommands,
        wallMsMedian: Math.round(median(samples.map((x) => x.wallMs)) * 100) / 100,
        byClass,
        statements,
      });
    }

    const capturedInWindow = wire.statements - capturedAtBegin;
    await sql("SELECT 'census-marker-end'");
    const out = process.env.AUTH_CENSUS_OUT ?? `${process.cwd()}/../../.audit/auth-census/census-${CACHES_ON ? 'on' : 'off'}.json`;
    mkdirSync(out.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
    const switches = Object.fromEntries(CACHE_SWITCHES.map((k) => [k, switchOn(k)]));
    writeFileSync(out, JSON.stringify({ cachesOn: CACHES_ON, switches, samples: SAMPLES, capturedInWindow, backgroundTotal: background.length, redisBackground, results }, null, 2));
    for (const r of results) expect(r.status).toBe(200);
  });
});
