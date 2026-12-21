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
 *   T23 cost: the real claim function's plan and time at 0 / 1k pending rows, and calls 1-6 on one fresh connection at
 *       100k (claim index, < 1 s each; run on PG16, 17 and 18); per-insert overhead of the trigger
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

import { AUDIT_SHIP_TRIGGER_DEFS, auditShipTriggerProblems } from '../../database/boot-checks/audit-ship-trigger-gate';
import {
  AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1,
  AUDIT_SHIP_OUTBOX_EXPECTED_STATE,
  AUDIT_SHIP_OUTBOX_STATE_SQL,
  AUDIT_SHIP_OUTBOX_UP_SQL,
  AUDIT_LOG_TRIGGER_SQL,
  CLAIM_AUDIT_ROWS_FUNCTION_SQL,
  LOGIN_HISTORY_TRIGGER_SQL,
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

  it('start-up gate (§85.9a item 2): an enqueue trigger re-created with WHEN (false) is refused on its full definition; re-created exactly as reviewed it passes', async () => {
    await inRolledBackTx(async (c) => {
      const gate = () => auditShipTriggerProblems(async (sql) => rows(c, sql));
      expect(await gate()).toEqual([]);
      const cases = [
        { table: 'core.audit_log', trigger: 'audit_log_ship_enqueue' as const, fn: 'core.audit_ship_enqueue_audit_row()', reviewed: AUDIT_LOG_TRIGGER_SQL },
        { table: 'core.login_history', trigger: 'login_history_ship_enqueue' as const, fn: 'core.audit_ship_enqueue_login_failed()', reviewed: LOGIN_HISTORY_TRIGGER_SQL },
      ];
      for (const { table, trigger, fn, reviewed } of cases) {
        await c.query('SAVEPOINT w');
        await c.query(`DROP TRIGGER ${trigger} ON ${table}`);
        // Same name, table, timing, events, level, function and enabled state: only the WHEN clause differs.
        await c.query(`CREATE TRIGGER ${trigger} AFTER INSERT ON ${table} FOR EACH ROW WHEN (false) EXECUTE FUNCTION ${fn}`);
        const refused = await gate();
        expect(refused).toHaveLength(1);
        const found = /found "(.*)"$/.exec(refused[0]!)?.[1] ?? '';
        const entry = found.split(',').find((e) => e.includes(`.${trigger}:`)) ?? '';
        expect(entry).toMatch(new RegExp(`^[a-z_]+\\.${trigger}:O:5:core\\.audit_ship_enqueue_[a-z_]+:def=[0-9a-f]{32}$`));
        expect(entry.endsWith(`:def=${AUDIT_SHIP_TRIGGER_DEFS[trigger]}`)).toBe(false);
        // Control: re-created with the reviewed statement, the gate passes again.
        await c.query(`DROP TRIGGER ${trigger} ON ${table}`);
        await c.query(reviewed);
        expect(await gate()).toEqual([]);
        await c.query('ROLLBACK TO SAVEPOINT w');
      }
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

  it('T23 cost: the real claim function at 0 / 1k pending rows, and calls 1-6 on one fresh connection at 100k (claim index, < 1 s each); trigger overhead per audit insert', async () => {
    // What is measured is the REAL claim function (auto_explain, nested statements), never a copy of its body with constants
    // pasted in: the function plans p_limit / p_min_age_seconds as parameters, and a pasted constant LIMIT changes the plan.
    // Calls 1-6 are the first six claims on a new connection: on PG18 the SQL-function plan cache gives calls 1-5 custom
    // plans unless the function forces a generic one (§85.9a item 5), so every one of the six must use the claim index and
    // finish in under 1 s. The pasted-constant estimates are printed as evidence only (the RLS row estimate).
    const body = CLAIM_AUDIT_ROWS_FUNCTION_SQL.split('$fn$')[1]!.replace(/p_limit/g, '200').replace(/p_min_age_seconds/g, '0');
    const scanLine = (plan: string) => plan.split('\n').find((l) => /Scan.* on audit_ship_pending /.test(l))?.trim() ?? null;
    const numbers: Record<string, unknown> = {};
    type Traced = { call?: number; claimed: number; durationMs: number | null; roundTripMs: number; usesClaimIndex: boolean; scan: string | null; plan: string };
    const fill = async (c: Client, size: number) => {
      await c.query('DELETE FROM core.audit_ship_pending');
      if (size > 0) {
        await c.query(
          `INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at, enqueued_at)
           SELECT 'audit_row', gen_random_uuid(), $1, $2, now(), now() - (g || ' milliseconds')::interval FROM generate_series(1, $3) g`,
          [organisationId, SHIPPED_ACTION, size],
        );
      }
      await c.query('ANALYZE core.audit_ship_pending');
    };
    /** Superuser fixture connection with auto_explain loaded; the function itself still runs as rab_secure_owner, under its RLS. */
    const traced = <T>(fn: (c: Client, notices: string[]) => Promise<T>) =>
      inRolledBackTx(async (c) => {
        const notices: string[] = [];
        c.on('notice', (m: { message?: string }) => {
          if (m.message) notices.push(m.message);
        });
        await c.query(`LOAD 'auto_explain'`);
        return fn(c, notices);
      });
    /** One real claim call with auto_explain on for that call only (the SET LOCALs and the claim's locks roll back). */
    const tracedClaim = async (c: Client, notices: string[]): Promise<Traced> => {
      await c.query('SAVEPOINT plan');
      for (const set of ['auto_explain.log_min_duration = 0', 'auto_explain.log_analyze = on', 'auto_explain.log_buffers = on', 'auto_explain.log_nested_statements = on', 'client_min_messages = log']) {
        await c.query(`SET LOCAL ${set}`);
      }
      notices.length = 0;
      const started = process.hrtime.bigint();
      const claimed = await claimAudit(c, 200, 0);
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      await c.query('ROLLBACK TO SAVEPOINT plan');
      const plan = notices.find((m) => m.includes('LockRows')) ?? '';
      const exec = /duration: ([\d.]+) ms/.exec(plan)?.[1];
      return { claimed: claimed.length, durationMs: exec ? Number(exec) : null, roundTripMs: Math.round(ms * 100) / 100, usesClaimIndex: plan.includes('audit_ship_pending_claim_idx'), scan: scanLine(plan), plan };
    };
    const summary = (t: Traced) => ({ call: t.call, claimed: t.claimed, durationMs: t.durationMs, roundTripMs: t.roundTripMs, usesClaimIndex: t.usesClaimIndex, scan: t.scan });

    // 0 and 1k: one call each (numbers only; at this size a seq scan is a legitimate choice).
    const small = await traced(async (c, notices) => {
      const out: Record<string, Traced> = {};
      for (const size of [0, 1_000]) {
        await fill(c, size);
        out[size] = await tracedClaim(c, notices);
      }
      return out;
    });
    // 100k: calls 1-6 on a fresh connection (no claim ran on it before), then the evidence and the trigger overhead.
    const big = await traced(async (c, notices) => {
      const server = (await rows<{ v: string }>(c, `SELECT pg_catalog.current_setting('server_version') AS v`))[0]!.v;
      await fill(c, 100_000);
      const calls: Traced[] = [];
      for (let call = 1; call <= 6; call += 1) calls.push({ call, ...(await tracedClaim(c, notices)) });
      await c.query('SAVEPOINT evidence');
      const explain = async () => (await rows<{ 'QUERY PLAN': string }>(c, `EXPLAIN ${body}`)).map((r) => r['QUERY PLAN']).join('\n');
      const noRls = scanLine(await explain());
      await c.query('SET LOCAL ROLE rab_secure_owner');
      const underRls = scanLine(await explain());
      await c.query('ROLLBACK TO SAVEPOINT evidence');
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
      const insert = { rows: N, withTriggerMs: Math.round(withTrigger), withoutTriggerMs: Math.round(withoutTrigger), overheadMicrosPerRow: Math.round(((withTrigger - withoutTrigger) * 1000) / N) };
      return { server, calls, constantBody: { underRls, noRls }, insert };
    });

    numbers.server = big.server;
    numbers['claim@0'] = summary(small[0]!);
    numbers['claim@1000'] = summary(small[1_000]!);
    numbers['claim@100000'] = big.calls.map(summary);
    numbers['constantBody@100000'] = big.constantBody;
    numbers.insert = big.insert;
    // Printed before any assertion, so a failing run still reports every number and the plan of each failing call.
    /* eslint-disable no-console */
    for (const k of big.calls) {
      console.log(`T23 PG ${big.server} call ${k.call}: claimIndex=${k.usesClaimIndex} durationMs=${k.durationMs} roundTripMs=${k.roundTripMs} claimed=${k.claimed}`);
      if (!k.usesClaimIndex || k.durationMs === null || k.durationMs >= 1_000) console.log(`T23 PG ${big.server} call ${k.call} plan:\n${k.plan}`);
    }
    console.log(`T23 audit-ship outbox cost numbers: ${JSON.stringify(numbers)}`);
    /* eslint-enable no-console */

    expect(small[0]!.plan).toContain('LockRows'); // each call's own statement was captured; a missing plan fails, never skips
    expect(small[1_000]!.plan).toContain('LockRows');
    expect(small[0]!.claimed).toBe(0);
    expect(small[1_000]!.claimed).toBe(200);
    expect(big.calls.map((k) => ({ call: k.call, captured: k.plan.includes('LockRows'), claimIndex: k.usesClaimIndex, under1s: k.durationMs !== null && k.durationMs < 1_000, claimed: k.claimed }))).toEqual(
      [1, 2, 3, 4, 5, 6].map((call) => ({ call, captured: true, claimIndex: true, under1s: true, claimed: 200 })),
    );
    expect(Object.keys(numbers)).toEqual(['server', 'claim@0', 'claim@1000', 'claim@100000', 'constantBody@100000', 'insert']);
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
