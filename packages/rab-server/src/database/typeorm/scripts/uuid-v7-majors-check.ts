// sql-injection-reviewed-file: disposable-cluster check script. Every interpolated name is a code constant of this repository (UUID_V7_DEFAULT_TABLES) or a random hex database name generated here; no input reaches a statement's text.
/**
 * Phase D-4 (SQL-REVIEW-DB-PRS.md §103 / §176): runs the EXACT SQL of UuidV7RowIdDefaults1786725000000 (up, then down) on
 * the PostgreSQL major of the cluster it is given, and checks what the owner asked for: new rows get version-7 ids on
 * PG16, PG17 and PG18; existing rows keep their ids; the function is the native wrapper on 18 and the portable body on
 * 16/17; it is not SECURITY DEFINER, its search_path is pinned, PUBLIC cannot execute it; down() restores v4 defaults.
 * The full migration chain (real tables, RLS, grants, goldens) is proven by the ci-server / ci-migration-security suites;
 * this script adds the one thing they cannot: the same statements on every supported major, in one CI job per major.
 *
 *   UUID_V7_CHECK_ADMIN_URL=<superuser of a DISPOSABLE loopback cluster, crewflow.disposable_cluster=on> \
 *   ts-node --transpile-only -P packages/rab-server/tsconfig.app.json packages/rab-server/src/database/typeorm/scripts/uuid-v7-majors-check.ts
 *
 * It creates ONE throwaway database (crewflow_uuid_v7_check_<random>) with a `core` schema holding 11 stand-in tables of
 * the same names (id uuid PRIMARY KEY DEFAULT gen_random_uuid()), and creates the three roles the grant block names only if
 * the cluster does not have them (NOLOGIN, no attributes). The database is dropped at the end, pass or fail. Prints
 * counts, versions and pass/fail lines only; never a URL or password. Exit 0 = every check passed, 1 = a check failed,
 * 2 = refused (not a disposable loopback cluster).
 */
import { randomBytes } from 'node:crypto';

import type { Client } from 'pg';

import { createPgClientForUrl } from '../../postgres';
import { UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL, UUID_V7_ROW_ID_DEFAULTS_UP_SQL } from '../core/migrations/1786725000000-UuidV7RowIdDefaults';
import { UUID_V7_DEFAULT_TABLES } from '../core/uuid-v7-sql';

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PARALLEL_CONNECTIONS = 8;
const INSERTS_PER_CONNECTION = 2_000;

class Refusal extends Error {}

function adminUrl(db: string): string {
  const raw = process.env.UUID_V7_CHECK_ADMIN_URL?.trim();
  if (!raw) throw new Refusal('UUID_V7_CHECK_ADMIN_URL is required');
  const u = new URL(raw);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Refusal('UUID_V7_CHECK_ADMIN_URL must be a loopback disposable cluster');
  u.pathname = `/${db}`;
  u.search = '';
  return u.toString();
}

async function withClient<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
  // Through the connection factory (no-unapproved-db-access.spec.ts): the URL is validated by the same policy as every other
  // connection; the credentials are never printed.
  const c = createPgClientForUrl(url, 'UUID_V7_CHECK_ADMIN_URL', { purpose: 'uuid-v7-check', statementTimeoutMs: 120_000, connectTimeoutMs: 15_000 });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => undefined);
  }
}

/** Milliseconds since the Unix epoch in the first 48 bits of a v7 id (TEST CODE ONLY: production never reads it). */
const embeddedMs = (id: string) => parseInt(id.replace(/-/g, '').slice(0, 12), 16);

