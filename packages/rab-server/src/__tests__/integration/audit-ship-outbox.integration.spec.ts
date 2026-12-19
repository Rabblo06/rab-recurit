/**
 * #432 transactional outbox (migration AuditShipOutbox1786724400000, SQL approved as SQL-REVIEW §85.9) against the real,
 * disposable, harness-built test database. Every case runs; none skips (a skipped case is missing evidence).
 *
 * The approved test plan, database half (the Worker half, T5 and T14-T20, is rab-worker's
 * audit-ship-durable.integration.spec.ts):
 *   T1  a row whose transaction commits more than 10 minutes after its created_at is pending and claimable
 *   T2  the login_history variant (pre-auth failures only)
 *   T3  rollback (whole transaction and savepoint): no pending row
 *   T4  a failing trigger fails the audited statement (fail closed)
 *   T6  filter drift: the deployed WHEN list is the frozen list; every shipped action enqueues, no frozen one does
 *   T7  W2 privileges, with negative variants (each must be detected)
 *   T8  no tenant context: the runtime login reads zero rows; every schema role gets 42501
 *   T9  the owner login cannot write or truncate the pending set
 *   T10 the guard: only the defer definer's attempts + 1 passes; TRUNCATE refused
 *   T11 status: the oldest pending age and the deferred count (the 2 h alert reads it)
 *   T12 W3 purge (destination none): a 25 h row is cleared, a 23 h row stays, core.audit_log unchanged
 *   T13 the purge's 24 h floor cannot be lowered by any argument
 *   T21 the migration's lock_timeout: CREATE TRIGGER behind an open audit_log writer fails in 5 s instead of queueing
 *   T22 down() refuses while rows are pending; drained, it removes everything; up() then restores the reviewed state
 *   T23 cost numbers: claim plan and time at 0 / 1k / 100k pending rows; per-insert overhead of the trigger
 *   T24 the Phase 0b secure-owner invariants hold, and a new foreign attachment of the enqueue function is caught
 * Plus: the posture golden lines and the start-up trigger gate on the live catalog.
 *
 * Connections: the disposable cluster's superuser for fixtures (it bypasses RLS and the guard: fixtures and recovery
 * only), the real runtime login crewflow_owner for the abuse cases, `SET LOCAL ROLE` for the schema roles. Every write is
 * inside a transaction that is rolled back, except T1 / T2 (they must commit; their rows are acknowledged afterwards).
 * Other suites leave pending rows in this shared database (sink `none`, no consumer); a test that claims first deletes
 * them inside its own rolled-back transaction, so a claim sees only this test's rows.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';
import type { QueryRunner } from 'typeorm';

import { auditShipTriggerProblems } from '../../database/boot-checks/audit-ship-trigger-gate';
import {
  AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1,
  AUDIT_SHIP_OUTBOX_EXPECTED_STATE,
  AUDIT_SHIP_OUTBOX_STATE_SQL,
  AUDIT_SHIP_OUTBOX_UP_SQL,
  AUDIT_LOG_TRIGGER_SQL,
  CLAIM_AUDIT_ROWS_FUNCTION_SQL,
  auditShipOutboxProblems,
} from '../../database/typeorm/core/audit-ship-outbox-sql';
import { AuditShipOutbox1786724400000 } from '../../database/typeorm/core/migrations/1786724400000-AuditShipOutbox';
import { secureOwnerInvariantViolations } from '../../database/typeorm/core/secure-owner-invariants';
import { readSecurityPosture } from '../../database/typeorm/core/security-posture';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { SHIPPED_AUDIT_ACTIONS } from '../../engine/core-modules/audit-events/security-audit-event-catalogue';

jest.setTimeout(180_000);

const { appUrl, adminUrl } = resolveIntegrationTestDatabase(process.env);
const GOLDEN = readFileSync(join(__dirname, '../../database/typeorm/core/security-posture.golden.txt'), 'utf8').split('\n').filter(Boolean);
const SHIPPED = Object.keys(SHIPPED_AUDIT_ACTIONS).sort();
const SHIPPED_ACTION = 'user.mfa_disabled';

async function withClient<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const withAdmin = <T>(fn: (c: Client) => Promise<T>) => withClient(adminUrl, fn);

/** Runs `fn` in a transaction that is ALWAYS rolled back. */
const inRolledBackTx = <T>(fn: (c: Client) => Promise<T>, url = adminUrl) =>
  withClient(url, async (c) => {
    await c.query('BEGIN');
    try {
      return await fn(c);
    } finally {
      await c.query('ROLLBACK');
    }
  });

