import { AUDIT_SHIP_OOM_REDIS_URL } from './helpers/audit-ship-env'; // FIRST: env is frozen when AppModule is imported
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { integrationTestDatabase, integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1 } from '@rab/server/database/typeorm/core/audit-ship-outbox-sql';
import { AuditEventQueueService } from '@rab/server/engine/core-modules/audit-events/audit-event-queue.service';
import { createSecurityAuditSink, SecurityAuditSink } from '@rab/server/engine/core-modules/audit-sink/security-audit-sink';
import { AuditAction, AuditService } from '@rab/server/engine/core-modules/audit/audit.service';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { AuthContext } from '@rab/server/engine/core-modules/tenant/auth-context.interface';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { AUDIT_EVENT_QUEUE_NAME, auditEventJobId, auditPreAuthJobId } from '@rab/server/engine/worker-shared/audit-event.contract';
import { ackPending, Queryable, readPendingStatus } from '../../core/audit-ship/audit-ship-outbox-calls';
import { AuditShipSweepDeps, AuditShipSweeper, auditShipStatusAlerts, runAuditShipSweep } from '../../core/audit-ship/audit-ship-sweep';
import { runScopedForOrg } from '../../core/database/scoped-job';
import { readAuditRowForShipping, shipAuditEventJob, shipPreAuthEventJob } from '../../queues/rab-audit-events/audit-event.handler';
import { runDailyRetentionCycle } from '../../queues/rab-maintenance/daily-retention.job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * #432 durable off-host audit shipping as a TRANSACTIONAL OUTBOX (SQL-REVIEW §85.9, O1-O8): the Worker half of the approved
 * test plan (the database half, T1-T4, T6-T13, T21-T24, is rab-server's audit-ship-outbox.integration.spec.ts). Real
 * PostgreSQL (FORCE RLS, the real migration's pending table, triggers and SECURITY DEFINER functions, the real runtime login
 * crewflow_owner), a REAL Redis driven into its memory limit (its own instance, TEST_REDIS_OOM_URL, never the shared one),
 * the real AppModule producer, the real sweep, the real live handlers and the real sink (only its WRITE is a capture).
 *
 *  D1  Redis refuses writes (OOM, noeviction): a security action still commits its audit_log row AND its pending row; the
 *      live publish is refused; the sweep ships it once (same auditLogId, reshipped: true) and acks it.
 *  D2  a pre-sign-in failed login whose live job is lost is shipped from the outbox with loginHistoryId = the row id.
 *  T5  every audited write path enqueues: AuditService.record (ORM), raw SQL under the tenant context, a failed login
 *      (the API's real login route); a frozen not-shipped action does not; an unknown action does (O1 (a), fail closed).
 *  T14 two concurrent sweeps over 1000 pending rows: every row shipped exactly once, all acked.
 *  T15 the sink fails mid-batch (policy refuse): the batch rolls back, every row stays pending; after recovery all ship.
 *  T16 the claim backend is terminated (pg_terminate_backend, found in pg_stat_activity) while the sink blocks: its locks
 *      go with it, every row stays pending, and a fresh sweep ships them.
 *  T17 the live copy acks after an accepted emit (audit_row by auditLogId, login_failed by loginHistoryId); a sink that
 *      did not accept the event acks nothing.
 *  T18 a live ack while a sweep holds the row returns 0 at once (SKIP LOCKED, no wait); the sweep ships and acks it.
 *  T19 poison rows (audit row gone, login_history row gone) are deferred with a counted attempt, never deleted, and the
 *      status ALERT reports them.
 *  T20 out-of-order commits: a transaction that started first but commits last is still shipped (no cursor to skip it).
 *  T11 (Worker) the sweeper's status check raises the 2 h ALERT for a pending row it cannot ship.
 *  T12 (Worker) sink `none`: the sweeper does nothing; the daily retention job's audit-ship-unshipped step purges rows
 *      pending over 24 h, younger rows stay, core.audit_log unchanged.
 *  ABUSE around every case: with no tenant context the runtime login sees zero audit_log rows and zero pending rows.
 *
 * Fixtures (the cluster superuser, which bypasses RLS and the pending table's guard; fixtures only): pending rows other
 * suites left in this shared database (sink `none` there, nobody consumes them) are cleared before each case, so a sweep
 * here ships only this suite's rows; poison rows are inserted directly; `enqueued_at` is aged directly.
 */
jest.setTimeout(180_000);
const DB_READY = integrationTestDatabaseReady();
const RUN = DB_READY && AUDIT_SHIP_OOM_REDIS_URL !== null;
const describeIfReady = RUN ? describe : describe.skip;
const PREFIX = 'CREWFLOW_SECURITY_AUDIT ';
const SHIPPED_ACTION = 'user.mfa_disabled';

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

const parse = (line: string) => JSON.parse(line.slice(PREFIX.length)) as SinkEvent;

/** The real stdout sink (policy refuse) writing into `capture`. */
const capturingSink = (capture: SinkEvent[]) =>
  createSecurityAuditSink({ mode: 'stdout', file: null, failure: 'refuse', production: false }, { stdout: async (line) => void capture.push(parse(line)) });

/** The real stdout sink under policy `log` whose write always fails: emit resolves "not accepted". */
const notAcceptingSink = () =>
  createSecurityAuditSink(
    { mode: 'stdout', file: null, failure: 'log', production: false },
    {
      stdout: async () => {
        throw new Error('collector down');
      },
      log: () => undefined,
    },
  );

/** A sink whose first write waits until released (the sweep's claim keeps its row locks meanwhile). */
function blockingSink(capture: SinkEvent[]): { sink: SecurityAuditSink; entered: Promise<void>; release: () => void } {
  let signal: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => (signal = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  let first = true;
  const sink = createSecurityAuditSink(
    { mode: 'stdout', file: null, failure: 'refuse', production: false },
    {
      stdout: async (line) => {
        if (first) {
          first = false;
          signal();
          await gate;
        }
        capture.push(parse(line));
      },
    },
  );
  return { sink, entered, release: () => release() };
}

/** withTransaction on one dedicated runtime-login connection (T16 terminates its backend). */
function pgTransaction(client: Client): AuditShipSweepDeps['withTransaction'] {
  return async <T>(fn: (q: Queryable) => Promise<T>): Promise<T> => {
    await client.query('BEGIN');
    try {
      const result = await fn({ query: async <R>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as R });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };
}

const byRowId = (x: { row_id: string }, y: { row_id: string }) => (x.row_id < y.row_id ? -1 : x.row_id > y.row_id ? 1 : 0);

describeIfReady('#432 durable audit shipping: the outbox sweep and the live acks (integration)', () => {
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
  const warns: string[] = [];
  const sink = capturingSink(shipped);

  const logger = { log: () => undefined, warn: (message: string) => void warns.push(message) };
  const deps = (over: Partial<AuditShipSweepDeps> = {}): AuditShipSweepDeps => ({
    sinkMode: 'stdout',
    sink,
    withTransaction: (fn) => dataSource.transaction((m) => fn(m)),
    runForOrganisation: (org, fn) => runScopedForOrg(tenantContext, org, null, (m) => fn(m), { readOnly: true }),
    logger,
    minAgeSeconds: 0,
    ...over,
  });
  const sweep = (over: Partial<AuditShipSweepDeps> = {}) => runAuditShipSweep(deps(over));
  const copiesOf = (key: 'auditLogId' | 'loginHistoryId', id: string, from: SinkEvent[] = shipped) => from.filter((e) => e.detail[key] === id);

  const pendingOf = (ids: string[]) =>
    admin.query<Array<{ row_id: string; stream: string; attempts: number; last_failure: string | null }>>(
      `SELECT row_id::text AS row_id, stream, attempts, last_failure FROM core.audit_ship_pending WHERE row_id = ANY ($1::uuid[]) ORDER BY row_id`,
      [ids],
    );
  const clearPending = () => admin.query('DELETE FROM core.audit_ship_pending'); // fixture (superuser)
  const insertAudit = async (n: number): Promise<string[]> =>
    (
      await admin.query<Array<{ id: string }>>(
        `INSERT INTO core.audit_log (organisation_id, action, metadata) SELECT $1, $2, '{}'::jsonb FROM generate_series(1, $3) RETURNING id::text AS id`,
        [ctx.organisationId, SHIPPED_ACTION, n],
      )
    ).map((r) => r.id);
  const insertLoginFailure = async (): Promise<string> => {
    const id = randomUUID();
    await admin.query(`INSERT INTO core.login_history (id, organisation_id, email, success, provider) VALUES ($1, NULL, $2, false, 'password')`, [id, `lf-${id}@example.test`]);
    return id;
  };
  const ageEnqueued = (ids: string[], interval: string) =>
    admin.query(`UPDATE core.audit_ship_pending SET enqueued_at = pg_catalog.now() - $2::interval WHERE row_id = ANY ($1::uuid[])`, [ids, interval]);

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
  });

  afterAll(async () => {
    await leaveOom().catch(() => undefined);
    await queue?.obliterate({ force: true }).catch(() => undefined);
    await queue?.close();
    await redis?.quit();
    await app?.close();
    await admin?.destroy();
  });

  // Fail closed around every case: with no tenant context bound the runtime login sees no audit_log row and no pending row.
  async function assertNoContextZeroRows(): Promise<void> {
    expect(await dataSource.query('SELECT id FROM core.audit_log')).toEqual([]);
    expect(await dataSource.query('SELECT row_id FROM core.audit_ship_pending')).toEqual([]);
  }
  beforeEach(async () => {
    await assertNoContextZeroRows();
    await clearPending();
    warns.length = 0;
  });
  // Evidence for the review (ci-worker uploads no per-test JSON): the id of every case that ran (pass or fail; the suite verdict says which), printed once.
  const completed: string[] = [];
  afterEach(async () => {
    await assertNoContextZeroRows();
    completed.push(String(expect.getState().currentTestName ?? '').replace(/^.*\(integration\) /, '').split(' ')[0]!);
  });
  afterAll(() => console.log(`#432 audit-ship durable cases run: ${completed.join(', ')}`)); // eslint-disable-line no-console

  it('D1 Redis refuses writes: the row and its pending row commit, the live publish is refused, the sweep ships it once and acks it', async () => {
    const marker = `d1-${randomUUID()}`;
    await enterOom();
    try {
      await tenantContext.runInTenantContext(ctx, (m) => auditService.record(m, ctx, AuditAction.MFA_DISABLED, { entityType: 'user', entityId: ctx.userId, metadata: { marker } }));
    } finally {
      await leaveOom();
    }
    const [row] = await admin.query<Array<{ id: string }>>(`SELECT id::text AS id FROM core.audit_log WHERE organisation_id = $1 AND metadata->>'marker' = $2`, [ctx.organisationId, marker]);
    expect(row).toBeDefined();
    const id = row!.id;
    expect(await queue.getJob(auditEventJobId(id))).toBeUndefined(); // Redis refused the live copy
    expect(await pendingOf([id])).toEqual([{ row_id: id, stream: 'audit_row', attempts: 0, last_failure: null }]);

    const result = await sweep();
    expect(result.failed).toEqual([]);
    const copies = copiesOf('auditLogId', id);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ type: SHIPPED_ACTION, process: 'worker', organisationId: ctx.organisationId, detail: { auditLogId: id, reshipped: true } });
    expect(await pendingOf([id])).toEqual([]); // acked in the claim's own transaction

    await sweep();
    expect(copiesOf('auditLogId', id)).toHaveLength(1);
  });

  it('D2 a pre-sign-in failed login whose live job was lost is shipped from the outbox with the same id', async () => {
    const email = `nobody-${randomUUID()}@example.test`;
    expect((await factory.loginRaw(owner, { email, password: `Wrong-${randomUUID()}` })).status).toBe(401);
    const [row] = await admin.query<Array<{ id: string; organisation_id: string | null; success: boolean }>>(
      `SELECT id::text AS id, organisation_id, success FROM core.login_history WHERE lower(email) = lower($1)`,
      [email],
    );
    expect(row).toMatchObject({ organisation_id: null, success: false });
    const id = row!.id;
    expect(await pendingOf([id])).toMatchObject([{ row_id: id, stream: 'login_failed', attempts: 0 }]);
    // The live job carries the row id (the dedupe key). Lose it, as a Redis that lost it would.
    const deadline = Date.now() + 10_000;
    let job = await queue.getJob(auditPreAuthJobId(id));
    while (!job && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      job = await queue.getJob(auditPreAuthJobId(id));
    }
    expect(job?.data).toMatchObject({ loginHistoryId: id });
    await job!.remove();

    const result = await sweep();
    expect(result.failed).toEqual([]);
    const copies = copiesOf('loginHistoryId', id);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ type: 'auth.login_failed', process: 'worker', organisationId: null, detail: { reason: 'invalid_credentials', reshipped: true } });
    expect(JSON.stringify(copies[0])).not.toContain(email); // masked, as the live copy is
    expect(await pendingOf([id])).toEqual([]);

    await sweep();
    expect(copiesOf('loginHistoryId', id)).toHaveLength(1);
  });

  it('T5 every write path enqueues: AuditService.record, raw SQL under the tenant context, the login route; a frozen action does not, an unknown one does', async () => {
    const marker = `t5-${randomUUID()}`;
    await tenantContext.runInTenantContext(ctx, (m) => auditService.record(m, ctx, AuditAction.MFA_DISABLED, { entityType: 'user', entityId: ctx.userId, metadata: { marker } }));
    const [ormRow] = await admin.query<Array<{ id: string }>>(`SELECT id::text AS id FROM core.audit_log WHERE metadata->>'marker' = $1`, [marker]);
    const orm = ormRow!.id;
    const raw = (action: string) =>
      tenantContext.runInTenantContext(ctx, async (m) => {
        const inserted = (await m.query(`INSERT INTO core.audit_log (organisation_id, action, metadata) VALUES ($1, $2, '{}'::jsonb) RETURNING id::text AS id`, [ctx.organisationId, action])) as Array<{ id: string }>;
        return inserted[0]!.id;
      });
    const rawShipped = await raw(SHIPPED_ACTION);
    const frozen = await raw(AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1[0]!);
    const unknown = await raw('test.unclassified_action');
    const email = `t5-${randomUUID()}@example.test`;
    expect((await factory.loginRaw(owner, { email, password: `Wrong-${randomUUID()}` })).status).toBe(401);
    const [loginRow] = await admin.query<Array<{ id: string }>>(`SELECT id::text AS id FROM core.login_history WHERE lower(email) = lower($1)`, [email]);
    const login = loginRow!.id;

    const pending = await pendingOf([orm, rawShipped, frozen, unknown, login]);
    expect(pending.map((p) => `${p.row_id}|${p.stream}`).sort()).toEqual([`${orm}|audit_row`, `${rawShipped}|audit_row`, `${unknown}|audit_row`, `${login}|login_failed`].sort());
    // The sweep ships the three shipped events and acks the unknown action without an emit (not in the shipped catalogue).
    expect((await sweep()).failed).toEqual([]);
    expect(copiesOf('auditLogId', orm)).toHaveLength(1);
    expect(copiesOf('auditLogId', rawShipped)).toHaveLength(1);
    expect(copiesOf('loginHistoryId', login)).toHaveLength(1);
    expect(copiesOf('auditLogId', unknown)).toEqual([]);
    expect(await pendingOf([orm, rawShipped, unknown, login])).toEqual([]);
  });

  it('T14 two concurrent sweeps over 1000 pending rows: every row shipped exactly once, all acked', async () => {
    const ids = await insertAudit(1000);
    const capture: SinkEvent[] = [];
    const shared = capturingSink(capture);
    const [a, b] = await Promise.all([sweep({ sink: shared, batchSize: 100 }), sweep({ sink: shared, batchSize: 100 })]);
    expect([...a.failed, ...b.failed]).toEqual([]);
    expect(a.emitted + b.emitted).toBeGreaterThan(0);
    // A stream closes when a claim comes back short, which SKIP LOCKED can cause under contention: drain whatever is left.
    for (let i = 0; i < 5 && (await pendingOf(ids)).length > 0; i++) await sweep({ sink: shared, batchSize: 500 });
    expect(await pendingOf(ids)).toEqual([]);
    const counts = new Map<string, number>();
    for (const e of capture) counts.set(String(e.detail.auditLogId), (counts.get(String(e.detail.auditLogId)) ?? 0) + 1);
    expect(ids.filter((id) => counts.get(id) !== 1)).toEqual([]);
  });

  it('T15 the sink fails mid-batch: the batch rolls back, every row stays pending; after recovery every row ships and is acked', async () => {
    const ids = await insertAudit(10);
    const capture: SinkEvent[] = [];
    let writes = 0;
    // Policy refuse: the 5th write throws AuditSinkError and the batch transaction rolls back.
    const failing = createSecurityAuditSink(
      { mode: 'stdout', file: null, failure: 'refuse', production: false },
      {
        stdout: async (line) => {
          writes += 1;
          if (writes === 5) throw new Error('collector down');
          capture.push(parse(line));
        },
      },
    );
    const down = await sweep({ sink: failing, batchSize: 50 });
    expect(down.failed).toContain('audit_row');
    expect(down.acked).toBe(0);
    expect(capture).toHaveLength(4); // written before the failure: at-least-once, a duplicate carries the same id
    const kept = await pendingOf(ids);
    expect(kept.map((p) => p.row_id)).toEqual([...ids].sort());
    expect(kept.every((p) => p.attempts === 0)).toBe(true); // a sink outage is not a poison row

    const up = await sweep({ batchSize: 50 });
    expect(up.failed).toEqual([]);
    expect(await pendingOf(ids)).toEqual([]);
    for (const id of ids) expect(copiesOf('auditLogId', id)).toHaveLength(1);
  });

  it('T16 the claim backend is terminated while the sink blocks: its locks go, every row stays pending, a fresh sweep ships them', async () => {
    const ids = await insertAudit(3);
    const capture: SinkEvent[] = [];
    const blocked = blockingSink(capture);
    const claimClient = new Client({ connectionString: integrationTestDatabase().appUrl });
    claimClient.on('error', () => undefined); // its backend is terminated on purpose
    await claimClient.connect();
    try {
      const pid = Number((await claimClient.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid);
      const running = sweep({ sink: blocked.sink, withTransaction: pgTransaction(claimClient) });
      await blocked.entered;
      const holders = await admin.query<Array<{ pid: number }>>(
        `SELECT pid FROM pg_catalog.pg_stat_activity WHERE state = 'idle in transaction' AND query LIKE '%audit_ship_pending_claim_audit_rows%'`,
      );
      expect(holders.map((h) => Number(h.pid))).toContain(pid);
      expect(await admin.query(`SELECT pg_catalog.pg_terminate_backend($1) AS ok`, [pid])).toEqual([{ ok: true }]);
      for (let i = 0; i < 100 && (await admin.query(`SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1`, [pid])).length > 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      blocked.release();
      const result = await running;
      expect(result.failed).toContain('audit_row');
      expect(result.acked).toBe(0);
    } finally {
      await claimClient.end().catch(() => undefined);
    }
    expect((await pendingOf(ids)).map((p) => p.row_id)).toEqual([...ids].sort());

    const fresh = await sweep();
    expect(fresh.failed).toEqual([]);
    expect(await pendingOf(ids)).toEqual([]);
    for (const id of ids) expect(copiesOf('auditLogId', id)).toHaveLength(1);
  });

  it('T17 the live copy acks after an accepted emit (by auditLogId / loginHistoryId); a sink that did not accept acks nothing', async () => {
    const [accepted, notAccepted] = await insertAudit(2);
    const loginId = await insertLoginFailure();
    const ack = (stream: 'audit_row' | 'login_failed', rowId: string) => ackPending(dataSource, stream, [rowId]);
    const readRow = (organisationId: string, auditLogId: string) =>
      readAuditRowForShipping((org, fn) => runScopedForOrg(tenantContext, org, null, (m) => fn(m)), organisationId, auditLogId);
    const live: SinkEvent[] = [];
    const liveSink = capturingSink(live);

    expect(await shipAuditEventJob({ data: { organisationId: ctx.organisationId, auditLogId: accepted! } }, { readRow, sink: liveSink, processLabel: 'worker', ack, logger })).toEqual({
      outcome: 'shipped',
    });
    expect(copiesOf('auditLogId', accepted!, live)).toHaveLength(1);
    expect(await pendingOf([accepted!])).toEqual([]);

    expect(
      await shipAuditEventJob({ data: { organisationId: ctx.organisationId, auditLogId: notAccepted! } }, { readRow, sink: notAcceptingSink(), processLabel: 'worker', ack, logger }),
    ).toEqual({ outcome: 'shipped' });
    expect(await pendingOf([notAccepted!])).toHaveLength(1); // not accepted: kept for the sweep

    const preAuth = { v: 1, reason: 'invalid_credentials', provider: 'password', email: 'l***@example.test', at: Date.now(), loginHistoryId: loginId };
    expect(await shipPreAuthEventJob({ data: preAuth }, { sink: liveSink, ack, logger })).toEqual({ outcome: 'shipped' });
    expect(copiesOf('loginHistoryId', loginId, live)).toHaveLength(1);
    expect(await pendingOf([loginId])).toEqual([]);
    expect(warns).toEqual([]);
  });

  it('T18 a live ack while a sweep holds the row returns 0 at once (no wait); the sweep ships it and acks it', async () => {
    const [id] = await insertAudit(1);
    const capture: SinkEvent[] = [];
    const blocked = blockingSink(capture);
    const running = sweep({ sink: blocked.sink });
    await blocked.entered; // the sweep's claim holds the row lock now
    const started = Date.now();
    expect(await ackPending(dataSource, 'audit_row', [id!])).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await pendingOf([id!])).toHaveLength(1);
    blocked.release();
    const result = await running;
    expect(result.failed).toEqual([]);
    expect(copiesOf('auditLogId', id!, capture)).toHaveLength(1);
    expect(await pendingOf([id!])).toEqual([]);
  });

  it('T19 poison rows (audit row gone, login_history row gone) are deferred with a counted attempt, never deleted, and alerted', async () => {
    const goneAudit = randomUUID();
    const goneLogin = randomUUID();
    // Fixture: pending rows whose source rows do not exist.
    await admin.query(
      `INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at)
       VALUES ('audit_row', $1, $2, $3, pg_catalog.now()), ('login_failed', $4, NULL, 'auth.login_failed', pg_catalog.now())`,
      [goneAudit, ctx.organisationId, SHIPPED_ACTION, goneLogin],
    );
    const [healthy] = await insertAudit(1);
    try {
      const first = await sweep();
      expect(first.failed).toEqual([]);
      expect(first.deferred).toBe(2);
      expect(await pendingOf([goneAudit, goneLogin])).toEqual(
        [
          { row_id: goneAudit, stream: 'audit_row', attempts: 1, last_failure: 'row_not_found' },
          { row_id: goneLogin, stream: 'login_failed', attempts: 1, last_failure: 'source_missing' },
        ].sort(byRowId),
      );
      expect(await pendingOf([healthy!])).toEqual([]); // a healthy row is not held back by the poison ones
      expect(copiesOf('auditLogId', healthy!)).toHaveLength(1);
      await sweep();
      expect((await pendingOf([goneAudit, goneLogin])).map((p) => p.attempts)).toEqual([2, 2]);
      const alerts = auditShipStatusAlerts(await dataSource.transaction((m) => readPendingStatus(m)));
      expect(alerts.filter((a) => /cannot be shipped \(deferred/.test(a))).toHaveLength(2);
    } finally {
      await clearPending();
    }
  });

  it('T20 out-of-order commits: a transaction that started first but commits last is still shipped', async () => {
    const early = admin.createQueryRunner();
    await early.connect();
    let earlyId = '';
    let lateId = '';
    try {
      await early.startTransaction();
      const inserted = (await early.query(`INSERT INTO core.audit_log (organisation_id, action, metadata) VALUES ($1, $2, '{}'::jsonb) RETURNING id::text AS id`, [
        ctx.organisationId,
        SHIPPED_ACTION,
      ])) as Array<{ id: string }>;
      earlyId = inserted[0]!.id;
      await new Promise((r) => setTimeout(r, 50));
      lateId = (await insertAudit(1))[0]!; // starts later, commits first
      expect((await sweep()).failed).toEqual([]);
      expect(copiesOf('auditLogId', lateId)).toHaveLength(1);
      expect(copiesOf('auditLogId', earlyId)).toEqual([]); // not committed yet: invisible, never skipped
      await early.commitTransaction();
    } finally {
      if (early.isTransactionActive) await early.rollbackTransaction();
      await early.release();
    }
    const [order] = await admin.query<Array<{ early_first: boolean }>>(
      `SELECT (SELECT created_at FROM core.audit_log WHERE id = $1) < (SELECT created_at FROM core.audit_log WHERE id = $2) AS early_first`,
      [earlyId, lateId],
    );
    expect(order).toEqual({ early_first: true }); // the inversion a created_at cursor would have skipped
    expect((await sweep()).failed).toEqual([]);
    expect(copiesOf('auditLogId', earlyId)).toHaveLength(1);
    expect(copiesOf('auditLogId', lateId)).toHaveLength(1);
    expect(await pendingOf([earlyId, lateId])).toEqual([]);
  });

  it('T11 (Worker) the sweeper raises the 2 h ALERT for a pending row it cannot ship', async () => {
    const [id] = await insertAudit(1);
    await ageEnqueued([id!], '3 hours'); // fixture
    try {
      const sweeper = new AuditShipSweeper(deps({ sink: notAcceptingSink() }));
      await sweeper.tick();
      await sweeper.stop();
      expect(await pendingOf([id!])).toHaveLength(1);
      expect(warns.some((w) => /^ALERT audit ship \(audit_row\): the oldest pending security event is \d+ s old \(over 7200 s\)/.test(w))).toBe(true);
    } finally {
      await clearPending();
    }
  });

  it('T12 (Worker) sink none: the sweeper does nothing; the daily retention step purges over 24 h, keeps under 24 h, core.audit_log unchanged', async () => {
    const [old, young] = await insertAudit(2);
    await ageEnqueued([old!], '25 hours');
    await ageEnqueued([young!], '23 hours');
    const none = createSecurityAuditSink({ mode: 'none', file: null, failure: 'refuse', production: false });
    try {
      const sweeper = new AuditShipSweeper(deps({ sinkMode: 'none', sink: none }));
      expect(await sweeper.tick()).toBeNull();
      await sweeper.stop();
      expect(await pendingOf([old!, young!])).toHaveLength(2);
      // The daily job with only this step on (the other steps are seams; their own suites cover them).
      const result = await runDailyRetentionCycle(
        {
          runtimeDataSource: dataSource,
          lockDataSource: dataSource,
          tenantContext: tenantContext as never,
          runTokenCleanup: (async () => ({ refreshTokensDeleted: 0, passwordResetTokensDeleted: 0, oauthTransactionsDeleted: 0, batches: 0, capHit: false, steps: [] })) as never,
          runOutboxRetention: (async () => ({ ran: false, skipped: 'disabled', rows: {}, scopes: 0, truncated: 0 })) as never,
        },
        {
          batchPauseMs: 0,
          outbox: { enabled: false, mode: 'report', days: { email_outbox: 30, push_delivery: 30, realtime_event: 7, worker_event: 30 }, batchSize: 1000, maxBatchesPerScope: 1 },
          aiMode: 'off',
          auditShipPurge: true,
        },
      );
      expect(result.steps.find((s) => s.step === 'audit-ship-unshipped')).toEqual({ step: 'audit-ship-unshipped', status: 'ran', mode: 'purge', rows: { audit_ship_pending: 1 }, batches: 1, capped: false });
      expect((await pendingOf([old!, young!])).map((p) => p.row_id)).toEqual([young]);
      const kept = await admin.query<Array<{ id: string }>>(`SELECT id::text AS id FROM core.audit_log WHERE id = ANY ($1::uuid[]) ORDER BY id`, [[old, young]]);
      expect(kept.map((r) => r.id)).toEqual([old!, young!].sort());
    } finally {
      await clearPending();
    }
  });
});
