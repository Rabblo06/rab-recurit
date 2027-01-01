import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AppModule } from '@rab/server/app.module';
import { PasswordHashingService } from '@rab/server/engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '@rab/server/engine/core-modules/tenant/tenant-context.service';
import { AiRetentionService } from '@rab/server/modules/ai/services/ai-retention.service';
import { Organisation } from '@rab/server/modules/identity/entities/index';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import {
  DAILY_RETENTION_TARGETS,
  DailyRetentionConfig,
  isNeverDeleteTable,
  reportDailyRetentionResult,
  runDailyRetentionCycle,
} from '../../queues/rab-maintenance/daily-retention.job';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Idle-quiet E — the ONE daily retention job against real PostgreSQL (RLS on, runtime login for every product call,
 * superuser admin connection only for back-dated fixtures and catalog reads).
 *
 *  - each data type is deleted after its window and kept before it (tokens: 181 d; terminal email: the configured period);
 *  - batches are respected (batch size × cap per scope, the pause between batches);
 *  - with no tenant context bound, every tenant-scoped purge function deletes nothing;
 *  - the never-delete proof on the live catalog: every allow-listed function deletes only from allow-listed tables, the
 *    ON DELETE CASCADE closure of the target tables stays inside the allow-list, no SET NULL / SET DEFAULT and no DELETE
 *    trigger reaches a protected table (audit_log, attendance, payroll, ...), and a full run leaves the audit trail alone.
 *
 * AI conversation windows are proven by rab-server's ai-retention.integration.spec.ts (same AiRetentionService); here the AI
 * step runs in report mode through the real service to prove the wiring deletes nothing.
 */
jest.setTimeout(120_000);

// Review 3c: never skipped. The gate validates the TEST database pair and THROWS when it is missing or invalid (it never
// returns false), so this file either runs against a real database or fails; there is no describe.skip path.
integrationTestDatabaseReady();

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
// A function body without its SQL comments (line comments and block comments).
const sqlCode = (body: string) => body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

