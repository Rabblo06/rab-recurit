import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { UUID_V7_DEFAULT_TABLES } from '../../database/typeorm/core/uuid-v7-sql';

/**
 * Phase D-4 (owner 2027-01-01 03:10; SQL-REVIEW-DB-PRS.md §103 / §176) on the test database built from the migration
 * chain: UuidV7RowIdDefaults1786725000000 gave exactly the 11 busy core tables a version-7 `id` default and changed
 * nothing else. Every write here runs inside a transaction that is ALWAYS rolled back, so the shared test database is left
 * as it was. (PG16 here; uuid-v7-majors-check.ts runs the same migration SQL on 16, 17 and 18 in ci-migration-security.)
 *
 *  - catalog: the 11 defaults are core.uuid_v7(); user_session.id (the JWT sid) has no default; refresh_token.family_id
 *    none; worker_due_work.id, every universal_identifier (the metadata v4/v8 CHECK) and the small tables keep
 *    gen_random_uuid();
 *  - the function: not SECURITY DEFINER, search_path pinned, owner rab_secure_owner, PUBLIC has no EXECUTE, the runtime
 *    login can EXECUTE it; crewflow_app and crewflow cannot redefine it (crewflow_owner inherits rab_secure_owner and
 *    could, the owner-accepted §2 persistence risk that the semantic posture body hash catches);
 *  - a new row in EACH of the 11 tables gets a version-7 id (inserted by the disposable cluster's superuser with FK
 *    triggers and CHECK constraints out of the way inside the rolled-back transaction: the test is about the default);
 *  - abuse case (CLAUDE.md testing floor): with a row inserted in each of the 11 tables first (so the zero is not an empty
 *    table), the runtime login with no tenant context bound reads zero rows from each (their RLS is unchanged).
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(180_000);

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A placeholder value for a NOT NULL column without a default, by its formatted type (inside a rolled-back transaction). */
function placeholder(type: string): string {
  if (type === 'uuid') return 'gen_random_uuid()';
  if (/^(text|character varying|citext|public\.citext)/.test(type)) return `'x'`;
  if (/^(integer|bigint|smallint|numeric|real|double precision)/.test(type)) return '0';
  if (type === 'boolean') return 'false';
  if (/^timestamp/.test(type)) return 'now()';
  if (type === 'date') return 'current_date';
  if (type === 'jsonb' || type === 'json') return `'{}'`;
  if (type === 'inet') return `'127.0.0.1'`;
  if (type === 'bytea') return `'\\x00'::bytea`;
  if (type.endsWith('[]')) return `'{}'`;
  throw new Error(`no placeholder for column type ${type}`);
}

