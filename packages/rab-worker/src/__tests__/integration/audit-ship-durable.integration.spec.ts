import { AUDIT_SHIP_OOM_REDIS_URL } from './helpers/audit-ship-env'; // FIRST: env is frozen when AppModule is imported
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { AuditEventQueueService } from '@rab/server/engine/core-modules/audit-events/audit-event-queue.service';
import { createSecurityAuditSink, SecurityAuditSink } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import { AuditAction, AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '@rab/server/engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { AUDIT_EVENT_QUEUE_NAME, auditEventJobId, auditPreAuthJobId } from '@rab/server/engine/worker-shared/audit-event.contract';
import { organisationIds } from '@rab/server/engine/worker-shared/maintenance-catalogue';
import { runAuditShipSweep } from '../../core/audit-ship/audit-ship-sweep';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Durable off-host audit shipping (perf/audit-ship-durable). Real PostgreSQL (FORCE RLS, the real migration's cursor and
 * SECURITY DEFINER functions), a REAL Redis driven into its memory limit (its own instance, TEST_REDIS_OOM_URL, never the
 * shared one), the real AppModule producer and the real sweep. Only the sink's WRITE is an in-memory stand-in.
 *
 *  D1 Redis refuses writes (OOM, noeviction): a security action still commits its audit_log row, its live publish is
 *     refused (no job), and after recovery the sweep ships it once, with the same auditLogId and reshipped: true.
 *  D2 a pre-sign-in failed login whose live job is lost (removed from the queue, as a Redis that lost it) is shipped by
 *     the sweep from core.login_history, with loginHistoryId equal to the row id and to the live job's id.
 *  D3 the sweep never re-ships what it already moved past (the cursor only moves forward).
 *  ABUSE: with no tenant context bound the runtime login sees zero audit_log rows and zero cursor rows, and cannot move
 *     the cursor directly (the deny policy and the guard).
 *
 * The cursor of the `stdout` sink is fast-forwarded to now() and its lag set to 0 by the cluster superuser (fixture
 * only; the guard lets a superuser through) so the suite ships only its own rows, and restored to 600 s afterwards.
 */
jest.setTimeout(180_000);
const DB_READY = integrationTestDatabaseReady();
const RUN = DB_READY && AUDIT_SHIP_OOM_REDIS_URL !== null;
const describeIfReady = RUN ? describe : describe.skip;
const PREFIX = 'CREWFLOW_SECURITY_AUDIT ';
const ZERO_ID = '00000000-0000-0000-0000-000000000000';

interface SinkEvent {
  type: string;
  process: string;
  organisationId: string | null;
  detail: Record<string, unknown>;
}

// A missing OOM Redis in CI is missing evidence, never a silent skip.
(process.env.CI && DB_READY ? it : it.skip)('CI provides the disposable OOM Redis (TEST_REDIS_OOM_URL) for this suite', () => {
  expect(AUDIT_SHIP_OOM_REDIS_URL).not.toBeNull();
});

describeIfReady('durable audit shipping: Redis refuses writes, the sweep ships from PostgreSQL (integration)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let admin: DataSource;
  let tenantContext: TenantContextService;
  let auditService: AuditService;
  let factory: TestIdentityFactory;
  let owner: TestIdentity;
  let ctx: AuthContext;
  let redis: Redis;
  let queue: Queue;
  const fillerKey = `audit-ship-oom-filler:${randomUUID()}`;
  const shipped: SinkEvent[] = [];
  let sink: SecurityAuditSink;

  const sweep = () =>
    runAuditShipSweep({
      sinkMode: 'stdout',
      sink,
      withTransaction: (fn) => dataSource.transaction((m) => fn(m)),
      organisationIds: () => organisationIds(dataSource),
      runForOrganisation: (org, fn) => runScopedForOrg(tenantContext, org, null, (m) => fn(m), { readOnly: true }),
      logger: { log: () => undefined, warn: () => undefined },
    });

  const enterOom = async () => {
    await redis.config('SET', 'maxmemory-policy', 'noeviction');
    await redis.set(fillerKey, 'x'.repeat(2 * 1024 * 1024));
    const used = Number(/used_memory:(\d+)/.exec(await redis.info('memory'))?.[1]);
    expect(used).toBeGreaterThan(2 * 1024 * 1024);
    await redis.config('SET', 'maxmemory', String(used - 1024 * 1024));
    await expect(redis.set(`audit-ship-oom-probe:${randomUUID()}`, '1')).rejects.toThrow(/OOM/);
  };
  const leaveOom = async () => {
    await redis.config('SET', 'maxmemory', '0');
    await redis.del(fillerKey); // only this suite's own key, never a flush
  };

  beforeAll(async () => {
    sink = createSecurityAuditSink(
      { mode: 'stdout', file: null, failure: 'refuse', production: false },
      { stdout: async (line) => void shipped.push(JSON.parse(line.slice(PREFIX.length)) as SinkEvent) },
    );
    redis = new Redis(AUDIT_SHIP_OOM_REDIS_URL!, { maxRetriesPerRequest: 1 });
    await leaveOom();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    auditService = moduleRef.get(AuditService);
    expect(moduleRef.get(AuditEventQueueService).enabled).toBe(true);
    queue = new Queue(AUDIT_EVENT_QUEUE_NAME, { connection: new Redis(AUDIT_SHIP_OOM_REDIS_URL!, { maxRetriesPerRequest: null }) });
    await queue.obliterate({ force: true });

    admin = createAdminDataSource();
    await admin.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource: admin, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    const org = await factory.createOrganisation('auditship');
    owner = await factory.createInternalManager(org, { permissions: 'production' });
    ctx = { ...(await factory.signedInContext(owner)), workspaceId: owner.workspaceId!, role: '' };

    // Fixture (cluster superuser): ship only this suite's rows, with no lag.
    await admin.query(`UPDATE core.audit_ship_cursor SET shipped_through_at = pg_catalog.now(), shipped_through_id = $1::uuid, lag_seconds = 0 WHERE sink = 'stdout'`, [ZERO_ID]);
  });

  afterAll(async () => {
    await leaveOom().catch(() => undefined);
    await admin?.query(`UPDATE core.audit_ship_cursor SET lag_seconds = 600 WHERE sink = 'stdout'`).catch(() => undefined);
    await queue?.obliterate({ force: true }).catch(() => undefined);
    await queue?.close();
    await redis?.quit();
    await app?.close();
    await admin?.destroy();
  });

  // Fail closed around every case: with no tenant context bound the runtime login sees no audit_log row and no cursor row.
  async function assertNoContextZeroRows(): Promise<void> {
    expect(await dataSource.query('SELECT id FROM core.audit_log')).toEqual([]);
    expect(await dataSource.query('SELECT sink FROM core.audit_ship_cursor')).toEqual([]);
  }
  beforeEach(assertNoContextZeroRows);
  afterEach(assertNoContextZeroRows);

  it('D1 Redis refuses writes: the row commits, its live publish is refused, and after recovery the sweep ships it once', async () => {
    const marker = `d1-${randomUUID()}`;
    await enterOom();
    try {
      await tenantContext.runInTenantContext(ctx, (m) => auditService.record(m, ctx, AuditAction.MFA_DISABLED, { entityType: 'user', entityId: ctx.userId, metadata: { marker } }));
    } finally {
      await leaveOom();
    }
    const [row] = await admin.query<Array<{ id: string }>>(`SELECT id FROM core.audit_log WHERE organisation_id = $1 AND metadata->>'marker' = $2`, [ctx.organisationId, marker]);
    expect(row).toBeDefined();
    expect(await queue.getJob(auditEventJobId(row!.id))).toBeUndefined(); // Redis refused the live copy

    const result = await sweep();
    expect(result.failed).toEqual([]);
    const copies = shipped.filter((e) => e.detail.auditLogId === row!.id);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ type: 'user.mfa_disabled', process: 'worker', organisationId: ctx.organisationId, detail: { auditLogId: row!.id, reshipped: true } });

    // D3: the cursor moved past it; a second run ships nothing again.
    await sweep();
    expect(shipped.filter((e) => e.detail.auditLogId === row!.id)).toHaveLength(1);
  });

  it('D2 a pre-sign-in failed login whose live job was lost is shipped from core.login_history with the same id', async () => {
    const email = `nobody-${randomUUID()}@example.test`;
    expect((await factory.loginRaw(owner, { email, password: `Wrong-${randomUUID()}` })).status).toBe(401);
    const [row] = await admin.query<Array<{ id: string; organisation_id: string | null; success: boolean }>>(
      `SELECT id, organisation_id, success FROM core.login_history WHERE lower(email) = lower($1)`,
      [email],
    );
    expect(row).toMatchObject({ organisation_id: null, success: false });
    // The live job carries the row id (the dedupe key). Lose it, as a Redis that lost it would.
    const deadline = Date.now() + 10_000;
    let job = await queue.getJob(auditPreAuthJobId(row!.id));
    while (!job && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      job = await queue.getJob(auditPreAuthJobId(row!.id));
    }
    expect(job?.data).toMatchObject({ loginHistoryId: row!.id });
    await job!.remove();

    const result = await sweep();
    expect(result.failed).toEqual([]);
    const copies = shipped.filter((e) => e.detail.loginHistoryId === row!.id);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ type: 'auth.login_failed', process: 'worker', organisationId: null, detail: { reason: 'invalid_credentials', reshipped: true } });
    expect(JSON.stringify(copies[0])).not.toContain(email); // masked, as the live copy is

    await sweep();
    expect(shipped.filter((e) => e.detail.loginHistoryId === row!.id)).toHaveLength(1);
  });

  it('ABUSE: the runtime login cannot move the cursor directly (deny policy: zero rows; guard: TRUNCATE and INSERT refused)', async () => {
    const snapshot = () => admin.query(`SELECT sink, stream, shipped_through_at, shipped_through_id, lag_seconds FROM core.audit_ship_cursor ORDER BY sink, stream`);
    const before = await snapshot();
    expect(before).toHaveLength(4);
    // TypeORM returns [rows, rowCount] for UPDATE / DELETE.
    const updated = (await dataSource.query(`UPDATE core.audit_ship_cursor SET shipped_through_at = pg_catalog.now() + interval '1 day'`)) as [unknown[], number];
    expect(updated[1]).toBe(0);
    const deleted = (await dataSource.query(`DELETE FROM core.audit_ship_cursor`)) as [unknown[], number];
    expect(deleted[1]).toBe(0);
    await expect(
      dataSource.query(`INSERT INTO core.audit_ship_cursor (sink, stream, shipped_through_at, shipped_through_id) VALUES ('stdout', 'audit_row', pg_catalog.now() + interval '1 day', $1::uuid)`, [ZERO_ID]),
    ).rejects.toMatchObject({ code: '42501' }); // the BEFORE ROW guard fires before any unique-key check
    // TRUNCATE ignores RLS; the owner-owned guard trigger refuses it for every non-owner, non-superuser role.
    await expect(dataSource.query(`TRUNCATE core.audit_ship_cursor`)).rejects.toMatchObject({ code: '42501' });
    // The advance function is the only way to move it, and it is forward-only and horizon-capped.
    const [{ moved }] = (await dataSource.query(`SELECT core.audit_ship_cursor_advance('stdout', 'audit_row', pg_catalog.now() + interval '1 day', $1::uuid) AS moved`, [ZERO_ID])) as Array<{ moved: boolean }>;
    expect(moved).toBe(false);
    expect(await snapshot()).toEqual(before);
  });
});