export async function runUuidV7MajorsCheck(log: (line: string) => void = console.log): Promise<number> {
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
    if (!ok) failures.push(what);
  };
  const db = `crewflow_uuid_v7_check_${randomBytes(6).toString('hex')}`;

  const { major, disposable } = await withClient(adminUrl('postgres'), async (c) => {
    const [row] = (await c.query(`SELECT pg_catalog.current_setting('server_version_num')::integer AS v, pg_catalog.current_setting('crewflow.disposable_cluster', true) AS d,
                                         (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS su`)).rows;
    if (!row.su) throw new Refusal('UUID_V7_CHECK_ADMIN_URL must be the disposable cluster superuser');
    return { major: Math.floor(Number(row.v) / 10000), disposable: row.d === 'on' };
  });
  if (!disposable) throw new Refusal('the cluster is not marked disposable (crewflow.disposable_cluster = on)');
  log(`uuid-v7 majors check on PostgreSQL ${major}, database ${db}`);

  await withClient(adminUrl('postgres'), async (c) => {
    await c.query(`CREATE DATABASE ${db}`);
    await c.query(`DO $r$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'rab_secure_owner') THEN CREATE ROLE rab_secure_owner NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crewflow_app') THEN CREATE ROLE crewflow_app NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crewflow') THEN CREATE ROLE crewflow NOLOGIN; END IF;
    END $r$`);
  });
  try {
    await withClient(adminUrl(db), async (c) => {
      await c.query('CREATE SCHEMA core');
      await c.query('GRANT USAGE, CREATE ON SCHEMA core TO rab_secure_owner');
      for (const t of UUID_V7_DEFAULT_TABLES) {
        await c.query(`CREATE TABLE core.${t} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), n integer NOT NULL, conn integer NOT NULL DEFAULT 0)`);
        await c.query(`INSERT INTO core.${t} (n) SELECT g FROM pg_catalog.generate_series(1, 100) g`);
      }
      const before = new Map<string, string[]>();
      for (const t of UUID_V7_DEFAULT_TABLES) before.set(t, (await c.query(`SELECT id::text FROM core.${t} ORDER BY n`)).rows.map((r) => r.id));

      // The migration's up(): one multi-statement query inside a transaction (the migration runner's).
      await c.query('BEGIN');
      await c.query(UUID_V7_ROW_ID_DEFAULTS_UP_SQL);
      await c.query('COMMIT');

      const [fn] = (await c.query(`SELECT p.prosrc, p.prosecdef, p.proconfig, pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.provolatile, l.lanname,
                                          pg_catalog.has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app_exec,
                                          pg_catalog.has_function_privilege('crewflow', p.oid, 'EXECUTE') AS migrator_exec,
                                          (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_exec
                                     FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
                                    WHERE p.oid = 'core.uuid_v7()'::pg_catalog.regprocedure`)).rows;
      const native = /pg_catalog\.uuidv7\(\)/.test(fn.prosrc);
      check(major >= 18 ? native : !native && /pg_catalog\.gen_random_uuid\(\)/.test(fn.prosrc), `body is the ${major >= 18 ? 'native (PG18+)' : 'portable (PG16/17)'} one`);
      check(fn.prosecdef === false, 'core.uuid_v7() is not SECURITY DEFINER');
      check(JSON.stringify(fn.proconfig) === JSON.stringify(['search_path=pg_catalog, pg_temp']), 'search_path pinned to pg_catalog, pg_temp');
      check(fn.owner === 'rab_secure_owner' && fn.lanname === 'plpgsql' && fn.provolatile === 'v', 'owner rab_secure_owner, LANGUAGE plpgsql, VOLATILE');
      check(fn.public_exec === false && fn.app_exec === true && fn.migrator_exec === true, 'PUBLIC has no EXECUTE; crewflow_app and crewflow have EXECUTE');

      const defaults = (await c.query(`SELECT c.relname, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expr FROM pg_catalog.pg_attrdef d
                                         JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum AND a.attname = 'id'
                                         JOIN pg_catalog.pg_class c ON c.oid = d.adrelid WHERE c.relnamespace = 'core'::regnamespace ORDER BY 1`)).rows;
      check(defaults.length === 11 && defaults.every((r) => r.expr === 'core.uuid_v7()'), 'all 11 id defaults are core.uuid_v7()');

      for (const t of UUID_V7_DEFAULT_TABLES) {
        const kept = (await c.query(`SELECT id::text FROM core.${t} WHERE n <= 100 ORDER BY n`)).rows.map((r) => r.id);
        check(JSON.stringify(kept) === JSON.stringify(before.get(t)) && kept.every((id) => V4.test(id)), `${t}: the 100 existing v4 rows keep their ids`);
      }

      // New rows, on every table: version 7, variant 10, timestamp = insert time, order by id = insert order across ms.
      for (const t of UUID_V7_DEFAULT_TABLES) {
        const startMs = Number((await c.query(`SELECT (extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint AS ms`)).rows[0].ms);
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) {
          ids.push((await c.query(`INSERT INTO core.${t} (n) VALUES ($1) RETURNING id::text`, [1000 + i])).rows[0].id);
          await new Promise((resolve) => setTimeout(resolve, 3));
        }
        const endMs = Number((await c.query(`SELECT (extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint AS ms`)).rows[0].ms);
        check(ids.every((id) => V7.test(id)), `${t}: new rows get version-7 ids (variant 10)`);
        check(ids.every((id) => embeddedMs(id) >= startMs - 1 && embeddedMs(id) <= endMs + 1), `${t}: the id's millisecond field is the insert time`);
        check(JSON.stringify([...ids].sort()) === JSON.stringify(ids), `${t}: ids sort in insert order across milliseconds`);
      }
    });

    // Uniqueness under concurrency: 8 connections x 2,000 single-row inserts into one table.
    const target = 'audit_log';
    await Promise.all(
      Array.from({ length: PARALLEL_CONNECTIONS }, (_, conn) =>
        withClient(adminUrl(db), async (c) => {
          for (let i = 0; i < INSERTS_PER_CONNECTION; i++) await c.query(`INSERT INTO core.${target} (n, conn) VALUES ($1, $2)`, [10_000 + i, conn + 1]);
        }),
      ),
    );
    await withClient(adminUrl(db), async (c) => {
      const [r] = (await c.query(`SELECT count(*)::integer AS n, count(DISTINCT id)::integer AS d, bool_and(substr(id::text, 15, 1) = '7' AND substr(id::text, 20, 1) IN ('8','9','a','b')) AS v7
                                    FROM core.${target} WHERE conn > 0`)).rows;
      check(r.n === PARALLEL_CONNECTIONS * INSERTS_PER_CONNECTION && r.d === r.n && r.v7 === true, `${PARALLEL_CONNECTIONS} connections x ${INSERTS_PER_CONNECTION} inserts: ${r.n} rows, ${r.d} distinct, all v7`);

      // The migration's down(): defaults back to gen_random_uuid(); v7 rows keep their ids; new rows are v4 again.
      const v7Before = Number((await c.query(`SELECT count(*) AS n FROM core.${target} WHERE substr(id::text, 15, 1) = '7'`)).rows[0].n);
      await c.query('BEGIN');
      await c.query(UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL);
      await c.query('COMMIT');
      const downDefaults = (await c.query(`SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expr FROM pg_catalog.pg_attrdef d
                                             JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum AND a.attname = 'id'
                                             JOIN pg_catalog.pg_class c ON c.oid = d.adrelid WHERE c.relnamespace = 'core'::regnamespace`)).rows;
      check(downDefaults.length === 11 && downDefaults.every((r) => r.expr === 'gen_random_uuid()'), 'down: all 11 id defaults are gen_random_uuid() again');
      const v7After = Number((await c.query(`SELECT count(*) AS n FROM core.${target} WHERE substr(id::text, 15, 1) = '7'`)).rows[0].n);
      const fresh = (await c.query(`INSERT INTO core.${target} (n) VALUES (99999) RETURNING id::text`)).rows[0].id;
      check(v7After === v7Before && V4.test(fresh), 'down: existing v7 rows keep their ids and new rows are v4');
      check((await c.query(`SELECT pg_catalog.to_regprocedure('core.uuid_v7()') IS NOT NULL AS present`)).rows[0].present === true, 'down: core.uuid_v7() stays (§103)');
    });
  } finally {
    await withClient(adminUrl('postgres'), (c) => c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)).catch(() => log(`could not drop ${db}`));
  }
  log(failures.length === 0 ? `uuid-v7 majors check: every check passed on PostgreSQL ${major}` : `uuid-v7 majors check: ${failures.length} check(s) FAILED on PostgreSQL ${major}`);
  return failures.length === 0 ? 0 : 1;
}

if (require.main === module) {
  runUuidV7MajorsCheck()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Refusal ? `REFUSED: ${error.message}` : `uuid-v7 majors check could not run (${(error as Error)?.name ?? 'Error'}: ${(error as Error)?.message ?? ''})`);
      process.exit(error instanceof Refusal ? 2 : 1);
    });
}