/** Expects `sql` to fail with `code`, leaving the surrounding transaction usable. */
async function expectSqlState(c: Client, sql: string, params: unknown[], code: string): Promise<void> {
  await c.query('SAVEPOINT expect_fail');
  let error: { code?: string } | null = null;
  try {
    await c.query(sql, params);
  } catch (e) {
    error = e as { code?: string };
  }
  await c.query('ROLLBACK TO SAVEPOINT expect_fail');
  expect({ sql: sql.slice(0, 90), code: error?.code }).toEqual({ sql: sql.slice(0, 90), code });
}

const rows = async <R = Record<string, unknown>>(c: Client, sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as R[];

async function insertAudit(c: Client, organisationId: string, action = SHIPPED_ACTION, createdAt?: string): Promise<string> {
  const [r] = createdAt
    ? await rows<{ id: string }>(c, `INSERT INTO core.audit_log (organisation_id, action, metadata, created_at) VALUES ($1, $2, '{}'::jsonb, $3::timestamptz) RETURNING id::text AS id`, [organisationId, action, createdAt])
    : await rows<{ id: string }>(c, `INSERT INTO core.audit_log (organisation_id, action, metadata) VALUES ($1, $2, '{}'::jsonb) RETURNING id::text AS id`, [organisationId, action]);
  return r!.id;
}

async function insertLogin(c: Client, opts: { organisationId?: string | null; success?: boolean; createdAt?: string } = {}): Promise<string> {
  const id = randomUUID();
  await c.query(
    `INSERT INTO core.login_history (id, organisation_id, user_id, email, success, provider${opts.createdAt ? ', created_at' : ''})
     VALUES ($1, $2, NULL, $3, $4, 'password'${opts.createdAt ? ', $5::timestamptz' : ''})`,
    [id, opts.organisationId ?? null, `t-${id}@example.test`, opts.success ?? false, ...(opts.createdAt ? [opts.createdAt] : [])],
  );
  return id;
}

const pendingOf = (c: Client, ids: string[]) =>
  rows<{ stream: string; row_id: string; organisation_id: string | null; action: string; created_at: Date; enqueued_at: Date; attempts: number; last_failure: string | null }>(
    c,
    `SELECT stream, row_id::text AS row_id, organisation_id::text AS organisation_id, action, created_at, enqueued_at, attempts, last_failure
       FROM core.audit_ship_pending WHERE row_id = ANY ($1::uuid[]) ORDER BY row_id`,
    [ids],
  );

const ack = (c: Client, stream: string, ids: string[]) => rows<{ n: number }>(c, `SELECT core.audit_ship_pending_ack($1, $2::uuid[]) AS n`, [stream, ids]);
const claimAudit = (c: Client, limit = 500, minAge = 0) =>
  rows<{ row_id: string; organisation_id: string; action: string; attempts: number }>(c, `SELECT row_id::text AS row_id, organisation_id::text AS organisation_id, action, attempts FROM core.audit_ship_pending_claim_audit_rows($1, $2)`, [limit, minAge]);
const status = (c: Client) =>
  rows<{ stream: string; pending: string; deferred: string; oldest_age_seconds: string; max_attempts: number }>(c, `SELECT * FROM core.audit_ship_pending_status()`);

/** Minimal QueryRunner for running the real migration class on one pg client (its up() / down() only call query()). */
const runnerOn = (c: Client) => ({ query: async (sql: string, params?: unknown[]) => (await c.query(sql, params)).rows }) as unknown as QueryRunner;

let organisationId: string;

beforeAll(async () => {
  organisationId = await withAdmin(async (c) => (await rows<{ id: string }>(c, `INSERT INTO core.organisation (name, slug) VALUES ($1::text, $1::text) RETURNING id::text AS id`, [`aso-${randomUUID()}`]))[0]!.id);
});

describe('#432 audit-ship outbox (integration, migration AuditShipOutbox1786724400000 applied)', () => {
  it('state: exactly the reviewed table / policies / triggers / functions / ACL, and the W2 effective privileges (fails loudly if missing)', async () => {
    await withAdmin(async (c) => {
      const [state] = await rows(c, AUDIT_SHIP_OUTBOX_STATE_SQL);
      expect(state).toEqual({ ...AUDIT_SHIP_OUTBOX_EXPECTED_STATE });
      expect(await auditShipOutboxProblems(async (sql) => rows(c, sql), { requireOwnerLogin: true })).toEqual([]);
      expect((await rows<{ name: string }>(c, `SELECT name FROM core.migrations WHERE name LIKE 'AuditShip%'`)).map((r) => r.name)).toEqual(['AuditShipOutbox1786724400000']);
    });
  });

  it('posture: the live audit_ship lines are exactly the golden snapshot lines', async () => {
    const live = (await readSecurityPosture(adminUrl)).filter((l) => l.includes('audit_ship'));
    const golden = GOLDEN.filter((l) => l.includes('audit_ship'));
    expect(golden.length).toBeGreaterThan(0);
    expect([...live].sort()).toEqual([...golden].sort());
  });

  it('start-up gate: the live catalog passes; a DISABLEd or REPLICA-only enqueue trigger is refused', async () => {
    await inRolledBackTx(async (c) => {
      const gate = () => auditShipTriggerProblems(async (sql) => rows(c, sql));
      expect(await gate()).toEqual([]);
      await c.query('SAVEPOINT g');
      await c.query('ALTER TABLE core.audit_log DISABLE TRIGGER audit_log_ship_enqueue');
      expect((await gate()).join(' ')).toMatch(/audit_log_ship_enqueue:D/);
      await c.query('ROLLBACK TO SAVEPOINT g');
      await c.query('ALTER TABLE core.login_history ENABLE REPLICA TRIGGER login_history_ship_enqueue');
      expect((await gate()).join(' ')).toMatch(/login_history_ship_enqueue:R/);
      await c.query('ROLLBACK TO SAVEPOINT g');
      await c.query('DROP TRIGGER login_history_ship_enqueue ON core.login_history');
      expect((await gate()).length).toBeGreaterThan(0);
    });
  });

  it('T1 a transaction that commits more than 10 minutes after its created_at still leaves its pending row (age counts from enqueue)', async () => {
    const id = await withAdmin(async (c) => {
      await c.query('BEGIN');
      // created_at is the transaction START (now()); a transaction open for 15 minutes writes a created_at 15 minutes old.
      const rowId = await insertAudit(c, organisationId, SHIPPED_ACTION, new Date(Date.now() - 15 * 60_000).toISOString());
      await c.query('COMMIT');
      return rowId;
    });
    try {
      await withAdmin(async (c) => {
        const [p] = await pendingOf(c, [id]);
        expect(p).toMatchObject({ stream: 'audit_row', row_id: id, organisation_id: organisationId, action: SHIPPED_ACTION, attempts: 0, last_failure: null });
        expect(Date.now() - new Date(p!.created_at).getTime()).toBeGreaterThan(14 * 60_000);
        expect(Date.now() - new Date(p!.enqueued_at).getTime()).toBeLessThan(5 * 60_000);
        await c.query('BEGIN');
        await c.query(`DELETE FROM core.audit_ship_pending WHERE row_id <> $1::uuid`, [id]); // fixture, rolled back
        expect((await claimAudit(c, 500, 300)).map((r) => r.row_id)).not.toContain(id); // younger than the 300 s claim age
        expect((await claimAudit(c, 500, 0)).map((r) => r.row_id)).toEqual([id]); // claimable at any created_at
        await c.query('ROLLBACK');
      });
    } finally {
      await withAdmin((c) => ack(c, 'audit_row', [id]));
    }
  });

  it('T2 a pre-auth failed login is pending (stream login_failed, no organisation); a success or an organisation login is not', async () => {
    const ids = await withAdmin(async (c) => {
      await c.query('BEGIN');
      const preAuth = await insertLogin(c, { createdAt: new Date(Date.now() - 15 * 60_000).toISOString() });
      const success = await insertLogin(c, { success: true });
      const inOrg = await insertLogin(c, { organisationId });
      await c.query('COMMIT');
      return { preAuth, success, inOrg };
    });
    try {
      await withAdmin(async (c) => {
        const pending = await pendingOf(c, [ids.preAuth, ids.success, ids.inOrg]);
        expect(pending.map((p) => [p.row_id, p.stream, p.organisation_id, p.action])).toEqual([[ids.preAuth, 'login_failed', null, 'auth.login_failed']]);
        await c.query('BEGIN');
        await c.query(`DELETE FROM core.audit_ship_pending WHERE row_id <> $1::uuid`, [ids.preAuth]);
        const claimed = await rows(c, `SELECT row_id::text AS row_id, email, provider FROM core.audit_ship_pending_claim_login_failures(500, 0)`);
        expect(claimed).toEqual([{ row_id: ids.preAuth, email: `t-${ids.preAuth}@example.test`, provider: 'password' }]);
        await c.query('ROLLBACK');
      });
    } finally {
      await withAdmin((c) => ack(c, 'login_failed', [ids.preAuth]));
    }
  });

  it('T3 rollback: a rolled-back transaction and a rolled-back savepoint leave no pending row', async () => {
    const rolledBack = await withAdmin(async (c) => {
      await c.query('BEGIN');
      const id = await insertAudit(c, organisationId);
      expect(await pendingOf(c, [id])).toHaveLength(1); // same transaction
      await c.query('ROLLBACK');
      return id;
    });
    const viaSavepoint = await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SAVEPOINT s');
      const id = await insertAudit(c, organisationId);
      await c.query('ROLLBACK TO SAVEPOINT s');
      await c.query('COMMIT');
      return id;
    });
    await withAdmin(async (c) => {
      expect(await pendingOf(c, [rolledBack, viaSavepoint])).toEqual([]);
      expect(await rows(c, `SELECT id FROM core.audit_log WHERE id = ANY ($1::uuid[])`, [[rolledBack, viaSavepoint]])).toEqual([]);
    });
  });

  it('T4 a failing enqueue fails the audited statement: no audit row without its pending row', async () => {
    await inRolledBackTx(async (c) => {
      await c.query(`ALTER TABLE core.audit_ship_pending ADD CONSTRAINT t4_probe CHECK (false) NOT VALID`);
      const marker = randomUUID();
      await expectSqlState(c, `INSERT INTO core.audit_log (organisation_id, action, metadata) VALUES ($1, $2, $3::jsonb)`, [organisationId, SHIPPED_ACTION, JSON.stringify({ marker })], '23514');
      await expectSqlState(c, `INSERT INTO core.login_history (organisation_id, email, success) VALUES (NULL, $1, false)`, [`t4-${marker}@example.test`], '23514');
      expect(await rows(c, `SELECT id FROM core.audit_log WHERE metadata->>'marker' = $1`, [marker])).toEqual([]);
    });
  });

  it('T6 filter drift: the deployed WHEN list is the frozen list; every shipped action enqueues, no frozen one does, an unknown one does', async () => {
    await inRolledBackTx(async (c) => {
      const [{ def }] = await rows<{ def: string }>(c, `SELECT pg_catalog.pg_get_triggerdef(t.oid) AS def FROM pg_catalog.pg_trigger t WHERE t.tgname = 'audit_log_ship_enqueue'`);
      const deployed = [...def.matchAll(/'([^']+)'::text/g)].map((m) => m[1]);
      expect(deployed).toEqual([...AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1]);
      const shipped: string[] = [];
      for (const action of SHIPPED) shipped.push(await insertAudit(c, organisationId, action));
      const frozen: string[] = [];
      for (const action of AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1) frozen.push(await insertAudit(c, organisationId, action));
      const unknown = await insertAudit(c, organisationId, 'test.unclassified_action');
      expect((await pendingOf(c, shipped)).length).toBe(SHIPPED.length);
      expect(await pendingOf(c, frozen)).toEqual([]);
      expect(await pendingOf(c, [unknown])).toHaveLength(1); // O1 (a): fail closed
    });
  });

  it('T7 W2: the effective-privilege check passes, and catches a grant, a lost FORCE, a disabled trigger and a re-owned function', async () => {
    await inRolledBackTx(async (c) => {
      const problems = () => auditShipOutboxProblems(async (sql) => rows(c, sql), { requireOwnerLogin: true });
      expect(await problems()).toEqual([]);
      const variants = [
        'GRANT EXECUTE ON FUNCTION core.audit_ship_pending_ack(text, uuid[]) TO crewflow_app',
        'GRANT EXECUTE ON FUNCTION core.audit_ship_pending_status() TO PUBLIC',
        'GRANT SELECT ON core.audit_ship_pending TO crewflow',
        'GRANT DELETE ON core.audit_ship_pending TO crewflow_worker',
        'ALTER TABLE core.audit_ship_pending NO FORCE ROW LEVEL SECURITY',
        'ALTER TABLE core.audit_log DISABLE TRIGGER audit_log_ship_enqueue',
        'ALTER TABLE core.login_history DISABLE TRIGGER login_history_ship_enqueue',
        'ALTER FUNCTION core.audit_ship_pending_purge_unshipped(integer) OWNER TO crewflow',
        'DROP POLICY audit_ship_pending_runtime_deny ON core.audit_ship_pending',
      ];
      for (const sql of variants) {
        await c.query('SAVEPOINT v');
        await c.query(sql);
        expect({ sql, detected: (await problems()).length > 0 }).toEqual({ sql, detected: true });
        await c.query('ROLLBACK TO SAVEPOINT v');
      }
      expect(await problems()).toEqual([]);
    });
    // The runtime login can call the definers (through rab_secure_owner ownership, no grant).
    await withClient(appUrl, async (c) => {
      expect((await rows<{ u: string }>(c, 'SELECT current_user::text AS u'))[0]).toEqual({ u: 'crewflow_owner' });
      expect((await status(c)).map((s) => s.stream)).toEqual(['audit_row', 'login_failed']);
    });
  });

  it('T8 no tenant context: the runtime login reads zero pending rows; crewflow_app / crewflow_worker / crewflow get 42501 on the table and the definers', async () => {
    await inRolledBackTx(async (c) => {
      await insertAudit(c, organisationId);
      expect(Number((await status(c)).find((s) => s.stream === 'audit_row')!.pending)).toBeGreaterThan(0);
      for (const role of ['crewflow_app', 'crewflow_worker', 'crewflow']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectSqlState(c, 'SELECT * FROM core.audit_ship_pending', [], '42501');
        await expectSqlState(c, 'SELECT * FROM core.audit_ship_pending_status()', [], '42501');
        await expectSqlState(c, 'SELECT * FROM core.audit_ship_pending_claim_audit_rows(1, 0)', [], '42501');
        await expectSqlState(c, `SELECT core.audit_ship_pending_ack('audit_row', ARRAY[]::uuid[])`, [], '42501');
        await expectSqlState(c, 'SELECT core.audit_ship_pending_purge_unshipped(1)', [], '42501');
        await c.query('RESET ROLE');
      }
    });
    // The real runtime login, no tenant context, while at least one row is committed and pending.
    const id = await withAdmin(async (c) => insertAudit(c, organisationId));
    try {
      await withClient(appUrl, async (c) => {
        expect(await rows(c, 'SELECT * FROM core.audit_ship_pending')).toEqual([]);
        expect(await rows(c, 'SELECT count(*)::int AS n FROM core.audit_ship_pending')).toEqual([{ n: 0 }]);
      });
      await withAdmin(async (c) => expect(await pendingOf(c, [id])).toHaveLength(1));
    } finally {
      await withAdmin((c) => ack(c, 'audit_row', [id]));
    }
  });

  it('T9 the owner login cannot write, rewrite, delete or truncate pending rows directly', async () => {
    const id = await withAdmin(async (c) => {
      await c.query('BEGIN');
      const rowId = await insertAudit(c, organisationId);
      await c.query('COMMIT');
      return rowId;
    });
    try {
      await inRolledBackTx(async (c) => {
        await expectSqlState(c, `INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at) VALUES ('audit_row', $1, $2, 'x.y', now())`, [randomUUID(), organisationId], '42501');
        expect((await c.query(`UPDATE core.audit_ship_pending SET attempts = attempts + 1 WHERE row_id = $1`, [id])).rowCount).toBe(0);
        expect((await c.query(`DELETE FROM core.audit_ship_pending WHERE row_id = $1`, [id])).rowCount).toBe(0);
        expect((await c.query(`DELETE FROM core.audit_ship_pending`)).rowCount).toBe(0);
        await expectSqlState(c, 'TRUNCATE core.audit_ship_pending', [], '42501');
      }, appUrl);
      await withAdmin(async (c) => expect(await pendingOf(c, [id])).toHaveLength(1));
    } finally {
      await withAdmin((c) => ack(c, 'audit_row', [id]));
    }
  });

  it('T10 the guard: as rab_secure_owner only attempts + 1 (with a reason) passes; identity, counts backwards and TRUNCATE are refused; the defer definer works', async () => {
    await inRolledBackTx(async (c) => {
      const id = await insertAudit(c, organisationId);
      await c.query('SET LOCAL ROLE rab_secure_owner');
      for (const sql of [
        `UPDATE core.audit_ship_pending SET action = 'x.y' WHERE row_id = $1`,
        `UPDATE core.audit_ship_pending SET row_id = gen_random_uuid() WHERE row_id = $1`,
        `UPDATE core.audit_ship_pending SET created_at = now() - interval '1 day' WHERE row_id = $1`,
        `UPDATE core.audit_ship_pending SET enqueued_at = now() - interval '1 day' WHERE row_id = $1`,
        `UPDATE core.audit_ship_pending SET attempts = attempts + 2, last_attempt_at = now(), last_failure = 'build_failed' WHERE row_id = $1`,
      ]) {
        await expectSqlState(c, sql, [id], '42501');
      }
      await expectSqlState(c, `UPDATE core.audit_ship_pending SET attempts = attempts + 1 WHERE row_id = $1`, [id], '23514'); // no reason: CHECK
      await expectSqlState(c, 'TRUNCATE core.audit_ship_pending', [], '42501');
      await c.query('RESET ROLE');
      expect(await rows(c, `SELECT core.audit_ship_pending_defer('audit_row', ARRAY[$1]::uuid[], 'row_not_found') AS n`, [id])).toEqual([{ n: 1 }]);
      await expectSqlState(c, `SELECT core.audit_ship_pending_defer('audit_row', ARRAY[$1]::uuid[], 'made_up')`, [id], '22023');
      const [p] = await pendingOf(c, [id]);
      expect(p).toMatchObject({ attempts: 1, last_failure: 'row_not_found' });
      await c.query('SET LOCAL ROLE rab_secure_owner');
      await expectSqlState(c, `UPDATE core.audit_ship_pending SET attempts = attempts - 1 WHERE row_id = $1`, [id], '42501');
    });
  });

  it('T11 status reports the oldest pending age and the deferred count per stream (aggregates only)', async () => {
    await inRolledBackTx(async (c) => {
      await c.query('DELETE FROM core.audit_ship_pending');
      const old = await insertAudit(c, organisationId);
      await insertAudit(c, organisationId);
      await c.query(`UPDATE core.audit_ship_pending SET enqueued_at = now() - interval '3 hours' WHERE row_id = $1`, [old]); // superuser fixture
      await c.query(`SELECT core.audit_ship_pending_defer('audit_row', ARRAY[$1]::uuid[], 'build_failed')`, [old]);
      const s = await status(c);
      expect(Object.keys(s[0]!).sort()).toEqual(['deferred', 'max_attempts', 'oldest_age_seconds', 'oldest_enqueued_at', 'pending', 'stream']);
      const audit = s.find((r) => r.stream === 'audit_row')!;
      expect({ pending: audit.pending, deferred: audit.deferred, max_attempts: audit.max_attempts }).toEqual({ pending: '2', deferred: '1', max_attempts: 1 });
      expect(Number(audit.oldest_age_seconds)).toBeGreaterThan(7200);
      expect(s.find((r) => r.stream === 'login_failed')).toMatchObject({ pending: '0', deferred: '0', oldest_age_seconds: '0' });
    });
  });

  it('T12 W3 purge (destination none): a 25 h pending row is cleared, a 23 h one stays; core.audit_log is unchanged', async () => {
    await inRolledBackTx(async (c) => {
      await c.query('DELETE FROM core.audit_ship_pending');
      const old = await insertAudit(c, organisationId);
      const young = await insertAudit(c, organisationId);
      await c.query(`UPDATE core.audit_ship_pending SET enqueued_at = now() - interval '25 hours' WHERE row_id = $1`, [old]);
      await c.query(`UPDATE core.audit_ship_pending SET enqueued_at = now() - interval '23 hours' WHERE row_id = $1`, [young]);
      expect(await rows(c, 'SELECT core.audit_ship_pending_purge_unshipped(1000) AS n')).toEqual([{ n: 1 }]);
      expect((await pendingOf(c, [old, young])).map((p) => p.row_id)).toEqual([young]);
      expect((await rows(c, `SELECT id::text AS id FROM core.audit_log WHERE id = ANY ($1::uuid[]) ORDER BY id`, [[old, young]])).map((r) => r.id)).toEqual([old, young].sort());
    });
  });

  it('T13 the 24 h floor holds for every argument (NULL, negative, huge) and for rows just under it', async () => {
    await inRolledBackTx(async (c) => {
      await c.query('DELETE FROM core.audit_ship_pending');
      const a = await insertAudit(c, organisationId);
      const b = await insertAudit(c, organisationId);
      await c.query(`UPDATE core.audit_ship_pending SET enqueued_at = now() - interval '23 hours 59 minutes' WHERE row_id = $1`, [a]);
      for (const limit of [null, -5, 0, 1, 10_000, 2_000_000_000]) {
        expect(await rows(c, 'SELECT core.audit_ship_pending_purge_unshipped($1) AS n', [limit])).toEqual([{ n: 0 }]);
      }
      expect(await pendingOf(c, [a, b])).toHaveLength(2);
    });
  });

  it('T21 lock_timeout: CREATE TRIGGER behind an open audit_log writer fails with 55P03 within the 5 s limit instead of queueing', async () => {
    await withAdmin(async (writer) => {
      await writer.query('BEGIN');
      await insertAudit(writer, organisationId); // holds ROW EXCLUSIVE on core.audit_log until it ends
      try {
        await inRolledBackTx(async (c) => {
          await c.query(AUDIT_SHIP_OUTBOX_UP_SQL[0]!); // the migration's own first statement: lock_timeout 5 s, transaction-local
          expect(AUDIT_SHIP_OUTBOX_UP_SQL[0]).toMatch(/lock_timeout', '5s'/);
          const started = Date.now();
          await expectSqlState(c, AUDIT_LOG_TRIGGER_SQL.replace('audit_log_ship_enqueue', 't21_probe'), [], '55P03');
          const waited = Date.now() - started;
          expect(waited).toBeGreaterThanOrEqual(4_500);
          expect(waited).toBeLessThan(30_000);
        });
      } finally {
        await writer.query('ROLLBACK');
      }
    });
  });

  it('T22 down() refuses while rows are pending; drained, it removes every object; up() restores exactly the reviewed state (rolled back)', async () => {
    const migration = new AuditShipOutbox1786724400000();
    await inRolledBackTx(async (c) => {
      await insertAudit(c, organisationId);
      await c.query('SAVEPOINT d');
      await expect(migration.down(runnerOn(c))).rejects.toThrow(/still pending shipment\. Refusing down\(\)/);
      await c.query('ROLLBACK TO SAVEPOINT d');
      await c.query('DELETE FROM core.audit_ship_pending'); // drained (fixture)
      await migration.down(runnerOn(c));
      expect(await rows(c, `SELECT pg_catalog.to_regclass('core.audit_ship_pending') AS t`)).toEqual([{ t: null }]);
      expect(await rows(c, `SELECT tgname FROM pg_catalog.pg_trigger WHERE tgname IN ('audit_log_ship_enqueue', 'login_history_ship_enqueue')`)).toEqual([]);
      const marker = randomUUID();
      await c.query(`INSERT INTO core.audit_log (organisation_id, action, metadata) VALUES ($1, $2, $3::jsonb)`, [organisationId, SHIPPED_ACTION, JSON.stringify({ marker })]); // audited actions keep working without the outbox
      await migration.up(runnerOn(c));
      const [state] = await rows(c, AUDIT_SHIP_OUTBOX_STATE_SQL);
      expect(state).toEqual({ ...AUDIT_SHIP_OUTBOX_EXPECTED_STATE });
      const after = await insertAudit(c, organisationId); // the boundary: every row after up() is pending
      expect(await pendingOf(c, [after])).toHaveLength(1);
      await c.query('SAVEPOINT twice');
      await expect(migration.up(runnerOn(c))).rejects.toThrow(/already exists\. Refusing/);
      await c.query('ROLLBACK TO SAVEPOINT twice');
    });
  });

  it('T23 cost: claim plan and time at 0 / 1k / 100k pending rows; trigger overhead per audit insert (numbers printed for the report)', async () => {
    const body = CLAIM_AUDIT_ROWS_FUNCTION_SQL.split('$fn$')[1]!.replace(/p_limit/g, '200').replace(/p_min_age_seconds/g, '0');
    const numbers: Record<string, unknown> = {};
    // The plan asserted below is the one the REAL claim function runs (auto_explain, nested statements), not a copy of its
    // body with constants pasted in: a SQL function is planned with p_limit / p_min_age_seconds as parameters (unknown at
    // plan time on PG16/17; custom-then-generic plan cache on PG18), and a pasted constant LIMIT changes the planner's choice.
    // The pasted-constant plans are still printed (estimate lines only) as evidence of the RLS row estimate.
    const notices: string[] = [];
    const onNotice = (m: { message?: string }) => {
      if (m.message) notices.push(m.message);
    };
    const scanLine = (plan: string) => plan.split('\n').find((l) => /Scan.* on audit_ship_pending /.test(l))?.trim() ?? null;
    await inRolledBackTx(async (c) => {
      c.on('notice', onNotice);
      await c.query(`LOAD 'auto_explain'`); // fixture superuser only; the function still runs as rab_secure_owner, under its RLS
      await c.query('DELETE FROM core.audit_ship_pending');
      for (const size of [0, 1_000, 100_000]) {
        const have = Number((await rows<{ n: string }>(c, 'SELECT count(*)::text AS n FROM core.audit_ship_pending'))[0]!.n);
        if (size > have) {
          await c.query(
            `INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at, enqueued_at)
             SELECT 'audit_row', gen_random_uuid(), $1, $2, now(), now() - (g || ' milliseconds')::interval FROM generate_series(1, $3) g`,
            [organisationId, SHIPPED_ACTION, size - have],
          );
          await c.query('ANALYZE core.audit_ship_pending');
        }
        // 1. The real function's own plan and time (auto_explain on, for this one call only: the SET LOCALs roll back).
        await c.query('SAVEPOINT plan');
        for (const set of ['auto_explain.log_min_duration = 0', 'auto_explain.log_analyze = on', 'auto_explain.log_buffers = on', 'auto_explain.log_nested_statements = on', 'client_min_messages = log']) {
          await c.query(`SET LOCAL ${set}`);
        }
        notices.length = 0;
        await claimAudit(c, 200, 0);
        await c.query('ROLLBACK TO SAVEPOINT plan'); // release the claim's locks and the auto_explain settings
        const plan = notices.find((m) => m.includes('LockRows')) ?? '';
        expect(plan).toContain('LockRows'); // the claim's own statement was captured; a missing plan fails, never skips
        const exec = /duration: ([\d.]+) ms/.exec(plan)?.[1];
        // 2. The same call, uninstrumented, for the round trip.
        const started = process.hrtime.bigint();
        const claimed = await claimAudit(c, 200, 0);
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        await c.query('ROLLBACK TO SAVEPOINT plan');
        // 3. Evidence only (not asserted): the body with constants pasted in, estimated under RLS and as the superuser (no RLS).
        let constantBody: Record<string, string | null> | undefined;
        if (size === 100_000) {
          const explain = async () => (await rows<{ 'QUERY PLAN': string }>(c, `EXPLAIN ${body}`)).map((r) => r['QUERY PLAN']).join('\n');
          const noRls = scanLine(await explain());
          await c.query('SET LOCAL ROLE rab_secure_owner');
          const underRls = scanLine(await explain());
          await c.query('ROLLBACK TO SAVEPOINT plan');
          constantBody = { underRls, noRls };
        }
        numbers[`claim@${size}`] = {
          claimed: claimed.length,
          executionMs: exec ? Number(exec) : null,
          roundTripMs: Math.round(ms * 100) / 100,
          usesClaimIndex: plan.includes('audit_ship_pending_claim_idx'),
          functionScan: scanLine(plan),
          ...(constantBody ? { constantBody } : {}),
        };
        if (size === 100_000 && !plan.includes('audit_ship_pending_claim_idx')) console.log(`T23 claim plan at 100k:\n${plan}`); // eslint-disable-line no-console
        expect(claimed.length).toBe(Math.min(size, 200));
        if (size === 100_000) {
          expect(plan).toContain('audit_ship_pending_claim_idx');
          expect(Number(exec)).toBeLessThan(1_000);
        }
      }
      const N = 2_000;
      const insertMany = async () => {
        const started = process.hrtime.bigint();
        await c.query(`INSERT INTO core.audit_log (organisation_id, action, metadata) SELECT $1, $2, '{}'::jsonb FROM generate_series(1, $3)`, [organisationId, SHIPPED_ACTION, N]);
        return Number(process.hrtime.bigint() - started) / 1e6;
      };
      await insertMany(); // warm-up
      const withTrigger = await insertMany();
      await c.query('ALTER TABLE core.audit_log DISABLE TRIGGER audit_log_ship_enqueue');
      const withoutTrigger = await insertMany();
      numbers.insert = {
        rows: N,
        withTriggerMs: Math.round(withTrigger),
        withoutTriggerMs: Math.round(withoutTrigger),
        overheadMicrosPerRow: Math.round(((withTrigger - withoutTrigger) * 1000) / N),
      };
    });
    // eslint-disable-next-line no-console
    console.log(`T23 audit-ship outbox cost numbers: ${JSON.stringify(numbers)}`);
    expect(Object.keys(numbers)).toEqual(['claim@0', 'claim@1000', 'claim@100000', 'insert']);
  });

  it('T24 secure-owner invariants: nothing about the outbox is flagged; a new attachment of the enqueue function on another table is caught', async () => {
    await inRolledBackTx(async (c) => {
      const all = await secureOwnerInvariantViolations(async (sql) => rows(c, sql));
      expect(all.filter((v) => v.includes('audit_ship'))).toEqual([]);
      if (all.length) console.warn(`T24: unrelated secure-owner violations in the shared test database: ${all.join('; ')}`); // eslint-disable-line no-console
      await c.query('CREATE TRIGGER t24_probe AFTER INSERT ON core.email_outbox FOR EACH ROW EXECUTE FUNCTION core.audit_ship_enqueue_audit_row()');
      const after = await secureOwnerInvariantViolations(async (sql) => rows(c, sql));
      expect(after.filter((v) => v.includes('t24_probe'))).toHaveLength(1);
    });
  });
});