describeIfDb('D-4 UUID v7 row-id defaults (SQL-REVIEW §103)', () => {
  const { adminUrl, appUrl } = RUN ? resolveIntegrationTestDatabase(process.env) : ({} as never);
  const client = (connectionString: string) => new Client({ connectionString, connectionTimeoutMillis: 15_000 });
  let admin: Client;

  beforeAll(async () => {
    admin = client(adminUrl);
    await admin.connect();
  });
  afterAll(async () => {
    await admin?.end();
  });

  const defaultOf = async (table: string, column: string): Promise<string | null> => {
    const { rows } = await admin.query(
      `SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expr
         FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = pg_catalog.to_regclass($1) AND a.attname = $2 AND NOT a.attisdropped`,
      [`core.${table}`, column],
    );
    if (rows.length !== 1) throw new Error(`core.${table}.${column} not found`);
    return rows[0].expr;
  };

  /**
   * Inserts one row into each of the 11 tables, as the disposable cluster's superuser, inside the CALLER's open transaction
   * (which the caller always rolls back): FK triggers off (session_replication_role = replica) and CHECK constraints dropped
   * for the transaction, placeholder values for NOT NULL columns without a default. Returns the new id per table.
   */
  const insertOneRowEach = async (): Promise<Record<string, string>> => {
    const got: Record<string, string> = {};
    await admin.query(`SET LOCAL session_replication_role = replica`);
    for (const t of UUID_V7_DEFAULT_TABLES) {
      const checks = await admin.query(`SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = pg_catalog.to_regclass($1) AND contype = 'c'`, [`core.${t}`]);
      for (const { conname } of checks.rows) await admin.query(`ALTER TABLE core.${t} DROP CONSTRAINT ${JSON.stringify(conname)}`);
      const cols = await admin.query(
        `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type FROM pg_catalog.pg_attribute a
           LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = pg_catalog.to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull AND d.oid IS NULL AND a.attgenerated = ''
          ORDER BY a.attnum`,
        [`core.${t}`],
      );
      const names = cols.rows.map((c) => JSON.stringify(c.attname));
      const values = cols.rows.map((c) => placeholder(c.type));
      const sql = names.length ? `INSERT INTO core.${t} (${names.join(', ')}) VALUES (${values.join(', ')}) RETURNING id::text` : `INSERT INTO core.${t} DEFAULT VALUES RETURNING id::text`;
      got[t] = (await admin.query(sql)).rows[0].id;
    }
    return got;
  };

  it('the 11 busy tables, and only they, default their id to core.uuid_v7()', async () => {
    for (const t of UUID_V7_DEFAULT_TABLES) expect([t, await defaultOf(t, 'id')]).toEqual([t, 'core.uuid_v7()']);
    const { rows } = await admin.query(
      `SELECT c.relnamespace::regnamespace::text AS s, c.relname AS t, a.attname AS col FROM pg_catalog.pg_attrdef d
         JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
        WHERE pg_catalog.pg_get_expr(d.adbin, d.adrelid) LIKE '%uuid_v7%' ORDER BY 1, 2, 3`,
    );
    expect(rows).toEqual([...UUID_V7_DEFAULT_TABLES].sort().map((t) => ({ s: 'core', t, col: 'id' })));
  });

  it('keeps user_session.id (the JWT sid), refresh_token.family_id, worker_due_work, universal_identifier and the small tables as they were', async () => {
    expect(await defaultOf('user_session', 'id')).toBeNull();
    expect(await defaultOf('refresh_token', 'family_id')).toBeNull();
    expect(await defaultOf('worker_due_work', 'id')).toBe('gen_random_uuid()');
    for (const t of ['user', 'organisation', 'manager_workspace']) expect([t, await defaultOf(t, 'id')]).toEqual([t, 'gen_random_uuid()']);
    const { rows } = await admin.query(
      `SELECT c.relname, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expr FROM pg_catalog.pg_attrdef d
         JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
        WHERE a.attname = 'universal_identifier'`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect([r.relname, r.expr]).toEqual([r.relname, 'gen_random_uuid()']);
  });

  it('core.uuid_v7() is an invoker function with a pinned search_path, owned by rab_secure_owner, not executable by PUBLIC', async () => {
    const { rows } = await admin.query(
      `SELECT p.prosecdef, p.proconfig, pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosrc,
              pg_catalog.current_setting('server_version_num')::integer AS v,
              pg_catalog.has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app,
              pg_catalog.has_function_privilege('crewflow', p.oid, 'EXECUTE') AS migrator,
              (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_exec
         FROM pg_catalog.pg_proc p WHERE p.oid = 'core.uuid_v7()'::pg_catalog.regprocedure`,
    );
    const [fn] = rows;
    expect(fn.prosecdef).toBe(false);
    expect(fn.proconfig).toEqual(['search_path=pg_catalog, pg_temp']);
    expect(fn.owner).toBe('rab_secure_owner');
    expect({ app: fn.app, migrator: fn.migrator, public_exec: fn.public_exec }).toEqual({ app: true, migrator: true, public_exec: false });
    expect(/pg_catalog\.uuidv7\(\)/.test(fn.prosrc)).toBe(fn.v >= 180000);
  });

  it('a new row in each of the 11 tables gets a version-7 id (rolled back)', async () => {
    let got: Record<string, string> = {};
    await admin.query('BEGIN');
    try {
      got = await insertOneRowEach();
    } finally {
      await admin.query('ROLLBACK');
    }
    for (const t of UUID_V7_DEFAULT_TABLES) expect([t, got[t]]).toEqual([t, expect.stringMatching(V7)]);
  });

  it('the runtime login can EXECUTE core.uuid_v7(); crewflow_app and crewflow cannot redefine it (rolled back)', async () => {
    // The test's runtime login (crewflow_owner in CI) EXECUTEs the function. Whether it may also redefine it depends only on
    // its membership: crewflow_owner inherits rab_secure_owner (owner-login bootstrap, INHERIT TRUE), so, like every
    // rab_secure_owner function, it could replace the body. That is the OWNER-ACCEPTED §2 risk "persistence through roles or
    // definers" (twenty-kit.ts ACCEPTED.persistence, G-04b), caught by the semantic posture body hash of core.uuid_v7().
    // crewflow_app (the restricted runtime role) and crewflow (the migrator) own nothing here and are refused (42501).
    const app = client(appUrl);
    await app.connect();
    let inheritsOwner = false;
    let loginResult: string | null = 'not run';
    try {
      expect((await app.query(`SELECT core.uuid_v7()::text AS id`)).rows[0].id).toMatch(V7);
      inheritsOwner = (await app.query(`SELECT pg_catalog.pg_has_role(current_user, 'rab_secure_owner', 'USAGE') AS o`)).rows[0].o;
      await app.query('BEGIN');
      loginResult = await app.query(`CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-0000-0000-000000000000'::uuid $$`).then(() => null, (e: { code?: string }) => e.code ?? 'error');
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
      await app.end();
    }
    expect(loginResult).toBe(inheritsOwner ? null : '42501');
    const refused: Record<string, string | null> = {};
    await admin.query('BEGIN');
    try {
      for (const role of ['crewflow_app', 'crewflow']) {
        await admin.query(`SET LOCAL ROLE ${admin.escapeIdentifier(role)}`);
        await admin.query('SAVEPOINT uuid_v7_redefine');
        refused[role] = await admin.query(`CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-0000-0000-000000000000'::uuid $$`).then(() => null, (e: { code?: string }) => e.code ?? 'error');
        await admin.query('ROLLBACK TO SAVEPOINT uuid_v7_redefine');
      }
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(refused).toEqual({ crewflow_app: '42501', crewflow: '42501' });
  });

  it('abuse case: with a row in each of the 11 tables, the runtime login with no tenant context bound reads zero (rolled back)', async () => {
    // Security review L-4: insert first, so the zero cannot come from an empty table. One superuser transaction: insert a row
    // per table, prove it is visible without RLS, then SET LOCAL ROLE to the runtime login (crewflow_owner in CI) with no
    // tenant bound, and count again. ROLLBACK leaves the shared test database as it was.
    const login = resolveIntegrationTestDatabase(process.env).app.login;
    const asAdmin: Record<string, number> = {};
    const asRuntime: Record<string, number | string> = {};
    let org: unknown = 'not read';
    await admin.query('BEGIN');
    try {
      await insertOneRowEach();
      for (const t of UUID_V7_DEFAULT_TABLES) asAdmin[t] = (await admin.query(`SELECT count(*)::integer AS n FROM core.${t}`)).rows[0].n;
      await admin.query(`SET LOCAL ROLE ${admin.escapeIdentifier(login)}`);
      org = (await admin.query(`SELECT core.current_org()::text AS org`)).rows[0].org;
      for (const t of UUID_V7_DEFAULT_TABLES) {
        await admin.query('SAVEPOINT uuid_v7_rls');
        asRuntime[t] = await admin.query(`SELECT count(*)::integer AS n FROM core.${t}`).then(
          (r) => r.rows[0].n as number,
          (e: { code?: string }) => `error ${e.code}`,
        );
        // 42501 (no SELECT grant at all) is as closed as zero rows.
        await admin.query(asRuntime[t] === 'error 42501' ? 'ROLLBACK TO SAVEPOINT uuid_v7_rls' : 'RELEASE SAVEPOINT uuid_v7_rls');
      }
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(login).not.toBe('');
    expect(org).toBeNull();
    for (const t of UUID_V7_DEFAULT_TABLES) {
      expect([t, asAdmin[t]]).toEqual([t, expect.any(Number)]);
      expect([t, asAdmin[t] >= 1]).toEqual([t, true]);
      expect([t, asRuntime[t] === 'error 42501' ? 0 : asRuntime[t]]).toEqual([t, 0]);
    }
  });
});
