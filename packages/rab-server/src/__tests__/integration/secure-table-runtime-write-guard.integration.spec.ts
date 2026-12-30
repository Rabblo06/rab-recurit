import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { QueryRunner } from 'typeorm';

import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { SecureTableRuntimeWriteGuard1786724800000 } from '../../database/typeorm/core/migrations/1786724800000-SecureTableRuntimeWriteGuard';
import {
  SECURE_TABLE_WRITE_GUARD_CHECK_SQL,
  SECURE_TABLE_WRITE_GUARD_EXPECTED,
  SECURE_TABLE_WRITE_GUARD_UP_SQL,
  SecureTableWriteGuardFacts,
  secureTableWriteGuardProblems,
} from '../../database/typeorm/core/secure-table-write-guard-sql';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { SeededWorkspace, seedWorkspace, sqlstateOf } from './helpers/workspace-fixtures';

/**
 * R-8 — SecureTableRuntimeWriteGuard1786724800000 (SQL-REVIEW-DB-PRS §137, owner H141; approved by the owner 2026-12-28 09:00). Disposable database
 * only: the application login (TEST_DATABASE_URL, crewflow_owner, the one runtime login, connected as itself) and the
 * bootstrap superuser for fixtures (TEST_DATABASE_ADMIN_URL).
 *
 * Abuse cases (the denial, not only the happy path), as the runtime login, with and without a tenant context:
 * core.login_history UPDATE / DELETE / TRUNCATE and core.user_session DELETE / TRUNCATE are refused per statement (42501,
 * by the guard itself, not left to RLS as "0 rows").
 * Still working: the sign-in INSERT into both; the session UPDATE paths (revoke, last-seen); the MFA-SESS-1 refusal is
 * unchanged; the N3 / N4 definers (rab_secure_owner) still delete; a user delete still cascades (sessions removed,
 * login_history.user_id set to NULL), because PostgreSQL runs referential actions as the referencing table's owner.
 * Catalogue: §137's post-condition holds, the deployed body is the module text, the post-condition refuses drift, and
 * the migration round-trips (down, up, up twice refuses). Every write here runs in a transaction that is rolled back.
 */
const RUN = integrationTestDatabaseReady();
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const describeIfDb = RUN ? describe : describe.skip;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const GUARD_MESSAGE = /^refused: (UPDATE|DELETE|TRUNCATE) on core\.(login_history|user_session) is only for the secure owner \(grant parity\)$/;
jest.setTimeout(120_000);