describe('daily retention job (idle-quiet E)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let aiRetention: AiRetentionService;
  let factory: TestIdentityFactory;
  let org: Organisation;
  let owner: TestIdentity;
  let staff: TestIdentity;

  const config = (over: Partial<DailyRetentionConfig> = {}, outbox: Partial<DailyRetentionConfig['outbox']> = {}): DailyRetentionConfig => ({
    batchPauseMs: 0,
    aiMode: 'off',
    ...over,
    outbox: {
      enabled: true,
      mode: 'purge',
      days: { email_outbox: 30, push_delivery: 30, realtime_event: 7, worker_event: 30 },
      batchSize: 1000,
      maxBatchesPerScope: 20,
      ...outbox,
    },
  });
  const quietLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    aiRetention = moduleRef.get(AiRetentionService, { strict: false });
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    org = await factory.createOrganisation('retention-e');
    owner = await factory.createInternalManager(org);
    staff = await factory.createStaff(org, { owner });
    // The token function is table-wide (system scope), exactly as in production: drain rows other suites left past the
    // boundary so the counts below reflect this file's fixtures.
    await adminDataSource.query(`SELECT * FROM core.worker_cleanup_auth_tokens($1)`, [100000]);
  });

  afterAll(async () => {
    await adminDataSource?.destroy();
    await app?.close();
  });

  // ------------------------------------------------------------------------------------------- fixtures (superuser)

  async function email(status: 'SENT' | 'PENDING', terminalDaysAgo: number | null): Promise<string> {
    const id = randomUUID();
    const t = terminalDaysAgo === null ? null : ago(terminalDaysAgo);
    await adminDataSource.query(
      `INSERT INTO core.email_outbox (id, organisation_id, job_type, status, recipient_email, rendered_subject, rendered_html, rendered_text,
                                      sent_at, created_at, updated_at)
       VALUES ($1, $2, 'NOTIFICATION', $3, 'retention-e@example.test', 'Subject', '<p>body</p>', 'body',
               CASE WHEN $3 = 'SENT' THEN $4::timestamptz END,
               coalesce($4::timestamptz, now() - interval '400 days'), coalesce($4::timestamptz, now() - interval '400 days'))`,
      [id, org.id, status, t],
    );
    return id;
  }
  const exists = async (table: string, id: string) => (await adminDataSource.query(`SELECT 1 FROM core.${table} WHERE id = $1`, [id])).length === 1;
  const tokenExists = async (token: string) => (await adminDataSource.query(`SELECT 1 FROM core.refresh_token WHERE token_hash = $1`, [hashOf(token)])).length === 1;
  const auditCount = async () => Number((await adminDataSource.query(`SELECT count(*)::int AS n FROM core.audit_log WHERE organisation_id = $1`, [org.id]))[0].n);
  const run = (cfg: DailyRetentionConfig, sleep?: (ms: number) => Promise<void>) =>
    runDailyRetentionCycle({ runtimeDataSource: dataSource, lockDataSource: dataSource, tenantContext, aiRetention, sleep }, cfg);

  // ------------------------------------------------------------------------------------------- windows

  it('refresh tokens: dead past 181 days deleted; dead 40 days (inside the reuse-detection window) kept; live kept', async () => {
    const { refreshToken: old } = await factory.loginTokens(staff);
    const { refreshToken: young } = await factory.loginTokens(staff);
    const { refreshToken: live } = await factory.loginTokens(staff);
    await adminDataSource.query(`UPDATE core.refresh_token SET expires_at = now() - interval '182 days', created_at = now() - interval '200 days' WHERE token_hash = $1`, [hashOf(old)]);
    await adminDataSource.query(`UPDATE core.refresh_token SET expires_at = now() - interval '40 days', created_at = now() - interval '60 days' WHERE token_hash = $1`, [hashOf(young)]);

    const result = await run(config({}, { enabled: false }));
    const tokens = result.steps.find((s) => s.step === 'auth-tokens')!;
    expect(tokens).toMatchObject({ status: 'ran', mode: 'purge' });
    expect(tokens.rows.refresh_token).toBeGreaterThanOrEqual(1);
    expect(await tokenExists(old)).toBe(false);
    expect(await tokenExists(young)).toBe(true);
    expect(await tokenExists(live)).toBe(true);
    expect(result.steps.find((s) => s.step === 'outbox')).toMatchObject({ status: 'skipped', skipped: 'disabled' });
    expect(reportDailyRetentionResult(result, quietLogger)).toBeGreaterThanOrEqual(1);
  });

  it('sent email: older than the period deleted; younger and non-terminal (any age) kept', async () => {
    const sentOld = await email('SENT', 45);
    const sentYoung = await email('SENT', 10);
    const pendingAncient = await email('PENDING', null);
    const result = await run(config());
    expect(result.steps.find((s) => s.step === 'outbox')).toMatchObject({ status: 'ran', mode: 'purge' });
    expect(await exists('email_outbox', sentOld)).toBe(false);
    expect(await exists('email_outbox', sentYoung)).toBe(true);
    expect(await exists('email_outbox', pendingAncient)).toBe(true);
  });

  it('report mode counts and deletes nothing', async () => {
    const sentOld = await email('SENT', 45);
    const result = await run(config({}, { mode: 'report' }));
    const outbox = result.steps.find((s) => s.step === 'outbox')!;
    expect(outbox).toMatchObject({ status: 'ran', mode: 'report' });
    expect(outbox.rows.email_outbox).toBeGreaterThanOrEqual(1);
    expect(await exists('email_outbox', sentOld)).toBe(true);
    await run(config()); // tidy: purge it
  });

  // ------------------------------------------------------------------------------------------- batches

  it('batches: batch size × cap per scope is respected, the pause runs between batches, the rest goes on the next run', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await email('SENT', 60));
    const sleep = jest.fn(async (_ms: number) => undefined);
    const first = await run(config({ batchPauseMs: 25 }, { batchSize: 2, maxBatchesPerScope: 2 }), sleep);
    const outbox = first.steps.find((s) => s.step === 'outbox')!;
    if (outbox.capped !== true) {
      // Diagnostic only (run 52223485341 saw capped=false once; cause unknown): read-only, superuser, nothing asserted.
      // Rows gone → the sweep (or something else) deleted more than the bound; rows still SENT and past the window → the
      // sweep could not see or lock them. Only the test's own rows are read (owner H167: no other session's SQL in CI logs).
      const own = await adminDataSource.query(
        `SELECT id, status, organisation_id = $2 AS own_org, round(extract(epoch FROM now() - sent_at) / 86400) AS sent_days_ago
           FROM core.email_outbox WHERE id = ANY ($1::uuid[]) ORDER BY id`,
        [ids, org.id],
      );
      // eslint-disable-next-line no-console
      console.error('daily-retention batches diagnostic', JSON.stringify({ step: outbox, fixtureRowsLeft: own.length, own }, null, 1));
    }
    expect(outbox.capped).toBe(true);
    const left = async () => (await Promise.all(ids.map((id) => exists('email_outbox', id)))).filter(Boolean).length;
    expect(await left()).toBe(1); // 2 batches × 2 rows in this organisation's scope
    expect(sleep).toHaveBeenCalled();
    for (const [ms] of sleep.mock.calls) expect(ms).toBe(25);

    let guard = 0;
    while ((await left()) > 0 && ++guard <= 20) await run(config({}, { batchSize: 2, maxBatchesPerScope: 2 }));
    expect(await left()).toBe(0);
  });

  // ------------------------------------------------------------------------------------------- tenant context

  it('no tenant context bound: every tenant-scoped purge function deletes nothing', async () => {
    const id = await email('SENT', 400);
    for (const fn of ['email_outbox', 'push_delivery', 'realtime_event', 'worker_event']) {
      // sql-injection-reviewed: fn comes from the constant list above
      const [{ n }] = await dataSource.query(`SELECT core.purge_terminal_${fn}(make_interval(days => $1), $2::integer) AS n`, [fn === 'realtime_event' ? 7 : 30, 1000]);
      expect([fn, Number(n)]).toEqual([fn, 0]);
    }
    const [{ n: ai }] = await dataSource.query(`SELECT core.ai_purge_expired_conversations(make_interval(days => $1), $2, false) AS n`, [30, 500]);
    expect(Number(ai)).toBe(0);
    const [{ n: usage }] = await dataSource.query(`SELECT core.ai_usage_purge_expired(make_interval(days => $1)) AS n`, [400]);
    expect(Number(usage)).toBe(0);
    expect(await exists('email_outbox', id)).toBe(true);
    await run(config()); // tidy
  });

  // ------------------------------------------------------------------------------------------- never delete

  const targetTables = [...new Set(DAILY_RETENTION_TARGETS.flatMap((t) => t.tables))];
  /** Writes other than DELETE a target function may make (SQL-REVIEW §102 A2, owner H49). */
  const REVIEWED_INSERTS: Record<string, string[]> = {
    'core.purge_expired_notifications(interval,interval,integer,boolean)': ['core.notification_inbox_revision'],
  };

  it('catalog: every allow-listed function deletes only from allow-listed tables (no TRUNCATE)', async () => {
    for (const t of DAILY_RETENTION_TARGETS) {
      const [{ def: rawDef }] = await adminDataSource.query(`SELECT pg_get_functiondef($1::regprocedure) AS def`, [t.fn]);
      // SQL comments describe statements ("No FOR UPDATE ... needs an UPDATE policy"): parse the code only.
      const def = sqlCode(String(rawDef));
      expect([t.fn, /\bTRUNCATE\b/i.test(def)]).toEqual([t.fn, false]);
      // Review 3d: the body parse below only sees static statements, so dynamic SQL is refused outright, and an UPDATE may
      // only touch an allow-listed table (today none of these functions updates anything).
      expect([t.fn, /\bEXECUTE\b/i.test(def)]).toEqual([t.fn, false]);
      // `FOR UPDATE [SKIP LOCKED]` is a row lock, not a write: excluded.
      // `ON CONFLICT ... DO UPDATE SET` updates the INSERT's own row (checked with the inserts below), not another table.
      const updated = [...String(def).matchAll(/(?<!FOR\s+|DO\s+)\bUPDATE\s+(?:ONLY\s+)?([A-Za-z_."]+)/gi)].map((m) => m[1]!.replace(/"/g, ''));
      for (const table of updated) expect([t.fn, table, t.tables.includes(table)]).toEqual([t.fn, table, true]);
      // Phase D-1 A2: the only write besides the deletes is the inbox-revision bump of the notification purge.
      const inserted = [...String(def).matchAll(/\bINSERT\s+INTO\s+([A-Za-z_."]+)/gi)].map((m) => m[1]!.replace(/"/g, ''));
      expect([t.fn, inserted]).toEqual([t.fn, REVIEWED_INSERTS[t.fn] ?? []]);
      const deleted = [...String(def).matchAll(/\bDELETE\s+FROM\s+(?:ONLY\s+)?([A-Za-z_."]+)/gi)].map((m) => m[1]!.replace(/"/g, ''));
      expect(deleted.length).toBeGreaterThan(0);
      for (const table of deleted) expect([t.fn, table, t.tables.includes(table)]).toEqual([t.fn, table, true]);
    }
  });

  it('catalog: the ON DELETE CASCADE closure of the targets stays inside the allow-list; no SET NULL/DEFAULT or DELETE trigger reaches a protected table', async () => {
    const closure: Array<{ t: string }> = await adminDataSource.query(
      `WITH RECURSIVE closure(rel) AS (
         SELECT unnest($1::text[])::regclass
         UNION
         SELECT c.conrelid::regclass FROM pg_constraint c JOIN closure ON c.confrelid = closure.rel
          WHERE c.contype = 'f' AND c.confdeltype = 'c'
       )
       SELECT format('%s.%s', n.nspname, cl.relname) AS t
         FROM closure JOIN pg_class cl ON cl.oid = closure.rel JOIN pg_namespace n ON n.oid = cl.relnamespace`,
      [targetTables],
    );
    const closureTables = closure.map((r) => r.t);
    for (const t of closureTables) expect([t, targetTables.includes(t)]).toEqual([t, true]);

    // Review 3b: pg_constraint is database-wide, so the closure above already includes workspace_<id> schemas; stated
    // explicitly too: no foreign key from outside core (any ON DELETE action) references a target table.
    const outside: Array<{ t: string }> = await adminDataSource.query(
      `SELECT format('%s.%s', n.nspname, cl.relname) AS t
         FROM pg_constraint c JOIN pg_class cl ON cl.oid = c.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE c.contype = 'f' AND n.nspname <> 'core' AND c.confrelid = ANY($1::text[]::regclass[])`,
      [targetTables],
    );
    expect(outside).toEqual([]);

    const setNull: Array<{ t: string }> = await adminDataSource.query(
      `SELECT format('%s.%s', n.nspname, cl.relname) AS t
         FROM pg_constraint c JOIN pg_class cl ON cl.oid = c.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE c.contype = 'f' AND c.confdeltype IN ('n', 'd') AND c.confrelid = ANY($1::text[]::regclass[])`,
      [closureTables],
    );
    for (const { t } of setNull) expect([t, isNeverDeleteTable(t)]).toEqual([t, false]);

    const triggers: Array<{ tbl: string; def: string }> = await adminDataSource.query(
      `SELECT format('%s.%s', n.nspname, cl.relname) AS tbl, pg_get_functiondef(t.tgfoid) AS def
         FROM pg_trigger t JOIN pg_class cl ON cl.oid = t.tgrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE NOT t.tgisinternal AND (t.tgtype & 8) <> 0 AND t.tgrelid = ANY($1::text[]::regclass[])`,
      [closureTables],
    );
    for (const { tbl, def: rawDef } of triggers) {
      const def = sqlCode(rawDef);
      const writes = [...def.matchAll(/\b(?:DELETE\s+FROM|(?<!FOR\s+)UPDATE)\s+(?:ONLY\s+)?([A-Za-z_."]+)/gi)].map((m) => m[1]!.replace(/"/g, ''));
      for (const w of writes) expect([tbl, w, isNeverDeleteTable(w)]).toEqual([tbl, w, false]);
      // A guard trigger names TRUNCATE in its refusal text / TG_OP check; only a TRUNCATE statement of a protected table counts.
      const truncated = [...def.matchAll(/\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([A-Za-z_."]+)/gi)].map((m) => m[1]!.replace(/"/g, ''));
      for (const t of truncated) expect([tbl, t, isNeverDeleteTable(t)]).toEqual([tbl, t, false]);
    }
  });

  it('a full run (every step on, AI in report mode through the real service) leaves the audit trail untouched', async () => {
    await email('SENT', 400);
    const before = await auditCount();
    const result = await run(config({ aiMode: 'report' }));
    expect(result.steps.map((s) => s.step)).toEqual([
      'auth-tokens',
      'oauth-transaction-state',
      'outbox',
      'ai-conversations',
      'audit-ship-unshipped',
      'notifications',
      'sessions',
      'login-history',
    ]);
    expect(result.steps.filter((s) => s.status === 'failed')).toEqual([]);
    expect(result.steps.find((s) => s.step === 'ai-conversations')).toMatchObject({ status: 'ran', mode: 'report' });
    expect(await auditCount()).toBe(before);
    // audit_log stays insert-only for the runtime login: a direct DELETE is refused.
    await expect(
      tenantContext.runInTenantContext({ organisationId: org.id, workspaceId: owner.workspaceId!, userId: owner.userId, role: '' }, (m) =>
        m.query(`DELETE FROM core.audit_log WHERE organisation_id = $1`, [org.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
