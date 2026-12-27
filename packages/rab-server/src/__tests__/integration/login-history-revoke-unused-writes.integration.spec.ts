import 'reflect-metadata';

import { Client } from 'pg';

import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  LOGIN_HISTORY_REVOKE_CHECK_SQL,
  LoginHistoryRevokeFacts,
  loginHistoryRevokeProblems,
} from '../../database/typeorm/core/migrations/1786724750000-LoginHistoryRevokeUnusedWrites';
import { SeededWorkspace, seedWorkspace, sqlstateOf } from './helpers/workspace-fixtures';

/**
 * BUG-043 — LoginHistoryRevokeUnusedWrites1786724750000 (owner H136, SQL-REVIEW-DB-PRS §134). Disposable database only
 * (bootstrap superuser as TEST_DATABASE_URL_UNPOOLED).
 *
 * Grant-parity catalogue: the schema roles crewflow_app and crewflow hold exactly INSERT and SELECT on core.login_history
 * (read from the table's ACL, so no role membership can hide a grant), and the Worker's login crewflow_worker, a member of
 * crewflow_app, can no longer UPDATE or DELETE it.
 * Abuse cases (the denial, not only the happy path): crewflow_app's direct UPDATE and DELETE are refused by privilege
 * (42501), not left to RLS as "0 rows", with and without a tenant context. Still working: the INSERT every sign-in writes.
 * Not covered here, on purpose: the owner login crewflow_owner inherits rab_secure_owner, the table's owner, so its UPDATE /
 * DELETE still meet only RLS (0 rows). Refusing it per statement is the owner-pending guard (retention-SQL-DRAFT R-8).
 */
const RUN = integrationTestDatabaseReady();
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

describeIfDb('BUG-043: no schema role can UPDATE or DELETE core.login_history (1786724750000)', () => {
  const { adminUrl } = RUN ? resolveIntegrationTestDatabase(process.env) : ({} as never);
  let admin: Client;
  let app: Client; // the schema role crewflow_app (fixture superuser + SET ROLE), as in crewflow-app-copied-write-grants
  let w: SeededWorkspace; // this file's own organisation, so the with-tenant denial always has a context to bind

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    if (!(await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper) {
      throw new Error('this suite needs the disposable database bootstrap superuser as TEST_DATABASE_URL_UNPOOLED');
    }
    w = await seedWorkspace(admin, `bug043-${SFX}`); // removed by the per-file fixture cleanup
    app = new Client({ connectionString: adminUrl });
    await app.connect();
    await app.query('SET ROLE crewflow_app');
    expect((await app.query('SELECT current_user AS u')).rows[0].u).toBe('crewflow_app');
  });

  afterAll(async () => {
    await app?.end();
    await admin?.end();
  });

  /** Runs each statement in its own savepoint of one rolled-back transaction, optionally with a tenant context bound. */
  async function asApp(org: string | null, statements: readonly string[]): Promise<string[]> {
    await app.query('BEGIN');
    try {
      if (org) await app.query(`SELECT set_config('rab.organisation_id', $1, true)`, [org]);
      const codes: string[] = [];
      for (const sql of statements) {
        await app.query('SAVEPOINT s');
        codes.push(await sqlstateOf(app.query(sql)));
        await app.query('ROLLBACK TO SAVEPOINT s');
      }
      return codes;
    } finally {
      await app.query('ROLLBACK');
    }
  }

  it('catalogue: crewflow_app and crewflow hold exactly {INSERT, SELECT} (the migration post-condition holds on the live chain)', async () => {
    const [facts] = (await admin.query(LOGIN_HISTORY_REVOKE_CHECK_SQL)).rows as LoginHistoryRevokeFacts[];
    expect(facts).toEqual({ app_privs: ['INSERT', 'SELECT'], crewflow_privs: ['INSERT', 'SELECT'], app_delete: false, app_update: false });
    expect(loginHistoryRevokeProblems(facts)).toEqual([]);
  });

  it('the post-condition refuses drift (not vacuous)', () => {
    expect(loginHistoryRevokeProblems(undefined)).toEqual(['no post-condition row']);
    expect(
      loginHistoryRevokeProblems({ app_privs: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'], crewflow_privs: ['INSERT', 'SELECT'], app_delete: true, app_update: true }),
    ).toEqual([
      'crewflow_app holds ["DELETE","INSERT","SELECT","UPDATE"], expected ["INSERT","SELECT"]',
      'crewflow_app still has DELETE',
      'crewflow_app still has UPDATE',
    ]);
  });

  it("the Worker's login (crewflow_worker, a member of crewflow_app) keeps INSERT / SELECT and has no UPDATE / DELETE", async () => {
    const { rows } = await admin.query(
      `SELECT has_table_privilege('crewflow_worker', 'core.login_history', 'INSERT') AS ins,
              has_table_privilege('crewflow_worker', 'core.login_history', 'SELECT') AS sel,
              has_table_privilege('crewflow_worker', 'core.login_history', 'UPDATE') AS upd,
              has_table_privilege('crewflow_worker', 'core.login_history', 'DELETE') AS del`,
    );
    expect(rows[0]).toEqual({ ins: true, sel: true, upd: false, del: false });
  });

  it('no column-level UPDATE either: crewflow_app holds UPDATE on no column of core.login_history', async () => {
    const { rows } = await admin.query(`SELECT has_any_column_privilege('crewflow_app', 'core.login_history', 'UPDATE') AS col_update`);
    expect(rows[0]).toEqual({ col_update: false });
  });

  it('abuse: crewflow_app cannot UPDATE or DELETE login history (42501), with or without a tenant context', async () => {
    // The with-tenant case always runs: this file seeds its own organisation, and a missing fixture fails here.
    expect(w?.org).toMatch(/^[0-9a-f-]{36}$/);
    const writes = [`UPDATE core.login_history SET success = NOT success`, `DELETE FROM core.login_history`];
    expect(await asApp(null, writes)).toEqual(['42501', '42501']);
    expect(await asApp(w.org, writes)).toEqual(['42501', '42501']);
  });

  it('still working: the sign-in INSERT (no tenant context, as login writes it), rolled back', async () => {
    expect(await asApp(null, [`INSERT INTO core.login_history (email, success) VALUES ('bug043-probe@example.test', true)`])).toEqual(['ACCEPTED']);
  });
});
