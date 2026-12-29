import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { AppModule } from '../../app.module';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { RetentionPurgeFunctions1786724570000 } from '../../database/typeorm/core/migrations/1786724570000-RetentionPurgeFunctions';
import {
  COUNT_EXPIRED_NOTIFICATIONS_SQL,
  PURGE_EXPIRED_NOTIFICATIONS_SQL,
  RETENTION_FUNCTION_FACTS_SQL,
  RetentionFunctionFact,
  retentionFunctionProblems,
  WORKER_CLEANUP_LOGIN_HISTORY_SQL,
  WORKER_CLEANUP_USER_SESSIONS_SQL,
  WORKER_COUNT_LOGIN_HISTORY_RETENTION_SQL,
  WORKER_COUNT_USER_SESSION_RETENTION_SQL,
} from '../../database/typeorm/core/retention-purge-sql';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { usableUserSessionSql } from '../../engine/core-modules/auth/services/session-validity.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';

/**
 * Phase D-1 retention N1-N4 (RetentionPurgeFunctions1786724570000, SQL-REVIEW §93.1-§93.3 + §102 A1/A2; the LEAST change is
 * SQL-REVIEW §120 / H104 A, pending the owner) on real PostgreSQL, the runtime login (crewflow_app) under RLS:
 *  - catalog: owner, definer, volatility, search_path, no PUBLIC EXECUTE, crewflow_app EXECUTE; the deployed bodies are the
 *    module's text byte for byte;
 *  - floors and batch bounds raise 22023 for every function; a NULL / true dry run deletes nothing and returns the count;
 *  - N1/N2: read > 90 d and unread > 180 d go, unread 90-180 d and recent rows stay, oldest first, at most p_batch; another
 *    organisation is untouched; no tenant context → 0 / (0, 0); push_delivery children and their dispatch pointer go with
 *    them; A2: each purge batch raises each affected inbox revision by exactly 1, and a cached list then gets 200, not 304;
 *  - N3: the RESURRECTION REGRESSION: a revoked or idle-expired session older than 30 d whose refresh family is still live is
 *    kept, and is still not usable afterwards; a dead-family session goes with its login_handoff rows; an active or recent
 *    one stays; the definer sees refresh_token (or the live-family probe would fail open);
 *  - N4: > 365 d goes, a row with a pending ship row stays (the definer sees audit_ship_pending), recent rows stay, and the
 *    lockout count on recent failures is unchanged;
 *  - abuse: crewflow_app cannot DELETE from user_session or login_history directly (42501);
 *  - the migration: down() removes the six functions and up() restores exactly the reviewed facts; up() twice refuses.
 * The system-wide N3 / N4 runs (and every DDL) happen inside a transaction that is rolled back, so other specs' rows on
 * the shared database are never deleted.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const ahead = (days: number) => new Date(Date.now() + days * DAY);
const codeOf = (e: unknown) => (e as { driverError?: { code?: string }; code?: string })?.driverError?.code ?? (e as { code?: string })?.code;
const bodyOf = (sql: string) => sql.slice(sql.indexOf('$f$') + 3, sql.lastIndexOf('$f$'));
const md5 = (s: string) => createHash('md5').update(s).digest('hex');

describeIfDb('Phase D-1 retention purge functions N1-N4 (integration, runtime login, RLS)', () => {
  let app: INestApplication;
  let moduleRef: TestingModule;
  let runtime: DataSource;
  let admin: DataSource;
  let tenant: TenantContextService;
  let factory: TestIdentityFactory;
  let managerA: TestIdentity;
  let a1: TestIdentity;
  let a2: TestIdentity;
  let managerB: TestIdentity;
  let b1: TestIdentity;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    runtime = moduleRef.get(DataSource);
    admin = createAdminDataSource();
    await admin.initialize();
    tenant = moduleRef.get(TenantContextService);
    factory = new TestIdentityFactory({ app, dataSource: runtime, adminDataSource: admin, tenantContext: tenant, passwordHashing: moduleRef.get(PasswordHashingService) });
    const orgA = await factory.createOrganisation('d1-ret-a');
    managerA = await factory.createInternalManager(orgA, { permissions: 'production' });
    a1 = await factory.createStaff(orgA, { owner: managerA, label: 'd1-ret-a1' });
    a2 = await factory.createStaff(orgA, { owner: managerA, label: 'd1-ret-a2' });
    const orgB = await factory.createOrganisation('d1-ret-b');
    managerB = await factory.createInternalManager(orgB, { permissions: 'production' });
    b1 = await factory.createStaff(orgB, { owner: managerB, label: 'd1-ret-b1' });
  });

  afterAll(async () => {
    await app?.close();
    await admin?.destroy();
  });

  const http = () => request(app.getHttpServer());
  const asTenant = <T>(who: TestIdentity, fn: (m: EntityManager) => Promise<T>) =>
    tenant.runInTenantContext({ organisationId: who.organisationId, workspaceId: null, userId: '', role: '', actorType: 'worker' }, fn);

  /** A runtime-login transaction that is always rolled back (system-wide purges never touch other specs' rows for real). */
  async function rolledBack<T>(fn: (q: QueryRunner) => Promise<T>, isolation?: 'REPEATABLE READ'): Promise<T> {
    const q = runtime.createQueryRunner();
    await q.connect();
    await q.startTransaction(isolation);
    try {
      return await fn(q);
    } finally {
      await q.rollbackTransaction();
      await q.release();
    }
  }
  const one = async <T = Record<string, unknown>>(q: { query: (sql: string, p?: unknown[]) => Promise<unknown> }, sql: string, p: unknown[] = []) =>
    ((await q.query(sql, p)) as T[])[0]!;
  const exists = async (table: string, id: string) =>
    // sql-injection-reviewed: table names are fixed literals of this spec.
    Number((await one<{ n: number }>(admin, `SELECT count(*)::int AS n FROM core.${table} WHERE id = $1`, [id])).n) === 1;

  // ------------------------------------------------------------------------------------------- catalog

  it('catalog: owner, definer, volatility, search_path and EXECUTE exactly as reviewed; the bodies are the module text', async () => {
    const facts = (await admin.query(RETENTION_FUNCTION_FACTS_SQL)) as RetentionFunctionFact[];
    expect(retentionFunctionProblems(facts)).toEqual([]);
    const bodies = new Map<string, string>(
      (
        (await admin.query(
          `SELECT p.proname::text AS name, pg_catalog.md5(p.prosrc || '|' || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '')) AS h
             FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'core'::regnamespace
              AND p.proname IN ('purge_expired_notifications', 'count_expired_notifications', 'worker_cleanup_user_sessions',
                                'worker_count_user_session_retention', 'worker_cleanup_login_history', 'worker_count_login_history_retention')`,
        )) as Array<{ name: string; h: string }>
      ).map((r) => [r.name, r.h]),
    );
    for (const [name, sql] of [
      ['purge_expired_notifications', PURGE_EXPIRED_NOTIFICATIONS_SQL],
      ['count_expired_notifications', COUNT_EXPIRED_NOTIFICATIONS_SQL],
      ['worker_cleanup_user_sessions', WORKER_CLEANUP_USER_SESSIONS_SQL],
      ['worker_count_user_session_retention', WORKER_COUNT_USER_SESSION_RETENTION_SQL],
      ['worker_cleanup_login_history', WORKER_CLEANUP_LOGIN_HISTORY_SQL],
      ['worker_count_login_history_retention', WORKER_COUNT_LOGIN_HISTORY_RETENTION_SQL],
    ] as const) {
      expect([name, bodies.get(name)]).toEqual([name, md5(`${bodyOf(sql)}|`)]);
    }
    // H104 A: the N3 bodies use the LEAST keyword; the approved `pg_catalog.least(` would fail every call (42883).
    expect(WORKER_CLEANUP_USER_SESSIONS_SQL.match(/LEAST\(/g)).toHaveLength(3);
    expect(WORKER_COUNT_USER_SESSION_RETENTION_SQL.match(/LEAST\(/g)).toHaveLength(1);
    expect(`${WORKER_CLEANUP_USER_SESSIONS_SQL}${WORKER_COUNT_USER_SESSION_RETENTION_SQL}`).not.toMatch(/pg_catalog\.least/i);
  });

  // ------------------------------------------------------------------------------------------- floors and bounds

  it.each([
    ["core.purge_expired_notifications(interval '89 days', interval '180 days', 10, true)"],
    ["core.purge_expired_notifications(NULL, interval '180 days', 10, true)"],
    ["core.purge_expired_notifications(interval '90 days', interval '179 days', 10, true)"],
    ["core.purge_expired_notifications(interval '200 days', interval '190 days', 10, true)"],
    ["core.purge_expired_notifications(interval '90 days', interval '180 days', 0, true)"],
    ["core.purge_expired_notifications(interval '90 days', interval '180 days', 10001, true)"],
    ["core.purge_expired_notifications(interval '90 days', interval '180 days', NULL, true)"],
    ["core.count_expired_notifications(interval '89 days', interval '180 days')"],
    ["core.count_expired_notifications(interval '90 days', interval '179 days')"],
    ["core.worker_cleanup_user_sessions(interval '29 days', 10, true)"],
    ["core.worker_cleanup_user_sessions(NULL, 10, true)"],
    ["core.worker_cleanup_user_sessions(interval '30 days', 0, true)"],
    ["core.worker_cleanup_user_sessions(interval '30 days', 10001, true)"],
    ["core.worker_count_user_session_retention(interval '29 days')"],
    ["core.worker_cleanup_login_history(interval '364 days', 10, true)"],
    ["core.worker_cleanup_login_history(interval '365 days', NULL, true)"],
    ["core.worker_count_login_history_retention(interval '364 days')"],
  ])('crewflow_app cannot go below a floor or outside the batch bounds: %s → 22023', async (call) => {
    // sql-injection-reviewed: fixed literal calls of this spec.
    const error = await rolledBack((q) => q.query(`SELECT * FROM ${call}`)).catch((e: unknown) => e);
    expect(codeOf(error)).toBe('22023');
  });

  // ------------------------------------------------------------------------------------------- N1 / N2

  describe('N1/N2 notifications (per organisation, invoker)', () => {
    const ids: Record<string, string> = {};
    const note = (who: TestIdentity, createdDaysAgo: number, read: boolean) =>
      asTenant(who, async (m) => {
        const [row] = (await m.query(
          `INSERT INTO core.notification (organisation_id, user_id, type, title, message, read_at, created_at) VALUES ($1, $2, 'TEST', 'd1', 'm', $3, $4) RETURNING id`,
          [who.organisationId, who.userId, read ? ago(createdDaysAgo - 1) : null, ago(createdDaysAgo)],
        )) as Array<{ id: string }>;
        return row!.id;
      });
    const revisionOf = async (who: TestIdentity) =>
      Number((await admin.query(`SELECT revision FROM core.notification_inbox_revision WHERE organisation_id = $1 AND user_id = $2`, [who.organisationId, who.userId]))[0]?.revision ?? 0);
    const purgeA = (batch: number, dry: boolean | null = false) =>
      asTenant(managerA, async (m) =>
        Number(((await m.query(`SELECT core.purge_expired_notifications(interval '90 days', interval '180 days', $1::integer, $2::boolean) AS n`, [batch, dry])) as Array<{ n: number }>)[0]!.n),
      );
    const countA = () =>
      asTenant(managerA, async (m) => (await m.query(`SELECT candidates::int, total::int FROM core.count_expired_notifications(interval '90 days', interval '180 days')`))[0]);

    let pushId: string;
    beforeAll(async () => {
      ids.unread200 = await note(a1, 200, false); // oldest: goes first
      ids.read100 = await note(a1, 100, true); // goes
      ids.unread100 = await note(a1, 100, false); // kept (unread, 90-180 d)
      ids.read10 = await note(a1, 10, true); // kept (young)
      ids.a2read95 = await note(a2, 95, true); // goes
      ids.bRead100 = await note(b1, 100, true); // another organisation: kept by A's purge
      const deviceId = randomUUID();
      const envelope = Buffer.concat([Buffer.from('RAB2'), Buffer.from([1]), Buffer.from('x'), Buffer.alloc(40, 7)]);
      await admin.query(`INSERT INTO core.push_device (id, organisation_id, user_id, device_id, platform, push_token_encrypted) VALUES ($1, $2, $3, $4, 'ios', $5)`, [
        deviceId,
        a1.organisationId,
        a1.userId,
        `d1-${deviceId}`,
        envelope,
      ]);
      pushId = await asTenant(managerA, async (m) => {
        const [row] = (await m.query(`INSERT INTO core.push_delivery (organisation_id, notification_id, push_device_id, status) VALUES ($1, $2, $3, 'PENDING') RETURNING id`, [
          a1.organisationId,
          ids.read100,
          deviceId,
        ])) as Array<{ id: string }>;
        return row!.id;
      });
    });

    it('no tenant context bound: the count is (0, 0) and the purge deletes nothing', async () => {
      expect(await rolledBack((q) => one(q, `SELECT candidates::int, total::int FROM core.count_expired_notifications(interval '90 days', interval '180 days')`))).toEqual({
        candidates: 0,
        total: 0,
      });
      expect(await rolledBack(async (q) => Number((await one<{ n: number }>(q, `SELECT core.purge_expired_notifications(interval '90 days', interval '180 days', 1000, false) AS n`)).n))).toBe(0);
      expect(await exists('notification', ids.read100!)).toBe(true);
    });

    it('count (candidates, total) and a NULL / true dry run: 3 of 5 in organisation A, nothing deleted', async () => {
      expect(await countA()).toEqual({ candidates: 3, total: 5 });
      expect(await purgeA(1000, null)).toBe(3);
      expect(await purgeA(1000, true)).toBe(3);
      for (const id of Object.values(ids)) expect(await exists('notification', id)).toBe(true);
    });

    it('purge: oldest first, at most p_batch, each batch bumps each affected inbox by exactly 1; a cached list then gets 200', async () => {
      const { accessToken } = await factory.loginTokens(a1);
      const cached = await http().get('/rest/v1/notifications').set({ Authorization: `Bearer ${accessToken}` });
      expect(cached.status).toBe(200);
      const etag = cached.headers.etag!;
      expect((await http().get('/rest/v1/notifications').set({ Authorization: `Bearer ${accessToken}`, 'If-None-Match': etag })).status).toBe(304);

      const [r1, r2] = [await revisionOf(a1), await revisionOf(a2)];
      expect(await purgeA(1)).toBe(1);
      expect(await exists('notification', ids.unread200!)).toBe(false);
      expect(await exists('notification', ids.read100!)).toBe(true);
      expect([await revisionOf(a1), await revisionOf(a2)]).toEqual([r1 + 1, r2]);

      const after = await http().get('/rest/v1/notifications').set({ Authorization: `Bearer ${accessToken}`, 'If-None-Match': etag });
      expect(after.status).toBe(200);
      expect(after.headers.etag).not.toBe(etag);
      expect((after.body as Array<{ id: string }>).map((n) => n.id)).not.toContain(ids.unread200);

      expect(await purgeA(10)).toBe(2);
      expect([await revisionOf(a1), await revisionOf(a2)]).toEqual([r1 + 2, r2 + 1]);
      expect(await purgeA(10)).toBe(0);
      expect([await revisionOf(a1), await revisionOf(a2)]).toEqual([r1 + 2, r2 + 1]); // nothing deleted → no bump

      expect(await exists('notification', ids.read100!)).toBe(false);
      expect(await exists('notification', ids.a2read95!)).toBe(false);
      expect(await exists('notification', ids.unread100!)).toBe(true);
      expect(await exists('notification', ids.read10!)).toBe(true);
      expect(await exists('notification', ids.bRead100!)).toBe(true);
      // push_delivery went with its notification (cascade), and the dispatch pointer with it.
      expect(await exists('push_delivery', pushId)).toBe(false);
      expect(await admin.query(`SELECT 1 FROM core.worker_dispatch_pointer WHERE queue = 'push' AND subject_id = $1`, [pushId])).toEqual([]);
      expect(await countA()).toEqual({ candidates: 0, total: 2 });
    });
  });

  // ------------------------------------------------------------------------------------------- N3

  describe('N3 user sessions (system-wide definer; every run rolled back)', () => {
    const s: Record<string, string> = {};
    const session = async (who: TestIdentity, o: { createdDaysAgo: number; absoluteInDays: number; idleDaysAgo?: number; revokedDaysAgo?: number }) => {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO core.user_session (id, organisation_id, user_id, application_target, created_at, last_seen_at, absolute_expires_at, idle_expires_at, revoked_at, revoked_reason)
         VALUES ($1, $2, $3, 'staff_app', $4, $4, $5, $6, $7, CASE WHEN $7::timestamptz IS NULL THEN NULL ELSE 'd1-retention' END)`,
        [id, who.organisationId, who.userId, ago(o.createdDaysAgo), ahead(o.absoluteInDays), o.idleDaysAgo === undefined ? null : ago(o.idleDaysAgo), o.revokedDaysAgo === undefined ? null : ago(o.revokedDaysAgo)],
      );
      return id;
    };
    const family = (who: TestIdentity, sessionId: string, live: boolean) =>
      admin.query(
        `INSERT INTO core.refresh_token (organisation_id, user_id, token_hash, family_id, expires_at, family_expires_at, revoked_at, application_target)
         VALUES ($1, $2, md5(random()::text), $3, now() + interval '1 day', now() + interval '30 days', $4, 'staff_app')`,
        [who.organisationId, who.userId, sessionId, live ? null : new Date()],
      );
    let handoff: string;

    beforeAll(async () => {
      // Far in the past so they are first in the purge's order (oldest end first), whatever else the shared database holds.
      s.revokedDead = await session(a1, { createdDaysAgo: 3000, absoluteInDays: 10, revokedDaysAgo: 2900 });
      await family(a1, s.revokedDead, false);
      s.absoluteOld = await session(a1, { createdDaysAgo: 3000, absoluteInDays: -2950 }); // no token at all: family dead
      s.revokedLive = await session(a1, { createdDaysAgo: 3000, absoluteInDays: 10, revokedDaysAgo: 2900 }); // RESURRECTION CASE
      await family(a1, s.revokedLive, true);
      s.idleLive = await session(a1, { createdDaysAgo: 3000, absoluteInDays: 10, idleDaysAgo: 2900 }); // RESURRECTION CASE
      await family(a1, s.idleLive, true);
      s.active = await session(a1, { createdDaysAgo: 1, absoluteInDays: 10 });
      await family(a1, s.active, true);
      s.recent = await session(b1, { createdDaysAgo: 40, absoluteInDays: 10, revokedDaysAgo: 10 }); // ended 10 d ago: kept
      handoff = randomUUID();
      await admin.query(
        `INSERT INTO core.login_handoff (id, organisation_id, user_id, source_session_id, workspace_id, audience_label, application_target, security_version, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'd1ret', 'staff_app', 1, $6, now() + interval '30 seconds')`,
        [handoff, a1.organisationId, a1.userId, s.revokedDead, a1.workspaceId ?? managerA.workspaceId, randomBytes(32).toString('hex')],
      );
    });

    it('count and a NULL / true dry run agree (one snapshot) and delete nothing', async () => {
      await rolledBack(async (q) => {
        const c = await one<{ candidates: number; total: number }>(q, `SELECT candidates::int, total::int FROM core.worker_count_user_session_retention(interval '30 days')`);
        expect(c.candidates).toBeGreaterThanOrEqual(2);
        expect(c.total).toBeGreaterThanOrEqual(6);
        expect(c.candidates).toBeLessThanOrEqual(c.total);
        expect(Number((await one<{ n: number }>(q, `SELECT core.worker_cleanup_user_sessions(interval '30 days', 10000, NULL) AS n`)).n)).toBe(c.candidates);
        expect(Number((await one<{ n: number }>(q, `SELECT core.worker_cleanup_user_sessions(interval '30 days', 10000, true) AS n`)).n)).toBe(c.candidates);
      }, 'REPEATABLE READ');
      for (const id of Object.values(s)) expect(await exists('user_session', id)).toBe(true);
    });

    it('RESURRECTION REGRESSION: an ended session > 30 d whose refresh family is live is kept and stays unusable; only dead-family ones go, with their login_handoff rows', async () => {
      // A rolled-back transaction on the ADMIN connection that calls the definer AS crewflow_app (SET LOCAL ROLE), so the
      // after-state can be read row by row in the same transaction. The live-family sessions surviving is also the proof
      // that the definer sees refresh_token: if it could not, NOT EXISTS (live family) would hold and they would be deleted.
      const q = admin.createQueryRunner();
      await q.connect();
      await q.startTransaction('REPEATABLE READ');
      try {
        await q.query('SET LOCAL ROLE crewflow_app');
        await q.query(`SELECT core.worker_cleanup_user_sessions(interval '30 days', 10000, false)`);
        await q.query('RESET ROLE');
        const left = new Set(((await q.query(`SELECT id FROM core.user_session WHERE id = ANY($1::uuid[])`, [Object.values(s)])) as Array<{ id: string }>).map((r) => r.id));
        expect([...left].sort()).toEqual([s.revokedLive, s.idleLive, s.active, s.recent].sort());
        // The kept live-family sessions are still refused by authentication's own definition of a usable session.
        // sql-injection-reviewed: usableUserSessionSql validates its alias; 's' is a literal.
        const usable = (await q.query(`SELECT s.id FROM core.user_session s WHERE s.id = ANY($1::uuid[]) AND ${usableUserSessionSql('s')}`, [[s.revokedLive, s.idleLive, s.active]])) as Array<{
          id: string;
        }>;
        expect(usable.map((r) => r.id)).toEqual([s.active]);
        expect(await q.query(`SELECT 1 FROM core.login_handoff WHERE id = $1`, [handoff])).toEqual([]);
      } finally {
        await q.rollbackTransaction();
        await q.release();
      }
      expect(await exists('login_handoff', handoff)).toBe(true);
    });

    it('abuse: crewflow_app cannot DELETE from user_session or login_history directly (42501), with or without a tenant context', async () => {
      for (const table of ['user_session', 'login_history']) {
        // sql-injection-reviewed: fixed table names.
        expect(codeOf(await rolledBack((q) => q.query(`DELETE FROM core.${table} WHERE id = $1`, [s.revokedDead])).catch((e: unknown) => e))).toBe('42501');
        expect(codeOf(await asTenant(managerA, (m) => m.query(`DELETE FROM core.${table} WHERE id = $1`, [s.revokedDead])).catch((e: unknown) => e))).toBe('42501');
      }
    });
  });

  // ------------------------------------------------------------------------------------------- N4

  describe('N4 login history (system-wide definer; every run rolled back)', () => {
    const h: Record<string, string> = {};
    const email = `d1-ret-${randomUUID()}@example.test`;
    const row = async (daysAgo: number, success: boolean, organisationId: string | null) => {
      const id = randomUUID();
      await admin.query(`INSERT INTO core.login_history (id, organisation_id, user_id, email, success, provider, created_at) VALUES ($1, $2, NULL, $3, $4, 'password', $5)`, [
        id,
        organisationId,
        email,
        success,
        ago(daysAgo),
      ]);
      return id;
    };

    beforeAll(async () => {
      h.old = await row(3000, true, a1.organisationId);
      h.pending = await row(3000, false, null); // the ship trigger enqueues it (login_failed)
      await admin.query(
        `INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at) VALUES ('login_failed', $1, NULL, 'auth.login_failed', now()) ON CONFLICT DO NOTHING`,
        [h.pending],
      );
      h.recentFail = await row(1, false, null);
      h.recent = await row(10, true, a1.organisationId);
    });

    afterAll(async () => {
      await admin.query(`DELETE FROM core.audit_ship_pending WHERE row_id = ANY($1::uuid[])`, [Object.values(h)]).catch(() => undefined);
    });

    it('> 365 d goes; a row with a pending ship row stays (the definer sees audit_ship_pending); recent rows and the lockout count stay', async () => {
      const q = admin.createQueryRunner();
      await q.connect();
      await q.startTransaction('REPEATABLE READ');
      try {
        const lockout = async () => Number((await q.query(`SELECT core.auth_count_recent_login_failures($1::public.citext, now() - interval '48 hours') AS n`, [email]))[0].n);
        const before = await lockout();
        expect(before).toBeGreaterThanOrEqual(1);
        await q.query('SET LOCAL ROLE crewflow_app');
        const c = (await q.query(`SELECT candidates::int, total::int FROM core.worker_count_login_history_retention(interval '365 days')`))[0];
        expect(c.candidates).toBeGreaterThanOrEqual(1);
        expect(Number((await q.query(`SELECT core.worker_cleanup_login_history(interval '365 days', 10000, NULL) AS n`))[0].n)).toBe(c.candidates);
        expect(Number((await q.query(`SELECT core.worker_cleanup_login_history(interval '365 days', 10000, false) AS n`))[0].n)).toBe(c.candidates);
        await q.query('RESET ROLE');
        const left = new Set(((await q.query(`SELECT id FROM core.login_history WHERE id = ANY($1::uuid[])`, [Object.values(h)])) as Array<{ id: string }>).map((r) => r.id));
        expect([...left].sort()).toEqual([h.pending, h.recentFail, h.recent].sort());
        expect(await lockout()).toBe(before);
      } finally {
        await q.rollbackTransaction();
        await q.release();
      }
      for (const id of Object.values(h)) expect(await exists('login_history', id)).toBe(true);
    });
  });

  // ------------------------------------------------------------------------------------------- R-10 batch bound
  /**
   * R-10 (SQL-REVIEW §147, owner H162 2026-12-28): one call of N1/N2, N3 or N4 deletes at most p_batch rows, under the planner
   * as configured AND with a nested loop forced (the plan under which the previous `id IN (SELECT ... LIMIT p_batch FOR UPDATE
   * SKIP LOCKED)` body refilled its LIMIT on every rescan and deleted the whole backlog in one call; BUG-046). Per function and
   * plan, ONE admin transaction that is always rolled back: 7 eligible rows plus rows that must survive are seeded with this
   * spec's existing statements; under the forced plan the PREVIOUS body (a pg_temp copy, superuser, rolled back to a
   * savepoint) must delete more than p_batch in one call, so a planner change that stops forcing the nested loop fails here
   * instead of proving nothing; then, as the runtime role, every call returns min(p_batch, what is left) and the survivors stay.
   */
  describe('R-10 (§147): a purge call deletes at most p_batch rows, under any join plan (every run rolled back)', () => {
    const BATCH = 2;
    const SEEDED = 7;
    // The one ORDER BY key every SEEDED row shares: older than any row another test leaves committed in a shared database,
    // so the LIMIT subquery's first rows are always this case's own.
    const R10_KEY = new Date(Date.UTC(1999, 0, 1));
    const AFTER_N1 = `  WITH batch AS MATERIALIZED (
    SELECT n.id FROM core.notification n
     WHERE n.organisation_id = v_org
       AND n.created_at < pg_catalog.now() - p_read_retention
       AND (n.read_at IS NOT NULL OR n.created_at < pg_catalog.now() - p_unread_retention)
     ORDER BY n.created_at
     LIMIT p_batch FOR UPDATE SKIP LOCKED
  ), d AS (
    DELETE FROM core.notification o
     USING batch b
     WHERE o.id = b.id
       AND o.organisation_id = v_org
    RETURNING o.organisation_id, o.user_id
  ), bump AS (`;
    const BEFORE_N1 = `  WITH d AS (
    DELETE FROM core.notification o
     WHERE o.id IN (SELECT n.id FROM core.notification n
                     WHERE n.organisation_id = v_org
                       AND n.created_at < pg_catalog.now() - p_read_retention
                       AND (n.read_at IS NOT NULL OR n.created_at < pg_catalog.now() - p_unread_retention)
                     ORDER BY n.created_at
                     LIMIT p_batch FOR UPDATE SKIP LOCKED)
       AND o.organisation_id = v_org
    RETURNING o.organisation_id, o.user_id
  ), bump AS (`;
    const AFTER_N3 = `  WITH batch AS MATERIALIZED (
    SELECT s.id FROM core.user_session s
     WHERE LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at) < pg_catalog.now() - p_retention
       AND NOT EXISTS (SELECT 1 FROM core.refresh_token rt
                        WHERE rt.family_id = s.id AND rt.revoked_at IS NULL AND rt.family_expires_at > pg_catalog.now())
     ORDER BY LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at)
     LIMIT p_batch FOR UPDATE SKIP LOCKED
  )
  DELETE FROM core.user_session o
   USING batch b
   WHERE o.id = b.id;`;
    const BEFORE_N3 = `  DELETE FROM core.user_session o
   WHERE o.id IN (SELECT s.id FROM core.user_session s
                   WHERE LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at) < pg_catalog.now() - p_retention
                     AND NOT EXISTS (SELECT 1 FROM core.refresh_token rt
                                      WHERE rt.family_id = s.id AND rt.revoked_at IS NULL AND rt.family_expires_at > pg_catalog.now())
                   ORDER BY LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at)
                   LIMIT p_batch FOR UPDATE SKIP LOCKED);`;
    const AFTER_N4 = `  WITH batch AS MATERIALIZED (
    SELECT h.id FROM core.login_history h
     WHERE h.created_at < pg_catalog.now() - p_retention
       AND NOT EXISTS (SELECT 1 FROM core.audit_ship_pending p WHERE p.stream = 'login_failed' AND p.row_id = h.id)
     ORDER BY h.created_at
     LIMIT p_batch FOR UPDATE SKIP LOCKED
  )
  DELETE FROM core.login_history o
   USING batch b
   WHERE o.id = b.id;`;
    const BEFORE_N4 = `  DELETE FROM core.login_history o
   WHERE o.id IN (SELECT h.id FROM core.login_history h
                   WHERE h.created_at < pg_catalog.now() - p_retention
                     AND NOT EXISTS (SELECT 1 FROM core.audit_ship_pending p WHERE p.stream = 'login_failed' AND p.row_id = h.id)
                   ORDER BY h.created_at
                   LIMIT p_batch FOR UPDATE SKIP LOCKED);`;
    /** The previous body (§147 "Before"), rebuilt from the module's deployed body by swapping back exactly the changed DELETE. */
    const previousBody = (sql: string, after: string, before: string) => {
      const body = bodyOf(sql);
      if (body.split(after).length !== 2) throw new Error('R-10: the module body does not contain the §147 "After" text exactly once');
      return body.replace(after, before);
    };

    interface Case {
      name: string;
      table: 'notification' | 'user_session' | 'login_history';
      /** Seeds SEEDED eligible rows and the rows that must survive, inside `q`; returns the survivors' ids. */
      seed: (q: QueryRunner) => Promise<string[]>;
      /** Binds what the call needs (the tenant for N1) and returns a call as the runtime role. */
      call: string;
      count: string;
      bind: (q: QueryRunner) => Promise<void>;
      /** The role the call runs as: N1/N2 as the runtime login (as the daily job and the other N1 cases), N3/N4 as crewflow_app (as the N3 / N4 cases above). */
      runtimeLogin: boolean;
      previous: { args: string; body: string; call: string };
      /** Forced plan only: an index on the body's ORDER BY key, so the LIMIT subquery needs no Sort and can sit, unsorted and
       * un-unique-ified, on the inner side of the nested loop (the BUG-046 plan). Test DDL inside the rolled-back transaction. */
      orderIndex: string;
    }
    const noTenant = async () => undefined;
    let runtimeRole: string;
    beforeAll(async () => {
      runtimeRole = ((await runtime.query('SELECT current_user AS r')) as Array<{ r: string }>)[0]!.r;
    });
    const cases: Case[] = [
      {
        name: 'N1/N2 core.purge_expired_notifications',
        table: 'notification',
        seed: async (q) => {
          const insert = async (createdDaysAgo: number, read: boolean, at: Date = ago(createdDaysAgo)) =>
            (
              (await q.query(
                `INSERT INTO core.notification (organisation_id, user_id, type, title, message, read_at, created_at) VALUES ($1, $2, 'TEST', 'd1', 'm', $3, $4) RETURNING id`,
                [a1.organisationId, a1.userId, read ? ago(createdDaysAgo - 1) : null, at],
              )) as Array<{ id: string }>
            )[0]!.id;
          // All SEEDED rows share ONE ORDER BY key: a btree returns equal keys in heap (TID) order, the order of the outer seq
          // scan, so under the forced plan the outer scan meets each refilled LIMIT row in turn, whatever pages the rows landed
          // on. That is how the previous body ran past p_batch (BUG-046).
          for (let i = 0; i < SEEDED; i++) await insert(200, false, R10_KEY); // unread > 180 d: eligible
          return [await insert(100, false), await insert(10, true)]; // unread 90-180 d and young: kept
        },
        bind: async (q) => {
          await q.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', '', true), set_config('rab.user_id', '', true)`, [
            a1.organisationId,
          ]);
        },
        runtimeLogin: true,
        orderIndex: `CREATE INDEX r10_order ON core.notification (created_at)`,
        call: `SELECT core.purge_expired_notifications(interval '90 days', interval '180 days', $1::integer, $2::boolean) AS n`,
        count: `SELECT candidates::int, total::int FROM core.count_expired_notifications(interval '90 days', interval '180 days')`,
        previous: {
          args: 'p_read_retention interval, p_unread_retention interval, p_batch integer, p_dry_run boolean',
          body: previousBody(PURGE_EXPIRED_NOTIFICATIONS_SQL, AFTER_N1, BEFORE_N1),
          call: `SELECT pg_temp.r10_previous(interval '90 days', interval '180 days', $1::integer, $2::boolean) AS n`,
        },
      },
      {
        name: 'N3 core.worker_cleanup_user_sessions',
        table: 'user_session',
        seed: async (q) => {
          const session = async (o: { absoluteInDays: number; revokedDaysAgo?: number; absoluteAt?: Date }) => {
            const createdAt = o.absoluteAt ?? ago(3000); // created_at <= absolute_expires_at (CHECK)
            const id = randomUUID();
            await q.query(
              `INSERT INTO core.user_session (id, organisation_id, user_id, application_target, created_at, last_seen_at, absolute_expires_at, idle_expires_at, revoked_at, revoked_reason)
         VALUES ($1, $2, $3, 'staff_app', $4, $4, $5, $6, $7, CASE WHEN $7::timestamptz IS NULL THEN NULL ELSE 'd1-retention' END)`,
              [id, a1.organisationId, a1.userId, createdAt, o.absoluteAt ?? ahead(o.absoluteInDays), null, o.revokedDaysAgo === undefined ? null : ago(o.revokedDaysAgo)],
            );
            return id;
          };
          for (let i = 0; i < SEEDED; i++) await session({ absoluteInDays: -2950, absoluteAt: R10_KEY }); // ended long ago, no refresh family: eligible
          const live = await session({ absoluteInDays: 10, revokedDaysAgo: 2900 }); // revoked, but its refresh family is live: kept
          await q.query(
            `INSERT INTO core.refresh_token (organisation_id, user_id, token_hash, family_id, expires_at, family_expires_at, revoked_at, application_target)
         VALUES ($1, $2, md5(random()::text), $3, now() + interval '1 day', now() + interval '30 days', $4, 'staff_app')`,
            [a1.organisationId, a1.userId, live, null],
          );
          return [live, await session({ absoluteInDays: 10 })]; // and an active one
        },
        bind: noTenant,
        runtimeLogin: false,
        orderIndex: `CREATE INDEX r10_order ON core.user_session ((LEAST(revoked_at, absolute_expires_at, idle_expires_at)))`,
        call: `SELECT core.worker_cleanup_user_sessions(interval '30 days', $1::integer, $2::boolean) AS n`,
        count: `SELECT candidates::int, total::int FROM core.worker_count_user_session_retention(interval '30 days')`,
        previous: {
          args: 'p_retention interval, p_batch integer, p_dry_run boolean',
          body: previousBody(WORKER_CLEANUP_USER_SESSIONS_SQL, AFTER_N3, BEFORE_N3),
          call: `SELECT pg_temp.r10_previous(interval '30 days', $1::integer, $2::boolean) AS n`,
        },
      },
      {
        name: 'N4 core.worker_cleanup_login_history',
        table: 'login_history',
        seed: async (q) => {
          const email = `d1-ret-${randomUUID()}@example.test`;
          const row = async (daysAgo: number, success: boolean, at: Date = ago(daysAgo)) => {
            const id = randomUUID();
            await q.query(`INSERT INTO core.login_history (id, organisation_id, user_id, email, success, provider, created_at) VALUES ($1, $2, NULL, $3, $4, 'password', $5)`, [
              id,
              a1.organisationId,
              email,
              success,
              at,
            ]);
            return id;
          };
          for (let i = 0; i < SEEDED; i++) await row(3000, true, R10_KEY); // > 365 d: eligible
          const pending = await row(3000, false);
          await q.query(
            `INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at) VALUES ('login_failed', $1, NULL, 'auth.login_failed', now()) ON CONFLICT DO NOTHING`,
            [pending],
          );
          return [pending, await row(10, true)]; // a pending ship row and a recent row: kept
        },
        bind: noTenant,
        runtimeLogin: false,
        orderIndex: `CREATE INDEX r10_order ON core.login_history (created_at)`,
        call: `SELECT core.worker_cleanup_login_history(interval '365 days', $1::integer, $2::boolean) AS n`,
        count: `SELECT candidates::int, total::int FROM core.worker_count_login_history_retention(interval '365 days')`,
        previous: {
          args: 'p_retention interval, p_batch integer, p_dry_run boolean',
          body: previousBody(WORKER_CLEANUP_LOGIN_HISTORY_SQL, AFTER_N4, BEFORE_N4),
          call: `SELECT pg_temp.r10_previous(interval '365 days', $1::integer, $2::boolean) AS n`,
        },
      },
    ];

    for (const plan of ['as configured', 'nested loop forced'] as const) {
      it.each(cases.map((c) => [c.name, c] as const))(`%s, planner ${plan}: each call deletes min(${BATCH}, what is left); the survivors stay`, async (_name, c) => {
        const q = admin.createQueryRunner();
        await q.connect();
        await q.startTransaction();
        try {
          // Before the seed: notification's deferred constraint triggers would refuse a CREATE INDEX after it (55006).
          if (plan === 'nested loop forced') await q.query(c.orderIndex); // the subquery's order comes from an index: no Sort inside
          const survivors = await c.seed(q);
          if (plan === 'nested loop forced') {
            await q.query('SET LOCAL enable_hashjoin = off');
            await q.query('SET LOCAL enable_mergejoin = off');
            await q.query('SET LOCAL enable_hashagg = off');
            await q.query('SET LOCAL enable_sort = off'); // also rules out a sort-unique of the subquery as the outer side
            await q.query('SET LOCAL enable_material = off'); // no Materialize node caching the subquery on the inner side
          }
          await c.bind(q);
          if (plan === 'nested loop forced') {
            // The forced plan reproduces the bug on the PREVIOUS body (superuser, a pg_temp copy, undone by the savepoint).
            await q.query('SAVEPOINT r10_fresh');
            // sql-injection-reviewed: the body is this repository's own reviewed function text (§147 "Before"), no request data.
            await q.query(`CREATE FUNCTION pg_temp.r10_previous(${c.previous.args}) RETURNS integer LANGUAGE plpgsql SET search_path = pg_catalog, core, pg_temp AS $f$${c.previous.body}$f$`);
            const once = Number(((await q.query(c.previous.call, [BATCH, false])) as Array<{ n: number }>)[0]!.n);
            expect(once).toBeGreaterThan(BATCH);
            await q.query('ROLLBACK TO SAVEPOINT r10_fresh');
          }
          if (c.runtimeLogin) await q.query(`SELECT set_config('role', $1, true)`, [runtimeRole]);
          else await q.query('SET LOCAL ROLE crewflow_app');
          const { candidates } = ((await q.query(c.count)) as Array<{ candidates: number }>)[0]!;
          expect(candidates).toBeGreaterThanOrEqual(SEEDED);
          // N3 / N4 are system-wide: the shared database may hold other old rows, so the expectation follows the count.
          let left = candidates;
          for (let i = 0; i < 40 && left > 0; i++) {
            const n = Number(((await q.query(c.call, [BATCH, false])) as Array<{ n: number }>)[0]!.n);
            expect([i, n]).toEqual([i, Math.min(BATCH, left)]);
            left -= n;
          }
          if (left === 0) expect(Number(((await q.query(c.call, [BATCH, false])) as Array<{ n: number }>)[0]!.n)).toBe(0);
          await q.query('RESET ROLE');
          // sql-injection-reviewed: table names are fixed literals of this spec.
          const kept = ((await q.query(`SELECT id FROM core.${c.table} WHERE id = ANY($1::uuid[])`, [survivors])) as Array<{ id: string }>).map((r) => r.id);
          expect(kept.sort()).toEqual([...survivors].sort());
        } finally {
          await q.rollbackTransaction();
          await q.release();
        }
      });
    }
  });

  // ------------------------------------------------------------------------------------------- the migration

  it('the migration: down() removes the six functions, up() restores exactly the reviewed facts, up() twice refuses (rolled back)', async () => {
    const q = admin.createQueryRunner();
    await q.connect();
    await q.startTransaction();
    try {
      const migration = new RetentionPurgeFunctions1786724570000();
      await migration.down(q);
      expect(await q.query(RETENTION_FUNCTION_FACTS_SQL)).toEqual([]);
      await migration.up(q);
      expect(retentionFunctionProblems((await q.query(RETENTION_FUNCTION_FACTS_SQL)) as RetentionFunctionFact[])).toEqual([]);
      await q.query('SAVEPOINT twice');
      await expect(migration.up(q)).rejects.toThrow(/already exist/);
      await q.query('ROLLBACK TO SAVEPOINT twice');
    } finally {
      await q.rollbackTransaction();
      await q.release();
    }
    expect(retentionFunctionProblems((await admin.query(RETENTION_FUNCTION_FACTS_SQL)) as RetentionFunctionFact[])).toEqual([]);
  });
});