describeIfDb('R-8: the runtime login cannot UPDATE / DELETE / TRUNCATE the secure session tables (1786724800000)', () => {
  const { adminUrl, appUrl } = RUN ? resolveIntegrationTestDatabase(process.env) : ({} as never);
  let admin: Client; // bootstrap superuser: fixtures only (a superuser is exempt from the guard, as in PAY-1b)
  let runtime: Client; // the one runtime login, as itself
  let w: SeededWorkspace; // this file's own organisation (removed by the per-file fixture cleanup)

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    if (!(await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper) {
      throw new Error('this suite needs the disposable database bootstrap superuser as TEST_DATABASE_ADMIN_URL');
    }
    runtime = new Client({ connectionString: appUrl });
    await runtime.connect();
    w = await seedWorkspace(admin, `r8-${SFX}`);
  });

  afterAll(async () => {
    await runtime?.end();
    await admin?.end();
  });

  /** One rolled-back runtime transaction, optionally with a tenant context bound. */
  async function asRuntime<T>(ctx: { org: string; user?: string } | null, fn: () => Promise<T>): Promise<T> {
    await runtime.query('BEGIN');
    try {
      if (ctx) await runtime.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.user_id', $2, true)`, [ctx.org, ctx.user ?? '']);
      return await fn();
    } finally {
      await runtime.query('ROLLBACK');
    }
  }

  /** Each statement in its own savepoint: its SQLSTATE and message ('ACCEPTED' when it ran). */
  async function attempts(ctx: { org: string } | null, statements: readonly string[]): Promise<Array<{ code: string; message?: string }>> {
    return asRuntime(ctx, async () => {
      const out: Array<{ code: string; message?: string }> = [];
      for (const sql of statements) {
        await runtime.query('SAVEPOINT s');
        try {
          await runtime.query(sql);
          out.push({ code: 'ACCEPTED' });
        } catch (e) {
          out.push({ code: (e as { code?: string }).code ?? 'NO-CODE', message: (e as Error).message });
        }
        await runtime.query('ROLLBACK TO SAVEPOINT s');
      }
      return out;
    });
  }

  /** A user of this file's organisation with one live session and one login_history row (fixture superuser). */
  async function seedUserWithHistory(label: string): Promise<{ user: string; session: string; history: string }> {
    const user = (
      await admin.query(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'R8', 'Probe', 'active') RETURNING id`, [
        w.org,
        `${label}-${SFX}-${randomUUID().slice(0, 8)}@r8.invalid`,
      ])
    ).rows[0].id as string;
    const session = randomUUID();
    await admin.query(
      `INSERT INTO core.user_session (id, organisation_id, user_id, application_target, absolute_expires_at, web_session_token_hash)
       VALUES ($1, $2, $3, 'manager_web', now() + interval '1 day', $4)`,
      [session, w.org, user, randomBytes(32).toString('hex')],
    );
    const history = randomUUID();
    await admin.query(`INSERT INTO core.login_history (id, organisation_id, user_id, email, success) VALUES ($1, $2, $3, 'r8-probe@r8.invalid', true)`, [history, w.org, user]);
    return { user, session, history };
  }

  it('the runtime login is crewflow_owner, connected as itself, NOBYPASSRLS, a member of rab_secure_owner (so only the guard refuses it)', async () => {
    const { rows } = await runtime.query(
      `SELECT current_user AS u, r.rolbypassrls AS bypass, r.rolsuper AS su, pg_has_role(current_user, 'rab_secure_owner', 'USAGE') AS inherits
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(rows[0]).toEqual({ u: 'crewflow_owner', bypass: false, su: false, inherits: true });
  });

  // ------------------------------------------------------------------------------------------- catalogue

  it("catalogue: §137's post-condition holds on the live chain, and the deployed body is the module text", async () => {
    const [facts] = (await admin.query(SECURE_TABLE_WRITE_GUARD_CHECK_SQL)).rows as SecureTableWriteGuardFacts[];
    expect(facts).toEqual(SECURE_TABLE_WRITE_GUARD_EXPECTED);
    expect(secureTableWriteGuardProblems(facts)).toEqual([]);
    const { rows } = await admin.query(
      `SELECT pg_catalog.md5(p.prosrc || '|' || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '')) AS h
         FROM pg_catalog.pg_proc p WHERE p.oid = 'core.secure_table_runtime_write_guard()'::regprocedure`,
    );
    const body = SECURE_TABLE_WRITE_GUARD_UP_SQL.slice(SECURE_TABLE_WRITE_GUARD_UP_SQL.indexOf('$guard$') + 7, SECURE_TABLE_WRITE_GUARD_UP_SQL.lastIndexOf('$guard$'));
    expect(rows[0].h).toBe(md5(`${body}|`));
  });

  it('the post-condition refuses drift (not vacuous)', () => {
    expect(secureTableWriteGuardProblems(undefined)).toEqual(['no post-condition row']);
    expect(
      secureTableWriteGuardProblems({
        triggers: ['login_history:_login_history_secure_write_guard:D:58'],
        fn_owner: 'crewflow',
        fn_definer: true,
        fn_config: null,
        public_execute: true,
      }),
    ).toEqual([
      'triggers = ["login_history:_login_history_secure_write_guard:D:58"], expected ["login_history:_login_history_secure_write_guard:O:58","user_session:_user_session_secure_write_guard:O:42"]',
      'fn_owner = "crewflow", expected "rab_secure_owner"',
      'fn_definer = true, expected false',
      'fn_config = null, expected ["search_path=pg_catalog, pg_temp"]',
      'public_execute = true, expected false',
    ]);
  });

  // ------------------------------------------------------------------------------------------- abuse

  const REFUSED = [
    `UPDATE core.login_history SET success = NOT success WHERE id = '${randomUUID()}'`,
    `DELETE FROM core.login_history WHERE id = '${randomUUID()}'`,
    `TRUNCATE core.login_history`,
    `DELETE FROM core.user_session WHERE id = '${randomUUID()}'`,
    // CASCADE: core.login_handoff references user_session, so a plain TRUNCATE already stops at the FK check (0A000)
    // before any trigger fires; with CASCADE it would empty both, and the guard is what refuses it.
    `TRUNCATE core.user_session CASCADE`,
  ] as const;

  it('abuse: login_history UPDATE / DELETE / TRUNCATE and user_session DELETE / TRUNCATE get 42501 from the guard, with no tenant context', async () => {
    const out = await attempts(null, REFUSED);
    expect(out.map((r) => r.code)).toEqual(['42501', '42501', '42501', '42501', '42501']);
    for (const r of out) expect(r.message).toMatch(GUARD_MESSAGE);
  });

  it('abuse: the same five get 42501 from the guard with a tenant context bound, even when RLS would leave 0 rows', async () => {
    expect(w?.org).toMatch(/^[0-9a-f-]{36}$/);
    const out = await attempts({ org: w.org }, REFUSED);
    expect(out.map((r) => r.code)).toEqual(['42501', '42501', '42501', '42501', '42501']);
    for (const r of out) expect(r.message).toMatch(GUARD_MESSAGE);
  });

  it('abuse: a DELETE aimed at a real row of this organisation is refused before any row is touched', async () => {
    const probe = await seedUserWithHistory('abuse');
    const out = await attempts({ org: w.org }, [`DELETE FROM core.user_session WHERE id = '${probe.session}'`, `DELETE FROM core.login_history WHERE id = '${probe.history}'`]);
    expect(out.map((r) => r.code)).toEqual(['42501', '42501']);
    expect((await admin.query(`SELECT count(*)::int AS n FROM core.user_session WHERE id = $1`, [probe.session])).rows[0].n).toBe(1);
    expect((await admin.query(`SELECT count(*)::int AS n FROM core.login_history WHERE id = $1`, [probe.history])).rows[0].n).toBe(1);
  });

  // Review L-3: the other statement forms that reach a guarded DELETE / TRUNCATE. A data-changing CTE and a MERGE with a
  // DELETE action fire the BEFORE DELETE statement trigger even when no row matches; a TRUNCATE ... CASCADE from
  // core."user" reaches both tables (a privilege check or either guard may refuse first, so only the code is asserted).
  const REFUSED_FORMS = [
    `WITH d AS (DELETE FROM core.user_session WHERE false RETURNING 1) SELECT count(*) FROM d`,
    `MERGE INTO core.login_history h USING (SELECT '${randomUUID()}'::uuid AS id) s ON h.id = s.id WHEN MATCHED THEN DELETE`,
  ] as const;

  it('abuse: a DELETE inside a WITH clause and a MERGE that deletes get 42501 from the guard, with and without a tenant context', async () => {
    for (const ctx of [null, { org: w.org }]) {
      const out = await attempts(ctx, REFUSED_FORMS);
      expect(out.map((r) => r.code)).toEqual(['42501', '42501']);
      for (const r of out) expect(r.message).toMatch(GUARD_MESSAGE);
    }
  });

  it('abuse: TRUNCATE core."user" CASCADE (which would reach user_session and login_history) is refused with 42501', async () => {
    const probe = await seedUserWithHistory('truncate');
    const out = await attempts(null, [`TRUNCATE core."user" CASCADE`]);
    expect(out.map((r) => r.code)).toEqual(['42501']);
    expect((await admin.query(`SELECT count(*)::int AS n FROM core.user_session WHERE id = $1`, [probe.session])).rows[0].n).toBe(1);
  });

  it('abuse: crewflow (the migration role) is not exempt: given DELETE on user_session, the guard still refuses it (42501)', async () => {
    // crewflow holds no DELETE on core.user_session, so a bare attempt stops at the privilege check before any trigger
    // fires. The grant below exists only inside this rolled-back transaction, so the refusal seen is the guard's own.
    await admin.query('BEGIN');
    try {
      expect((await admin.query(`SELECT has_table_privilege('crewflow', 'core.user_session', 'DELETE') AS d`)).rows[0].d).toBe(false);
      await admin.query('GRANT DELETE ON core.user_session TO crewflow');
      await admin.query('SET LOCAL ROLE crewflow');
      const r = await admin.query(`DELETE FROM core.user_session WHERE false`).then(
        () => ({ code: 'ACCEPTED', message: '' }),
        (e: { code?: string; message: string }) => ({ code: e.code ?? 'NO-CODE', message: e.message }),
      );
      expect(r.code).toBe('42501');
      expect(r.message).toMatch(GUARD_MESSAGE);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  // ------------------------------------------------------------------------------------------- still working

  it('still working: the sign-in INSERT into login_history (no tenant context, as login writes it) and into user_session (tenant-bound)', async () => {
    const probe = await seedUserWithHistory('insert');
    const result = await asRuntime({ org: w.org, user: probe.user }, async () => {
      const lh = await sqlstateOf(
        runtime.query(`INSERT INTO core.login_history (id, organisation_id, user_id, email, ip, user_agent, success) VALUES ($1, NULL, NULL, 'r8-insert@r8.invalid', NULL, NULL, false)`, [
          randomUUID(),
        ]),
      );
      const us = await sqlstateOf(
        runtime.query(
          `INSERT INTO core.user_session (id, organisation_id, user_id, application_target, absolute_expires_at, web_session_token_hash)
           VALUES ($1, $2, $3, 'manager_web', now() + interval '1 day', $4)`,
          [randomUUID(), w.org, probe.user, randomBytes(32).toString('hex')],
        ),
      );
      return [lh, us];
    });
    expect(result).toEqual(['ACCEPTED', 'ACCEPTED']);
  });

  it('still working: the session UPDATE paths (last-seen, revoke) update the row; the MFA-SESS-1 refusal is unchanged', async () => {
    const probe = await seedUserWithHistory('update');
    const result = await asRuntime({ org: w.org, user: probe.user }, async () => {
      const lastSeen = (await runtime.query(`UPDATE core.user_session SET last_seen_at = now() WHERE id = $1 AND revoked_at IS NULL`, [probe.session])).rowCount;
      const revoke = (
        await runtime.query(
          `UPDATE core.user_session SET revoked_at = now(), revoked_reason = 'admin_signed_out_everywhere', security_version = security_version + 1 WHERE id = $1 AND revoked_at IS NULL`,
          [probe.session],
        )
      ).rowCount;
      await runtime.query('SAVEPOINT mfa');
      const mfa = await sqlstateOf(runtime.query(`UPDATE core.user_session SET mfa_verified_at = now() WHERE id = $1`, [probe.session]));
      await runtime.query('ROLLBACK TO SAVEPOINT mfa');
      return { lastSeen, revoke, mfa };
    });
    expect(result).toEqual({ lastSeen: 1, revoke: 1, mfa: '42501' });
  });

  it('still working: the N3 / N4 definers (rab_secure_owner) still delete, p_dry_run = false, rolled back', async () => {
    const probe = await seedUserWithHistory('definer');
    const oldSession = randomUUID();
    await admin.query(
      `INSERT INTO core.user_session (id, organisation_id, user_id, application_target, created_at, last_seen_at, absolute_expires_at, revoked_at, revoked_reason)
       VALUES ($1, $2, $3, 'staff_app', $4, $4, $5, $4, 'r8-retention')`,
      [oldSession, w.org, probe.user, ago(4000), ago(3999)],
    );
    const oldHistory = randomUUID();
    await admin.query(`INSERT INTO core.login_history (id, organisation_id, user_id, email, success, created_at) VALUES ($1, $2, NULL, 'r8-old@r8.invalid', true, $3)`, [
      oldHistory,
      w.org,
      ago(4000),
    ]);
    const left = await asRuntime(null, async () => {
      const n3 = Number((await runtime.query(`SELECT core.worker_cleanup_user_sessions(interval '30 days', 10000, false) AS n`)).rows[0].n);
      const n4 = Number((await runtime.query(`SELECT core.worker_cleanup_login_history(interval '365 days', 10000, false) AS n`)).rows[0].n);
      const session = (await admin.query(`SELECT count(*)::int AS n FROM core.user_session WHERE id = $1`, [oldSession])).rows[0].n; // other session: committed state
      const mine = await runtime.query(
        `SELECT (SELECT count(*)::int FROM core.user_session WHERE id = $1) AS s, (SELECT count(*)::int FROM core.login_history WHERE id = $2) AS h`,
        [oldSession, oldHistory],
      );
      return { n3, n4, committed: session, inTransaction: mine.rows[0] };
    });
    expect(left.n3).toBeGreaterThanOrEqual(1);
    expect(left.n4).toBeGreaterThanOrEqual(1);
    expect(left.committed).toBe(1); // rolled back below; not yet visible to another session
    expect(left.inTransaction).toEqual({ s: 0, h: 0 });
    // Rolled back: both rows are still there.
    expect((await admin.query(`SELECT count(*)::int AS n FROM core.user_session WHERE id = $1`, [oldSession])).rows[0].n).toBe(1);
    expect((await admin.query(`SELECT count(*)::int AS n FROM core.login_history WHERE id = $1`, [oldHistory])).rows[0].n).toBe(1);
  });

  it('still working: a user delete by the runtime login cascades (sessions removed, login_history.user_id set to NULL), rolled back', async () => {
    const probe = await seedUserWithHistory('cascade');
    const result = await asRuntime({ org: w.org }, async () => {
      const deleted = (await runtime.query(`DELETE FROM core."user" WHERE id = $1`, [probe.user])).rowCount;
      const r = await runtime.query(
        `SELECT (SELECT count(*)::int FROM core.user_session WHERE id = $1) AS sessions,
                (SELECT user_id FROM core.login_history WHERE id = $2) AS history_user`,
        [probe.session, probe.history],
      );
      return { deleted, ...r.rows[0] };
    });
    expect(result).toEqual({ deleted: 1, sessions: 0, history_user: null });
    expect((await admin.query(`SELECT count(*)::int AS n FROM core."user" WHERE id = $1`, [probe.user])).rows[0].n).toBe(1);
  });

  // ------------------------------------------------------------------------------------------- migration

  it('the migration: down() removes the function and both triggers, up() restores the reviewed facts, up() twice refuses (rolled back)', async () => {
    const q = { query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params as unknown[])).rows } as unknown as QueryRunner;
    const migration = new SecureTableRuntimeWriteGuard1786724800000();
    await admin.query('BEGIN');
    try {
      await migration.down(q);
      const gone = (
        await admin.query(
          `SELECT pg_catalog.to_regprocedure('core.secure_table_runtime_write_guard()') AS fn,
                  (SELECT count(*)::int FROM pg_catalog.pg_trigger WHERE tgname IN ('_login_history_secure_write_guard', '_user_session_secure_write_guard')) AS triggers`,
        )
      ).rows[0];
      expect(gone).toEqual({ fn: null, triggers: 0 });
      await migration.up(q);
      const [facts] = (await admin.query(SECURE_TABLE_WRITE_GUARD_CHECK_SQL)).rows as SecureTableWriteGuardFacts[];
      expect(secureTableWriteGuardProblems(facts)).toEqual([]);
      await admin.query('SAVEPOINT twice');
      await expect(migration.up(q)).rejects.toThrow(/already exists/);
      await admin.query('ROLLBACK TO SAVEPOINT twice');
    } finally {
      await admin.query('ROLLBACK');
    }
    const [after] = (await admin.query(SECURE_TABLE_WRITE_GUARD_CHECK_SQL)).rows as SecureTableWriteGuardFacts[];
    expect(secureTableWriteGuardProblems(after)).toEqual([]);
  });
});
