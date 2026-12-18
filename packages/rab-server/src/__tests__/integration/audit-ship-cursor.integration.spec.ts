/**
 * Durable audit-shipping cursor (migration AuditShipCursor1786724400000) against the real, disposable, harness-built test
 * database. It FAILS LOUDLY, never skips, when the table is missing (first test).
 *
 * Covered: the exact reviewed state and the four seeded rows; the posture golden lines; the schema roles (no table access,
 * every write denied, EXECUTE only where granted); the real runtime login (crewflow_owner, a member of the table's owner):
 * zero rows with no tenant context, UPDATE / DELETE match nothing, INSERT and TRUNCATE refused by the guard; the advance
 * function is forward-only, horizon-capped (lag) and refuses NULLs; the lock skips a row another session holds; the
 * login-failure reader returns only pre-sign-in failures after the cursor, bounded.
 *
 * Every write happens inside a transaction that is rolled back. The admin connection is the disposable cluster's
 * superuser (fixtures only; the guard lets a superuser through); `SET LOCAL ROLE` acts as a schema role.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import {
  AUDIT_SHIP_CURSOR_EXPECTED_STATE,
  AUDIT_SHIP_CURSOR_STATE_SQL,
  AUDIT_SHIP_ZERO_ID,
  auditShipCursorProblems,
} from '../../database/typeorm/core/audit-ship-cursor-sql';
import { readSecurityPosture } from '../../database/typeorm/core/security-posture';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';

const { appUrl, adminUrl } = resolveIntegrationTestDatabase(process.env);
const GOLDEN = readFileSync(join(__dirname, '../../database/typeorm/core/security-posture.golden.txt'), 'utf8').split('\n').filter(Boolean);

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
  expect({ sql: sql.slice(0, 80), code: error?.code }).toEqual({ sql: sql.slice(0, 80), code });
}

const SNAPSHOT_SQL = `SELECT sink, stream, shipped_through_at, shipped_through_id::text AS id, lag_seconds FROM core.audit_ship_cursor ORDER BY sink, stream`;
const LOCK = `SELECT shipped_through_at, shipped_through_id::text AS id, horizon FROM core.audit_ship_cursor_lock($1, $2)`;
const ADVANCE = `SELECT core.audit_ship_cursor_advance($1, $2, $3::timestamptz, $4::uuid) AS moved`;
const LOGIN_FAILURES = `SELECT id::text AS id, email, provider FROM core.audit_ship_login_failures($1, $2)`;
const WRITE_ATTEMPTS = [
  `INSERT INTO core.audit_ship_cursor (sink, stream, shipped_through_at, shipped_through_id) VALUES ('stdout', 'audit_row', now(), '${AUDIT_SHIP_ZERO_ID}')`,
  `UPDATE core.audit_ship_cursor SET shipped_through_at = now() + interval '1 day'`,
  `DELETE FROM core.audit_ship_cursor`,
  `TRUNCATE core.audit_ship_cursor`,
];

describe('durable audit-shipping cursor (integration, migration AuditShipCursor1786724400000 applied)', () => {
  it('the cursor exists with exactly the reviewed state and its four seeded rows (fails loudly if missing)', async () => {
    await withAdmin(async (c) => {
      const [state] = (await c.query(AUDIT_SHIP_CURSOR_STATE_SQL)).rows;
      expect(state).toEqual({ ...AUDIT_SHIP_CURSOR_EXPECTED_STATE });
      expect(await auditShipCursorProblems(async (sql) => (await c.query(sql)).rows)).toEqual([]);
      const ledger = (await c.query(`SELECT name FROM core.migrations WHERE name LIKE 'AuditShipCursor%'`)).rows.map((r) => r.name);
      expect(ledger).toEqual(['AuditShipCursor1786724400000']);
      const rows = (await c.query(`SELECT sink, stream, lag_seconds FROM core.audit_ship_cursor ORDER BY sink, stream`)).rows;
      expect(rows).toEqual([
        { sink: 'file', stream: 'audit_row', lag_seconds: 600 },
        { sink: 'file', stream: 'login_failed', lag_seconds: 600 },
        { sink: 'stdout', stream: 'audit_row', lag_seconds: 600 },
        { sink: 'stdout', stream: 'login_failed', lag_seconds: 600 },
      ]);
    });
  });

  it('posture: the live audit_ship lines are exactly the golden snapshot lines', async () => {
    const live = (await readSecurityPosture(adminUrl)).filter((l) => l.includes('audit_ship'));
    const golden = GOLDEN.filter((l) => l.includes('audit_ship'));
    expect(live.length).toBeGreaterThan(0);
    expect([...live].sort()).toEqual([...golden].sort());
  });

  it('schema roles: no table access and every write denied; EXECUTE for crewflow_app / crewflow_worker only', async () => {
    await inRolledBackTx(async (c) => {
      for (const role of ['crewflow_app', 'crewflow_worker', 'crewflow']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectSqlState(c, 'SELECT * FROM core.audit_ship_cursor', [], '42501');
        for (const sql of WRITE_ATTEMPTS) await expectSqlState(c, sql, [], '42501');
        if (role === 'crewflow') {
          await expectSqlState(c, LOCK, ['stdout', 'audit_row'], '42501');
          await expectSqlState(c, ADVANCE, ['stdout', 'audit_row', new Date(0).toISOString(), AUDIT_SHIP_ZERO_ID], '42501');
          await expectSqlState(c, LOGIN_FAILURES, ['stdout', 1], '42501');
        } else {
          expect((await c.query(LOCK, ['stdout', 'audit_row'])).rows).toHaveLength(1);
          expect((await c.query(ADVANCE, ['stdout', 'audit_row', new Date(0).toISOString(), AUDIT_SHIP_ZERO_ID])).rows).toEqual([{ moved: false }]);
          await c.query(LOGIN_FAILURES, ['stdout', 1]);
        }
        await c.query('RESET ROLE');
      }
    });
  });

  it('the real runtime login, no tenant context: zero rows; UPDATE / DELETE match nothing; INSERT and TRUNCATE refused; the cursor is unchanged', async () => {
    const before = await withAdmin(async (c) => (await c.query(SNAPSHOT_SQL)).rows);
    await inRolledBackTx(async (c) => {
      expect((await c.query('SELECT current_user::text AS u')).rows[0]).toEqual({ u: 'crewflow_owner' });
      expect((await c.query('SELECT * FROM core.audit_ship_cursor')).rows).toEqual([]);
      expect((await c.query(WRITE_ATTEMPTS[1]!)).rowCount).toBe(0);
      expect((await c.query(WRITE_ATTEMPTS[2]!)).rowCount).toBe(0);
      await expectSqlState(c, WRITE_ATTEMPTS[0]!, [], '42501');
      await expectSqlState(c, WRITE_ATTEMPTS[3]!, [], '42501');
      // Not asserted: ALTER TABLE ... DISABLE TRIGGER. A member of the owner role can do whatever the owner can; that is
      // the documented residual (THREAT-MODEL: SQL running as the owner identity can move or reset a cursor).
    }, appUrl);
    expect(await withAdmin(async (c) => (await c.query(SNAPSHOT_SQL)).rows)).toEqual(before);
  });

  it('advance is forward-only, never past now() - lag, and refuses NULL arguments', async () => {
    await inRolledBackTx(async (c) => {
      // As text, not a JS Date: a Date keeps milliseconds only, so the stored key would sit just BEFORE now() - 1 hour.
      const [{ t0 }] = (await c.query(`SELECT (now() - interval '1 hour')::text AS t0`)).rows;
      await c.query(`UPDATE core.audit_ship_cursor SET shipped_through_at = $1::timestamptz, shipped_through_id = $2::uuid WHERE sink = 'stdout' AND stream = 'audit_row'`, [t0, AUDIT_SHIP_ZERO_ID]);
      await c.query('SET LOCAL ROLE crewflow_app');
      const move = async (at: string, id = AUDIT_SHIP_ZERO_ID) => (await c.query(ADVANCE, ['stdout', 'audit_row', at, id])).rows[0].moved as boolean;
      const iso = async (expr: string) => (await c.query(`SELECT (${expr})::text AS v`)).rows[0].v as string;
      // Lag 600 s: now() - 1 min is inside the lag window.
      expect(await move(await iso(`now() - interval '1 minute'`))).toBe(false);
      expect(await move(await iso(`now() + interval '1 day'`))).toBe(false);
      expect(await move(await iso(`now() - interval '2 hours'`))).toBe(false); // backwards
      expect(await move(await iso(`now() - interval '1 hour'`))).toBe(false); // equal key: not strictly after
      expect(await move(await iso(`now() - interval '1 hour'`), 'ffffffff-ffff-ffff-ffff-ffffffffffff')).toBe(true); // same time, larger id
      expect(await move(await iso(`now() - interval '20 minutes'`))).toBe(true);
      expect(await move(await iso(`now() - interval '30 minutes'`))).toBe(false); // never backwards
      await expectSqlState(c, ADVANCE, ['stdout', 'audit_row', null, AUDIT_SHIP_ZERO_ID], '22004');
      await expectSqlState(c, ADVANCE, ['stdout', 'audit_row', await iso('now()'), null], '22004');
      await expectSqlState(c, ADVANCE, [null, 'audit_row', await iso('now()'), AUDIT_SHIP_ZERO_ID], '22004');
      await c.query('RESET ROLE');
      const [row] = (await c.query(`SELECT shipped_through_at = now() - interval '20 minutes' AS at_20 FROM core.audit_ship_cursor WHERE sink = 'stdout' AND stream = 'audit_row'`)).rows;
      expect(row).toEqual({ at_20: true });
    });
  });

  it('even the owner role (SET ROLE rab_secure_owner, the documented residual) can only move a cursor forward', async () => {
    await inRolledBackTx(async (c) => {
      await c.query(`UPDATE core.audit_ship_cursor SET shipped_through_at = now() - interval '1 hour', shipped_through_id = $1::uuid WHERE sink = 'stdout' AND stream = 'audit_row'`, [AUDIT_SHIP_ZERO_ID]);
      await c.query('SET LOCAL ROLE rab_secure_owner');
      const where = ` WHERE sink = 'stdout' AND stream = 'audit_row'`;
      await expectSqlState(c, `UPDATE core.audit_ship_cursor SET shipped_through_at = now() - interval '2 hours'${where}`, [], '42501');
      await expectSqlState(c, `UPDATE core.audit_ship_cursor SET lag_seconds = 0${where}`, [], '42501');
      await expectSqlState(c, `UPDATE core.audit_ship_cursor SET stream = 'login_failed'${where}`, [], '42501');
      await expectSqlState(c, `DELETE FROM core.audit_ship_cursor${where}`, [], '42501');
      await expectSqlState(c, 'TRUNCATE core.audit_ship_cursor', [], '42501');
      expect((await c.query(`UPDATE core.audit_ship_cursor SET shipped_through_at = now() - interval '30 minutes'${where}`)).rowCount).toBe(1);
    });
  });

  it('lock: a second session skips the row another session holds (two replicas never ship the same batch)', async () => {
    await inRolledBackTx(async (a) => {
      await a.query('SET LOCAL ROLE crewflow_app');
      expect((await a.query(LOCK, ['stdout', 'audit_row'])).rows).toHaveLength(1);
      await inRolledBackTx(async (b) => {
        await b.query('SET LOCAL ROLE crewflow_app');
        expect((await b.query(LOCK, ['stdout', 'audit_row'])).rows).toEqual([]);
        expect((await b.query(LOCK, ['stdout', 'login_failed'])).rows).toHaveLength(1); // a different row is free
      });
    });
  });

  it('login failures: only pre-sign-in failures after the cursor and up to the horizon, bounded by the clamp', async () => {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await inRolledBackTx(async (c) => {
      await c.query(`UPDATE core.audit_ship_cursor SET shipped_through_at = now() - interval '30 minutes', shipped_through_id = $1::uuid, lag_seconds = 0 WHERE sink = 'stdout' AND stream = 'login_failed'`, [AUDIT_SHIP_ZERO_ID]);
      const insert = async (label: string, success: boolean, ago: string, provider: string | null) =>
        (
          await c.query(
            `INSERT INTO core.login_history (organisation_id, user_id, email, ip, user_agent, success, provider, created_at)
             VALUES (NULL, NULL, $1, NULL, NULL, $2, $3, now() - $4::interval) RETURNING id::text AS id`,
            [`${label}-${tag}@example.test`, success, provider, ago],
          )
        ).rows[0].id as string;
      const shipped = await insert('after', false, '10 minutes', null);
      const oauth = await insert('oauth', false, '5 minutes', 'google');
      const before = await insert('before', false, '1 hour', null);
      const success = await insert('success', true, '10 minutes', null);
      await c.query('SET LOCAL ROLE crewflow_app');
      const ids = (await c.query(LOGIN_FAILURES, ['stdout', 500])).rows.map((r) => r.id as string);
      expect(ids).toEqual(expect.arrayContaining([shipped, oauth]));
      expect(ids).not.toContain(before);
      expect(ids).not.toContain(success);
      expect(ids.indexOf(shipped)).toBeLessThan(ids.indexOf(oauth)); // key order
      expect((await c.query(LOGIN_FAILURES, ['stdout', 0])).rows).toHaveLength(1); // clamped up to 1
      expect((await c.query(LOGIN_FAILURES, ['stdout', 100_000])).rows.length).toBeLessThanOrEqual(500); // clamped down to 500
    });
  });
});
