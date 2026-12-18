#!/usr/bin/env node
// guard.mjs: the load harness's fail-closed target checks. Every URL the harness is given, or finds in its environment,
// must point at the disposable stack: loopback, or a CI service-container name. Anything else (Neon, OpenShip, a dev
// database, any remote host) stops the run before a connection is made. The database must ALSO prove it is disposable:
// the cluster carries crewflow.disposable_cluster=on (set on the server command line by the disposable-postgres action and
// by harness/local-up.sh) and the application database carries crewflow.disposable_test_database=true in its catalog.
//
//   node harness/guard.mjs check-env      exits 1 (and names the variable, never its value) on any non-local URL
//
// Nothing here prints a URL: a database URL holds a password.

const LOOPBACK = ['127.0.0.1', 'localhost', '::1', '[::1]'];
// CI service-container names (GitHub Actions `services:` / the disposable-postgres action's container).
const DB_SERVICE_NAMES = ['postgres', 'disposable-postgres'];
const REDIS_SERVICE_NAMES = ['redis'];

export class Refusal extends Error {}

function parse(name, value) {
  try {
    return new URL(value);
  } catch {
    throw new Refusal(`refusing: ${name} is not a valid URL`);
  }
}

export function assertLoopbackHttp(name, value) {
  const u = parse(name, value);
  if (u.protocol !== 'http:' || !LOOPBACK.includes(u.hostname))
    throw new Refusal(
      `refusing: ${name} must be http:// on a loopback address (the harness API)`,
    );
  return u;
}

export function assertLocalDbUrl(name, value) {
  const u = parse(name, value);
  if (!['postgres:', 'postgresql:'].includes(u.protocol))
    throw new Refusal(`refusing: ${name} is not a postgres:// URL`);
  if (
    !LOOPBACK.includes(u.hostname) &&
    !DB_SERVICE_NAMES.includes(u.hostname)
  ) {
    throw new Refusal(
      `refusing: ${name} points at a host that is not the disposable service container (loopback / ${DB_SERVICE_NAMES.join(' / ')})`,
    );
  }
  // A libpq `host=` query parameter would override the URL host; refuse it rather than reason about it.
  for (const k of u.searchParams.keys())
    if (['host', 'hostaddr', 'service'].includes(k.toLowerCase()))
      throw new Refusal(`refusing: ${name} carries a ${k} parameter`);
  return u;
}

export function assertLocalRedisUrl(name, value) {
  const u = parse(name, value);
  if (u.protocol !== 'redis:')
    throw new Refusal(
      `refusing: ${name} must be redis:// (no TLS endpoint is ever local)`,
    );
  if (
    !LOOPBACK.includes(u.hostname) &&
    !REDIS_SERVICE_NAMES.includes(u.hostname)
  )
    throw new Refusal(
      `refusing: ${name} points at a host that is not the disposable Redis`,
    );
  return u;
}

const DB_VARS = [
  'HARNESS_ADMIN_URL',
  'DATABASE_URL',
  'DATABASE_URL_UNPOOLED',
  'DATABASE_DIRECT_URL',
  'PG_DATABASE_URL',
  'PG_DATABASE_SESSION_URL',
  'PG_ADMIN_URL',
  'TEST_DATABASE_URL',
  'TEST_DATABASE_ADMIN_URL',
  'TEST_DATABASE_URL_UNPOOLED',
  'TEST_DATABASE_TWENTY_OWNER_URL',
  'MIGRATION_SECURITY_ADMIN_URL',
  'CREWFLOW_PROVISIONER_DATABASE_URL',
  'PERF_ADMIN_URL',
];
const REDIS_VARS = ['HARNESS_REDIS_URL', 'REDIS_URL', 'REDIS_QUEUE_URL'];

/** Every database / Redis URL in the environment must be local. Unset or empty is fine (nothing to reach). */
export function checkEnvironment(env = process.env) {
  for (const k of DB_VARS) if (env[k]) assertLocalDbUrl(k, env[k]);
  for (const k of REDIS_VARS) if (env[k]) assertLocalRedisUrl(k, env[k]);
  if (!env.HARNESS_ADMIN_URL)
    throw new Refusal(
      'refusing: HARNESS_ADMIN_URL (the disposable cluster superuser) is required',
    );
}

/**
 * The cluster: superuser login, and crewflow.disposable_cluster=on set by whoever STARTED the server (its command line, as
 * the disposable-postgres action and local-up.sh pass it, or postgresql.auto.conf / postgresql.conf), the same evidence
 * packages/rab-server/src/database/typeorm/scripts/setup/migrator-role.ts DISPOSABLE_MARKER_SQL accepts. A database- or
 * role-level SET of the name is not enough here: a client of a real cluster could add one.
 */
export async function assertDisposableCluster(client) {
  const { rows } = await client.query(
    `select (select rolsuper from pg_roles where rolname = current_user) su,
            current_setting('crewflow.disposable_cluster', true) marker,
            exists (select 1 from pg_file_settings f
                     where f.name = 'crewflow.disposable_cluster' and f.setting = 'on' and f.error is null) file_marker,
            coalesce(pg_read_file('postmaster.opts', true), '') ~ '"-c" "crewflow[.]disposable_cluster=on"' command_line_marker`,
  );
  const r = rows[0];
  if (!r.su)
    throw new Refusal(
      'refusing: the admin login is not the disposable cluster superuser',
    );
  if (r.marker !== 'on' || !(r.file_marker || r.command_line_marker))
    throw new Refusal(
      'refusing: the cluster was not started with crewflow.disposable_cluster=on',
    );
}

/** The application database: crewflow.disposable_test_database=true in the CATALOG (ALTER DATABASE ... SET), never a session value. */
export async function assertDisposableDatabase(client, db) {
  const { rows } = await client.query(
    `select exists (select 1 from pg_db_role_setting s, unnest(s.setconfig) c
                     where s.setdatabase = (select oid from pg_database where datname = $1) and s.setrole = 0
                       and c = 'crewflow.disposable_test_database=true') marker`,
    [db],
  );
  if (rows[0].marker !== true)
    throw new Refusal(
      'refusing: the application database is not marked crewflow.disposable_test_database=true',
    );
}

if (/guard\.mjs$/.test(process.argv[1] || '')) {
  if (process.argv[2] === 'check-env') {
    try {
      checkEnvironment();
      console.log(
        'guard: every database / Redis URL in the environment is local',
      );
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
  }
}
