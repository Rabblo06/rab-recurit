#!/usr/bin/env node
'use strict';
/**
 * Phase B (P7, B6-A exit gate "no migrator credential in the API/Worker environment"): renders the committed compose files
 * with `docker compose config --format json` and asserts that the migration credential reaches the one-off migration
 * service ONLY.
 *
 *   node packages/rab-docker/scripts/compose-credential-isolation.cjs
 *
 * For each file it renders in a throw-away project directory (so no real .env, .env.migrate or ../rab-server/.env of
 * this machine is ever read), with a sentinel .env.migrate holding a dummy migrator URL and dummy values for every
 * required interpolation variable. Then, from the rendered model:
 *   - the migration service (rab-migrate / migrate) carries the sentinel PG_DATABASE_URL (it really reads .env.migrate);
 *   - the API and Worker services: no env_file entry naming .env.migrate, no environment value containing the sentinel
 *     password or the migrator login name, and none of the migration-authority names (CREWFLOW_MIGRATION_APPROVED,
 *     CREWFLOW_MIGRATION_DATABASE_URL, ALLOW_PRODUCTION_DB_COMMANDS, DATABASE_URL_UNPOOLED with a value);
 *   - the production file (O3, owner decisions C1-C5: the API migrates on start): there is NO migration service, nothing
 *     names .env.migrate, nothing depends on a rab-migrate, and the runtime services carry no migration credential or
 *     authority and no legacy DATABASE_URL / DATABASE_DIRECT_URL key. Since OWNER-DB-ULTIMATE.md Part F2 (X2.3) the dev and
 *     QA files follow the same lifecycle: no `migrate` service either.
 *
 * rab-ops removal (PR 2): the separated operations container `rab-ops` and its .env.ops are retired; operations run as
 * one-off owner-login commands of the API image. The refusals stay, so neither can come back unnoticed. A sentinel .env.ops
 * (a crewflow_app URL with its own sentinel password, a migrator URL, the operator label) is still planted in the
 * throw-away project and every file is rendered with EVERY profile enabled (`--profile '*'`, security review of PR #124:
 * a service re-added under any profile, e.g. `rab-maint` with `profiles: ["maint"]` reading .env.ops, is rendered, not
 * hidden), and in every file:
 *   - no service is named rab-ops and no service has the "ops" profile; in the production files (production.yml,
 *     local-build.yml) no service has any profile at all (every service starts with the stack);
 *   - no service names .env.ops, carries a value of the ops sentinel, or holds any ops-only name (CREWFLOW_OPS_*, PG_OPS_*).
 * opsRefusalChecks() is the pure part; compose-credential-isolation.ops.test.cjs proves each refusal.
 *
 * DB-SETUP (owner decisions D1 a / D4, T-2): the bundled database's superuser password, PG_DATABASE_PASSWORD, is a compose
 * interpolation value only. Rendered with a sentinel value (and PG_DATABASE_URL empty, so the bundled default is rendered),
 * in every file: no service has a PG_DATABASE_PASSWORD key, and the sentinel appears only in the bundled `db` service's
 * POSTGRES_PASSWORD and in db-setup's bundled superuser PG_DATABASE_URL. dbPasswordChecks() is the pure part.
 *
 * H250 (owner decision 2027-01-02, database setup the Twenty Helm way): ONE start-up job. db-setup receives the ADMIN URL
 * (PG_DATABASE_URL: compose.env's value, or the bundled superuser URL) + APP_SECRET, waits for the database itself, creates
 * crewflow_owner (its password derived from APP_SECRET), migrates, removes CREATEROLE, checks the posture and writes a
 * CREDENTIAL-FREE hand-over (host, port, database, TLS; never a password) to the crewflow-db-target volume, then exits 0.
 * rab-api / rab-worker start only after it succeeded (depends_on service_completed_successfully, the Compose initContainers),
 * mount the hand-over read-only, build their own crewflow_owner URL from it + APP_SECRET, and pin PG_DATABASE_URL and
 * PG_ADMIN_URL to "" (they never receive the admin URL). Retired: db-harden (merged into db-setup), the wait-for-db
 * wrapper, PG_DATABASE_APP_PASSWORD (and dev / QA's CREWFLOW_*_DB_APP_PASSWORD), PG_ADMIN_URL as an input,
 * PG_ADMIN_DIRECT_URL, PG_DATABASE_HOST / PORT / NAME, CREWFLOW_ROTATE_APP_PASSWORD, CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS.
 * The retired inputs are PLANTED with sentinels, so a file that still interpolates one fails (retiredDbInputChecks,
 * appPasswordChecks); APP_SECRET reaches exactly db-setup + the API + the Worker, one value (appSecretChecks).
 *
 * The files with a bundled `db` or db-setup (production, external-db, dev, QA) are checked for the H250 contract
 * (dbSetupContractChecks, pure): db-setup runs exactly ./db-setup.sh (no wrapper, no command), restart "no", no port,
 * 1000:1000 read-only, the CA read-only (none in external-db), APP_SECRET = the API's = the Worker's, PG_DATABASE_URL an
 * ADMIN URL (never crewflow_owner; production / external-db: no depends_on and the committed bounded wait; dev / QA: after a
 * healthy db); the API and the Worker on ./api-prestart.sh / ./worker-start.sh (no compose init), both URLs pinned "", no
 * database URL anywhere in their definition, both waiting for db-setup. The hand-over volume (dbTargetVolumeChecks): declared,
 * read-write on db-setup only, read-only on the API and the Worker, on no other service; nothing else at
 * /run/crewflow/db-target. The dev and QA `db` services must render EXACTLY as production's `db` (bundledDbParityChecks):
 * they are verbatim copies, so a drift in either direction (TLS, authentication, hardening, image) fails here. db-setup, the
 * API and the Worker run one image.
 *
 * OWNER REQUIREMENT (H250): no admin URL value reaches the API or the Worker in ANY deploy variant (adminUrlReachChecks):
 * DigitalOcean (image + digitalocean override), image, external-db, production, dev (docker-compose.yml) and QA are each
 * rendered with `docker compose config` and fixture env files that put the admin URL in compose.env's PG_DATABASE_URL AND
 * plant it in database.env / runtime.env (PG_DATABASE_URL, PG_ADMIN_URL). The check fails when the API / Worker carry any
 * postgres URL whose login is not crewflow_owner, when PG_DATABASE_URL / PG_ADMIN_URL are not "", when an admin password
 * reaches them, or when compose.env is an env_file (rendered: compose.env's marker key reaches them; raw: an env_file path).
 *
 * Security review of F2 (pure parts, each with denial tests): the crewflow-db network and the two db volumes match
 * production's (internal; never external or custom-named); the committed db TEXT matches production's (rawDbTextParityChecks);
 * only db mounts the data volume (dbVolumeMountChecks); in dev and QA db-setup's admin URL is pinned to the bundled superuser
 * at host `db` (no external-database mode), server / worker commit PG_DATABASE_URL and PG_ADMIN_URL as "" and a required
 * APP_SECRET, and the file never names production's PG_DATABASE_PASSWORD or a retired app password
 * (nonProductionDbSetupChecks); and the db entrypoint takes the one-server-per-volume kernel lock before anything else
 * (dbServerLockChecks, M1).
 * COMPOSE SPLIT (owner decisions 2026-12-19, 3.1-3.4): production.yml (and image.yml) carry the bundled db through
 * `include: [docker-compose.bundled-db.yml]`, so the committed db TEXT the dev / QA copies are compared with is that file's
 * (and production.yml / image.yml have no db text of their own); every file is rendered with that file staged in the
 * throw-away project directory (compose resolves `include:` there). With the parser: every compose file of the repository
 * either has no include: or (image.yml, production.yml only) exactly [docker-compose.bundled-db.yml], and that file holds
 * only db and its data volume (compose-include.cjs). docker-compose.external-db.yml (OpenShip with your own database) is
 * checked like production (every credential rule, the db-setup contract with NO bundled CA mount and the self-wait required),
 * renders exactly its five services and nothing of the bundled db, and its parsed YAML equals production.yml's minus the
 * bundled db (compose-external-db.cjs).
 * Exit 0 = all checks passed, 1 = a check failed, 2 = docker compose is unavailable (CI must have it).
 * Prints service names, variable NAMES and check results only; never a value.
 *
 * X1.9 (S10 / DEAD-08): which service NAMES .env.migrate / .env.ops is read from the committed YAML with the `yaml` package,
 * a declared root devDependency (exact version). The check used to skip those checks, with only a note and exit 0, when
 * `yaml` could not be loaded, so a missing parser silently passed the gate. A missing or broken parser, or a compose file
 * it cannot parse, is now a FAILED check (exit 1, before docker runs): a security check that cannot run has not passed.
 * compose-credential-isolation.test.cjs injects a failing loader to prove it.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WAIT_SECONDS_DEFAULT } = require('./db-setup-wait.cjs');
const { dbSetupSelfWaitProblems } = require('./compose-owner-login.cjs');
const { stageIncludedFiles, BUNDLED_DB_FILE, BUNDLED_DB_PATH, composeFilesInPackages, includeParseProblems, bundledDbParseProblems } = require('./compose-include.cjs');
const { externalParseParityProblems, externalModelProblems } = require('./compose-external-db.cjs');

const REPO = path.resolve(__dirname, '../../..');
const SENTINEL_PASSWORD = 'SENTINEL-MIGRATOR-PW-0f3a9c'; // gitleaks:allow (synthetic marker the check plants, not a credential)
const SENTINEL_URL = `postgresql://crewflow_migrator:${SENTINEL_PASSWORD}@db-direct.example:5432/rab?sslmode=verify-full`;
const MIGRATION_AUTHORITY = ['CREWFLOW_MIGRATION_APPROVED', 'CREWFLOW_MIGRATION_DATABASE_URL', 'ALLOW_PRODUCTION_DB_COMMANDS', 'DATABASE_URL_UNPOOLED'];
// Phase B (ops): the one-off operations container. Its own sentinel password marks every value that came from .env.ops.
const OPS_SENTINEL_PASSWORD = 'SENTINEL-OPS-APP-PW-7c21de'; // gitleaks:allow (synthetic marker, not a credential)
const OPS_SENTINEL_APP_URL = `postgresql://crewflow_app:${OPS_SENTINEL_PASSWORD}@db-direct.example:5432/rab?sslmode=verify-full`;
// DB-SETUP: the bundled db's superuser password (synthetic marker, not a credential).
const DB_SENTINEL_PASSWORD = 'SENTINELDBPW0b7e41c9d2a8f3561e'; // gitleaks:allow (synthetic marker, not a credential)
// H250: the RETIRED crewflow_owner password inputs (PG_DATABASE_APP_PASSWORD, dev / QA's CREWFLOW_*_DB_APP_PASSWORD) are
// still planted with this marker: the password is derived from APP_SECRET now, so the marker must reach NO service.
const APP_SENTINEL_PASSWORD = 'SENTINELAPPPW7d2c90e1b4a6f8c35'; // gitleaks:allow (synthetic marker, not a credential)
// H250: the operator's database ADMIN URL (DigitalOcean's doadmin: not superuser, CREATEROLE + CREATEDB). Synthetic.
const ADMIN_SENTINEL_PASSWORD = 'SENTINELADMINPW3c91e7a0b5d2f84c'; // gitleaks:allow (synthetic marker, not a credential)
const ADMIN_SENTINEL_URL = `postgresql://doadmin:${ADMIN_SENTINEL_PASSWORD}@db-direct.example:25060/crewflow?sslmode=verify-full`;
// H250: APP_SECRET (db-setup, the API and the Worker derive the crewflow_owner password from it): 32+ characters. Synthetic.
const APP_SECRET_SENTINEL = 'SENTINEL-APP-SECRET-5d0b7e2c-0123456789abcdef'; // gitleaks:allow (synthetic marker, not a credential)
// db-setup's bundled superuser URL as production, dev and QA render it (the db password sentinel above).
const BUNDLED_SETUP_URL = `postgresql://postgres:${DB_SENTINEL_PASSWORD}@db:5432/crewflow?sslmode=verify-full`;
/** H250: the retired crewflow_owner password variables (planted, must reach nothing). */
const RETIRED_APP_PASSWORD_KEYS = Object.freeze(['PG_DATABASE_APP_PASSWORD', 'CREWFLOW_DEV_DB_APP_PASSWORD', 'CREWFLOW_QA_DB_APP_PASSWORD']);
// H250: a second admin-like URL, planted under the RETIRED names only (so a value that reaches a service names its source).
const RETIRED_SENTINEL_PASSWORD = 'SENTINELRETIREDPW6b2e0d9a4c1f73'; // gitleaks:allow (synthetic marker, not a credential)
const RETIRED_SENTINEL_URL = `postgresql://doadmin:${RETIRED_SENTINEL_PASSWORD}@retired-direct.example:25060/crewflow?sslmode=verify-full`;
/**
 * H250: the retired database inputs. None may reach a service with a value; only PG_ADMIN_URL / PG_ADMIN_DIRECT_URL may be
 * PINNED to "" on the API and the Worker (the pin overrides a stale env-file value). Planted in the render environment.
 */
const RETIRED_DB_INPUTS = Object.freeze({
  PG_ADMIN_URL: RETIRED_SENTINEL_URL,
  PG_ADMIN_DIRECT_URL: RETIRED_SENTINEL_URL,
  PG_DATABASE_ADMIN_URL: RETIRED_SENTINEL_URL,
  CREWFLOW_BUNDLED_DB_ADMIN_URL: RETIRED_SENTINEL_URL,
  PG_DATABASE_HOST: 'retired-host.example',
  PG_DATABASE_PORT: '25061',
  PG_DATABASE_NAME: 'retired_db_name',
  CREWFLOW_ROTATE_APP_PASSWORD: 'retired-rotate',
  CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: '611',
});
const APP_EMPTY_PINS = Object.freeze(['PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL']);
/** #506 security review L2: the password of the synthetic production REDIS_URL (32+ lower-case hex, the bundled rule). */
const REDIS_SENTINEL_PASSWORD = '5e'.repeat(32);
const OPS_ONLY_NAMES = ['CREWFLOW_OPS_RUN', 'PG_OPS_APP_DATABASE_URL', 'CREWFLOW_OPS_ACTOR_SOURCE', 'CREWFLOW_OPS_ACTOR_ID', 'CREWFLOW_OPS_CHANGE_REF'];

const PRODUCTION_FILE = 'packages/rab-docker/docker-compose.production.yml';
/** Compose split (owner decisions 2026-12-19): the included bundled-db file and the standalone OpenShip external-db file. */
const BUNDLED_FILE = `packages/rab-docker/${BUNDLED_DB_FILE}`;
const EXTERNAL_FILE = 'packages/rab-docker/docker-compose.external-db.yml';
const IMAGE_FILE = 'packages/rab-docker/docker-compose.image.yml';
/**
 * [compose file, migration service (null = none, O3), runtime services [api, worker], production?, bundled db + db-setup?]
 * Part F2 (X2.3): dev and QA run Part A's setup (bundled db + db-setup, the API migrates on start), so neither has a
 * migration service any more. The production file is listed first: its rendered `db` is the reference for the parity check.
 */
const FILES = [
  [PRODUCTION_FILE, null, ['rab-api', 'rab-worker'], true, true],
  // Compose split 3.3 / 3.4: production's standalone copy without the bundled db (db-setup yes, bundled db no; see main()).
  [EXTERNAL_FILE, null, ['rab-api', 'rab-worker'], true, true],
  // LOCAL/DEV ONLY build-from-source copy of the production contract (owner decision 2026-11-11): same credential rules.
  // Not yet on Part A's setup (it still takes a crewflow_owner URL per service), so the db-setup contract is not checked.
  ['packages/rab-docker/docker-compose.local-build.yml', null, ['rab-api', 'rab-worker'], true, false],
  ['packages/rab-docker/docker-compose.yml', null, ['server', 'worker'], false, true],
  ['packages/rab-docker/docker-compose.qa.yml', null, ['server', 'worker'], false, true],
];

// Dummy values for every `${VAR:?}` the files require (never real secrets).
const DUMMY_ENV = {
  CREWFLOW_IMAGE_TAG: `sha256:${'0'.repeat(64)}`,
  // H250: APP_SECRET is db-setup's, the API's and the Worker's (one value; dev and QA have their own variable names).
  APP_SECRET: APP_SECRET_SENTINEL,
  QA_APP_SECRET: APP_SECRET_SENTINEL,
  CREWFLOW_DEV_APP_SECRET: APP_SECRET_SENTINEL,
  // docker-compose.production.yml's REQUIRED list (x-crewflow-required-env, owner request 2026-11-12: OpenShip shows every
  // variable). PG_DATABASE_URL is deliberately EMPTY: db-setup then renders the bundled default admin URL, built from the
  // PG_DATABASE_PASSWORD sentinel below (external-db requires it: renderEnvFor sets the admin sentinel there).
  PG_DATABASE_URL: '',
  APP_URL: 'https://app.example.com',
  ACCOUNTS_URL: 'https://app.example.com',
  CORS_ORIGINS: 'https://app.example.com',
  TRUSTED_PROXY_CIDRS: '10.0.0.1/32',
  EMAIL_DRIVER: 'SMTP',
  S3_BUCKET: 'dummy',
  S3_REGION: 'auto',
  S3_ENDPOINT: 'https://s3.example.com',
  S3_ACCESS_KEY_ID: 'dummy',
  S3_SECRET_ACCESS_KEY: 'dummy',
  CREWFLOW_AUDIT_SINK: 'stdout',
  // DB-SETUP: the bundled db's password; a sentinel so its spread is checked. Production names it PG_DATABASE_PASSWORD; dev
  // and QA have their own variables (security review L4), given the SAME sentinel so the db services render identically.
  PG_DATABASE_PASSWORD: DB_SENTINEL_PASSWORD,
  CREWFLOW_DEV_DB_PASSWORD: DB_SENTINEL_PASSWORD,
  CREWFLOW_QA_DB_PASSWORD: DB_SENTINEL_PASSWORD,
  // H250: the retired crewflow_owner password variables, planted: they must reach nothing (appPasswordChecks).
  ...Object.fromEntries(RETIRED_APP_PASSWORD_KEYS.map((k) => [k, APP_SENTINEL_PASSWORD])),
  // H250: the retired database inputs, planted: a file that still interpolates one fails (retiredDbInputChecks).
  ...RETIRED_DB_INPUTS,
  // Owner decision 5a: the bundled Redis password of the local-build, QA and dev compose files, a synthetic marker.
  CREWFLOW_REDIS_PASSWORD: 'SENTINELREDISPW5a0c1e7b9d3f2468ac', // gitleaks:allow (synthetic marker, not a credential)
  // Owner answer H52 (2026-12-26): production's REDIS_URL (rab-api, rab-worker, and rab-redis, which hashes its password).
  REDIS_URL: `redis://crewflow:${REDIS_SENTINEL_PASSWORD}@rab-redis:6379`,
};
/** Per-file additions: docker-compose.external-db.yml REQUIRES the admin URL (there is no bundled default). */
const renderEnvFor = (rel) => (rel === EXTERNAL_FILE ? { PG_DATABASE_URL: ADMIN_SENTINEL_URL } : {});
/** This machine's own database / compose / secret variables never reach a render (the dummies above are the only input). */
const strippedProcessEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CREWFLOW_|COMPOSE_|PG_|APP_SECRET$|QA_APP_SECRET$|REDIS_URL$|DATABASE_URL)/i.test(k)));

let failures = 0;
const check = (ok, label) => {
  console.log(`[compose-isolation] ${ok ? 'PASS' : 'FAIL'} ${label}`);
  if (!ok) failures += 1;
};

/**
 * Renders one committed (or test-copied) file with the gate's dummies. This machine's database / compose / secret variables
 * are stripped first; `extraEnv` (a test seam: values a copied file interpolates, e.g. CREWFLOW_SECRETS_DIR) is added last.
 */
function render(rel, exec = execFileSync, extraEnv = {}) {
  // Project directory = a scratch copy location: env_file and `.env` resolve there, never against the real checkout.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-isolation-'));
  const project = path.join(tmp, 'rab-docker');
  fs.mkdirSync(project);
  // Compose resolves `include:` against the project directory: the committed docker-compose.bundled-db.yml, copied.
  stageIncludedFiles(project);
  fs.mkdirSync(path.join(tmp, 'rab-server'));
  fs.writeFileSync(path.join(tmp, 'rab-server', '.env'), '');
  fs.writeFileSync(path.join(project, '.env'), '');
  fs.writeFileSync(path.join(project, '.env.migrate'), `PG_DATABASE_URL=${SENTINEL_URL}\nCREWFLOW_MIGRATION_APPROVED=pending-1-${'0'.repeat(64)}\n`, { mode: 0o600 });
  fs.writeFileSync(
    path.join(project, '.env.ops'),
    [
      'CREWFLOW_OPS_RUN=one-off',
      `PG_OPS_APP_DATABASE_URL=${OPS_SENTINEL_APP_URL}`,
      `PG_DATABASE_URL=${SENTINEL_URL}`,
      'CREWFLOW_OPS_ACTOR_SOURCE=github-actions',
      `CREWFLOW_OPS_ACTOR_ID=${OPS_SENTINEL_PASSWORD}-actor`,
      `CREWFLOW_OPS_CHANGE_REF=${OPS_SENTINEL_PASSWORD}-ref`,
    ].join('\n') + '\n',
    { mode: 0o600 },
  );
  try {
    const out = exec(
      'docker',
      ['compose', '--project-directory', project, '-p', 'compose-isolation-check', '-f', path.join(REPO, rel), '--profile', '*', 'config', '--format', 'json'],
      { env: { ...strippedProcessEnv(), ...DUMMY_ENV, ...renderEnvFor(rel), CREWFLOW_MIGRATION_DATABASE_URL: '', CREWFLOW_MIGRATION_APPROVED: '', ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const envOf = (svc) => svc.environment ?? {};

/**
 * rab-ops removal (PR 2): the retired operations container and its environment must not come back. Pure: returns
 * [ok, label] pairs for one rendered model (`services`) and the env_file names read from the committed YAML (`raw`).
 * X1.9: `raw` is required. main() never calls this without it (a missing parser or an unparsable file fails first); a null
 * `raw` here is itself a FAILED check, never a skipped env_file-name check.
 */
function opsRefusalChecks(rel, services, raw, { production = false } = {}) {
  const out = [];
  const namesOpsFile = (name) => (raw?.[name] ?? []).some((f) => /(^|\/)\.env\.ops$/.test(f));
  out.push([Boolean(raw), `${rel}: the env_file names were read from the committed YAML (the .env.ops check has input)`]);
  out.push([!services['rab-ops'], `${rel}: has no rab-ops service (removed; operations run as one-off owner-login commands of rab-api)`]);
  for (const [name, svc] of Object.entries(services)) {
    const env = envOf(svc ?? {});
    const values = Object.values(env).map((v) => String(v ?? ''));
    out.push([!(Array.isArray(svc?.profiles) && svc.profiles.includes('ops')), `${rel}: ${name} has no "ops" profile (the rab-ops container was removed)`]);
    if (production) out.push([!(Array.isArray(svc?.profiles) && svc.profiles.length), `${rel}: ${name} has no profile (a production file has no profile-gated service)`]);
    out.push([!namesOpsFile(name), `${rel}: ${name} does not name .env.ops`]);
    out.push([!values.some((v) => v.includes(OPS_SENTINEL_PASSWORD)), `${rel}: ${name} carries no value of the ops environment`]);
    const held = OPS_ONLY_NAMES.filter((k) => String(env[k] ?? '').trim() !== '');
    out.push([held.length === 0, `${rel}: ${name} holds no ops-only variable${held.length ? ` (${held.join(', ')})` : ''}`]);
  }
  return out;
}

/**
 * DB-SETUP: where the bundled db's superuser password may appear in one rendered model. Pure: [ok, label] pairs. Only the
 * `db` service's POSTGRES_PASSWORD and db-setup's superuser URL (H250: its PG_DATABASE_URL, the admin URL, in every file)
 * may hold it; no service may have a PG_DATABASE_PASSWORD key; nothing else in any other service's definition (health
 * check, command, labels) holds it.
 */
function dbPasswordChecks(rel, services) {
  const out = [];
  for (const [name, svc] of Object.entries(services)) {
    const env = envOf(svc ?? {});
    out.push([!Object.prototype.hasOwnProperty.call(env, 'PG_DATABASE_PASSWORD'), `${rel}: ${name} has no PG_DATABASE_PASSWORD variable (a compose interpolation value only)`]);
    // H250: db-setup's bundled superuser URL is its PG_DATABASE_URL (the one admin URL input) in production, dev and QA.
    const allowedKeys = name === 'db' ? ['POSTGRES_PASSWORD'] : ADMIN_SERVICES.includes(name) ? ['PG_DATABASE_URL'] : [];
    const holders = Object.entries(env).filter(([k, v]) => String(v ?? '').includes(DB_SENTINEL_PASSWORD) && !allowedKeys.includes(k)).map(([k]) => k);
    out.push([holders.length === 0, `${rel}: ${name} carries the bundled db's password only as db's POSTGRES_PASSWORD or db-setup's bundled admin PG_DATABASE_URL${holders.length ? ` (found in ${holders.join(', ')})` : ''}`]);
    // Outside the environment (health check, command, entrypoint, labels): never, in any service.
    const rest = { ...(svc ?? {}) };
    delete rest.environment;
    out.push([!JSON.stringify(rest).includes(DB_SENTINEL_PASSWORD), `${rel}: ${name} carries the bundled db's password nowhere outside its environment (health check, command, labels)`]);
  }
  return out;
}

/**
 * H250: the ONE service that may hold the admin login: the one-shot db-setup (db-harden, the former CREATEROLE hardening of
 * owner decision 2026-11-18 M1, is merged into it).
 */
const ADMIN_SERVICES = Object.freeze(['db-setup']);
const HARDEN_ENTRYPOINT = Object.freeze(['./db-setup.sh', 'harden']);

/**
 * H250: db-setup's CREDENTIAL-FREE hand-over volume (host, port, database, TLS settings; never a password): read-write on
 * db-setup, read-only on the API and the Worker. It inverts the retired-volume rule of 2026-11-18 (PR #125 option 2 put the
 * crewflow_owner password in it; H250 never writes a password: the services derive it from APP_SECRET).
 */
const DB_TARGET_VOLUME = 'crewflow-db-target';
const DB_TARGET_DIR = '/run/crewflow/db-target';
const DB_CA_DIR = '/run/crewflow/db-ca';
const DB_URL_VALUE = /postgres(ql)?:\/\//i;
const OWNER_LOGIN = 'crewflow_owner';
const mountAt = (svc, target) => (svc?.volumes ?? []).find((v) => v && typeof v === 'object' && v.target === target);
const normDir = (t) => String(t ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
const underTargetDir = (t) => {
  const n = normDir(t);
  return n === DB_TARGET_DIR || n.startsWith(`${DB_TARGET_DIR}/`);
};
/** The login and sslmode of a rendered URL value, or null when it is not a URL. Never returns the password. */
function urlFacts(value) {
  try {
    const u = new URL(String(value ?? ''));
    return { login: decodeURIComponent(u.username), host: u.hostname, sslmode: u.searchParams.get('sslmode'), password: u.password !== '' };
  } catch {
    return null;
  }
}

/**
 * H250: the crewflow_owner password is DERIVED from APP_SECRET (db-setup, the API and the Worker), never an input. The
 * retired inputs (PG_DATABASE_APP_PASSWORD, dev / QA's CREWFLOW_*_DB_APP_PASSWORD) are planted with APP_SENTINEL_PASSWORD:
 * no service has one of the keys, and the marker reaches NO service, in its environment or anywhere else. Pure: [ok, label].
 * `runtimeNames` is kept for the callers (the rule is the same for every service now).
 */
function appPasswordChecks(rel, services, runtimeNames = []) {
  void runtimeNames;
  const out = [];
  for (const [name, svc] of Object.entries(services)) {
    const env = envOf(svc ?? {});
    const keys = RETIRED_APP_PASSWORD_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(env, k));
    out.push([keys.length === 0, `${rel}: ${name} has no crewflow_owner password variable (H250: retired, the password is derived from APP_SECRET)${keys.length ? ` (found ${keys.join(', ')})` : ''}`]);
    const holders = Object.entries(env).filter(([, v]) => String(v ?? '').includes(APP_SENTINEL_PASSWORD)).map(([k]) => k);
    out.push([holders.length === 0, `${rel}: ${name} receives no retired crewflow_owner password input (H250: it is derived, never interpolated)${holders.length ? ` (found in ${holders.join(', ')})` : ''}`]);
    const rest = { ...(svc ?? {}) };
    delete rest.environment;
    out.push([!JSON.stringify(rest).includes(APP_SENTINEL_PASSWORD), `${rel}: ${name} carries a retired crewflow_owner password input nowhere outside its environment (health check, command, labels)`]);
  }
  return out;
}

/**
 * H250: APP_SECRET reaches EXACTLY db-setup and the API / the Worker (`holders`), each with the one planted value (the three
 * derive the same crewflow_owner password), and nothing else: no other service, no other key, nothing outside an
 * environment. Pure: [ok, label] pairs; never prints the value.
 */
function appSecretChecks(rel, services, holders) {
  const out = [];
  for (const name of holders) {
    out.push([String(envOf(services[name] ?? {}).APP_SECRET ?? '') === APP_SECRET_SENTINEL, `${rel}: ${name} receives the deploy's APP_SECRET (the planted value; H250: db-setup, the API and the Worker derive one crewflow_owner password from it)`]);
  }
  for (const [name, svc] of Object.entries(services)) {
    const env = envOf(svc ?? {});
    const allowedKeys = holders.includes(name) ? ['APP_SECRET'] : [];
    const found = Object.entries(env).filter(([k, v]) => String(v ?? '').includes(APP_SECRET_SENTINEL) && !allowedKeys.includes(k)).map(([k]) => k);
    out.push([found.length === 0, `${rel}: ${name} carries APP_SECRET only as APP_SECRET of ${holders.join(', ')}${found.length ? ` (found in ${found.join(', ')})` : ''}`]);
    const rest = { ...(svc ?? {}) };
    delete rest.environment;
    out.push([!JSON.stringify(rest).includes(APP_SECRET_SENTINEL), `${rel}: ${name} carries APP_SECRET nowhere outside its environment (health check, command, labels)`]);
  }
  return out;
}

/**
 * H250: the retired database inputs (RETIRED_DB_INPUTS, planted) reach no service with a value; PG_ADMIN_URL /
 * PG_ADMIN_DIRECT_URL may only be PINNED to "" on the API and the Worker (`runtimeNames`), never on db-setup or another
 * service. Pure: [ok, label] pairs (names only).
 */
function retiredDbInputChecks(rel, services, runtimeNames) {
  const out = [];
  const plantedValues = [...new Set(Object.values(RETIRED_DB_INPUTS))];
  for (const [name, svc] of Object.entries(services)) {
    const env = envOf(svc ?? {});
    const bad = Object.keys(RETIRED_DB_INPUTS).filter((k) => Object.prototype.hasOwnProperty.call(env, k) && !(runtimeNames.includes(name) && APP_EMPTY_PINS.includes(k) && String(env[k] ?? '') === ''));
    out.push([bad.length === 0, `${rel}: ${name} has no retired database input (H250: the admin URL is db-setup's PG_DATABASE_URL; only the API / Worker pin PG_ADMIN_URL / PG_ADMIN_DIRECT_URL to "")${bad.length ? ` (found ${bad.join(', ')})` : ''}`]);
    const planted = Object.entries(env).filter(([, v]) => plantedValues.some((x) => String(v ?? '').includes(x))).map(([k]) => k);
    out.push([planted.length === 0, `${rel}: ${name} receives no value of a retired database input (none is interpolated any more)${planted.length ? ` (found in ${planted.join(', ')})` : ''}`]);
  }
  return out;
}

/**
 * #506 security review L2 (owner answer H52): where the production REDIS_URL password may appear in one rendered model
 * (rendered with the REDIS_URL sentinel). Pure: [ok, label] pairs. Only REDIS_URL of rab-redis (its entrypoint hashes the
 * password, then removes it), rab-api and rab-worker may hold it, and each of the three must (so the check is never
 * vacuous). No other key or service holds it, and nothing outside a service's environment (health check, command,
 * entrypoint, labels) holds it. Labels name services and keys, never the value.
 */
const REDIS_URL_HOLDERS = Object.freeze(['rab-redis', 'rab-api', 'rab-worker']);
function redisUrlPasswordChecks(rel, services) {
  const out = [];
  for (const name of REDIS_URL_HOLDERS) {
    const value = String(envOf(services[name] ?? {}).REDIS_URL ?? '');
    out.push([value.includes(REDIS_SENTINEL_PASSWORD), `${rel}: ${name} receives the deploy's REDIS_URL (the planted test value reaches it)`]);
  }
  for (const [name, svc] of Object.entries(services)) {
    const env = envOf(svc ?? {});
    const allowedKeys = REDIS_URL_HOLDERS.includes(name) ? ['REDIS_URL'] : [];
    const holders = Object.entries(env).filter(([k, v]) => String(v ?? '').includes(REDIS_SENTINEL_PASSWORD) && !allowedKeys.includes(k)).map(([k]) => k);
    out.push([holders.length === 0, `${rel}: ${name} carries the Redis password only as REDIS_URL of ${REDIS_URL_HOLDERS.join(', ')}${holders.length ? ` (found in ${holders.join(', ')})` : ''}`]);
    const rest = { ...(svc ?? {}) };
    delete rest.environment;
    out.push([!JSON.stringify(rest).includes(REDIS_SENTINEL_PASSWORD), `${rel}: ${name} carries the Redis password nowhere outside its environment (health check, command, entrypoint, labels)`]);
  }
  return out;
}

/**
 * H250: db-setup's credential-free hand-over volume in one rendered model. Pure: [ok, label] pairs. With a db-setup service
 * (`writer`): the volume is declared (this project's own plain local volume: not external, no name override, no driver
 * options) and no other volume is named like it; db-setup mounts it exactly once read-WRITE and each of `readers` (the API,
 * the Worker) exactly once read-only, at exactly /run/crewflow/db-target; no other service mounts it; nothing else (a bind,
 * another volume) is mounted and no tmpfs placed at / under that directory. Without db-setup (docker-compose.local-build.yml)
 * nothing declares or mounts it. Labels name services only.
 */
function dbTargetVolumeChecks(rel, model, { writer = 'db-setup', readers = [] } = {}) {
  const services = model?.services ?? {};
  const vols = model?.volumes && typeof model.volumes === 'object' ? model.volumes : {};
  const hasWriter = Boolean(services[writer]);
  const out = [];
  const decl = vols[DB_TARGET_VOLUME];
  const aliases = Object.entries(vols).filter(([k, v]) => k !== DB_TARGET_VOLUME && String(v?.name ?? '').endsWith(DB_TARGET_VOLUME)).map(([k]) => k);
  if (hasWriter) {
    const project = model?.name;
    const plain = Boolean(decl) && !decl.external
      && (decl.name === undefined || decl.name === null || (Boolean(project) && String(decl.name) === `${project}_${DB_TARGET_VOLUME}`))
      && (decl.driver === undefined || decl.driver === null || decl.driver === 'local')
      && !(decl.driver_opts && Object.keys(decl.driver_opts).length);
    out.push([plain, `${rel}: declares the ${DB_TARGET_VOLUME} hand-over as this project's own plain local volume (H250; not external, no name override, no driver options)`]);
  } else {
    out.push([!decl, `${rel}: declares no ${DB_TARGET_VOLUME} volume (no db-setup writes a hand-over here)`]);
  }
  out.push([aliases.length === 0, `${rel}: no other volume is named like ${DB_TARGET_VOLUME}${aliases.length ? ` (found ${aliases.join(', ')})` : ''}`]);
  const problems = [];
  for (const [name, svc] of Object.entries(services)) {
    let mounts = 0;
    for (const v of svc?.volumes ?? []) {
      if (!v || typeof v !== 'object') continue;
      const isVolume = v.type === 'volume' && v.source === DB_TARGET_VOLUME;
      if (!isVolume && !underTargetDir(v.target)) continue;
      if (!isVolume) { problems.push(`${name} mounts something other than the hand-over at ${normDir(v.target)}`); continue; }
      mounts += 1;
      if (normDir(v.target) !== DB_TARGET_DIR) problems.push(`${name} mounts it at ${normDir(v.target)}`);
      if (hasWriter && name === writer) { if (v.read_only === true) problems.push(`${name} mounts it read-only (db-setup writes it)`); }
      else if (hasWriter && readers.includes(name)) { if (v.read_only !== true) problems.push(`${name} mounts it read-write (only db-setup writes it)`); }
      else problems.push(`${name} mounts it (only db-setup and the API / Worker may)`);
    }
    if (hasWriter && (name === writer || readers.includes(name)) && mounts !== 1) problems.push(`${name} mounts it ${mounts} times (exactly once)`);
    const tmpfs = svc?.tmpfs === undefined || svc?.tmpfs === null ? [] : Array.isArray(svc.tmpfs) ? svc.tmpfs : [svc.tmpfs];
    for (const t of tmpfs) if (underTargetDir(String(t).split(':')[0])) problems.push(`${name} has a tmpfs at ${normDir(String(t).split(':')[0])}`);
  }
  out.push([problems.length === 0, `${rel}: ${DB_TARGET_VOLUME} is read-write on db-setup, read-only on ${readers.join(' / ') || 'the API / Worker'}, on no other service, nothing else at ${DB_TARGET_DIR}${problems.length ? ` (${problems.join('; ')})` : ''}`]);
  return out;
}
/** Former names (the retired-volume rule, inverted by H250). */
const RETIRED_TARGET_VOLUME = DB_TARGET_VOLUME;
const RETIRED_TARGET_DIR = DB_TARGET_DIR;
const retiredTargetVolumeChecks = (rel, model, opts) => dbTargetVolumeChecks(rel, model, opts);
void RETIRED_TARGET_VOLUME;
void RETIRED_TARGET_DIR;

/**
 * The H250 database-setup contract in one rendered model (owner decision 2027-01-02, the Twenty Helm way: Twenty's
 * packages/twenty-docker/helm/twenty/templates/deployment-server.yaml wait-for-db + ensure-database-exists initContainers;
 * pattern only, nothing copied). Pure: [ok, label] pairs. `runtimeNames` = [api, worker]. Options: `selfWait` (production,
 * external-db: no depends_on, the committed bounded wait; dev / QA: after exactly a healthy db), `bundledCa` (false in
 * external-db: no CA mount), `expectedSetupUrl` (the admin URL db-setup must render). `requireHarden` is accepted and ignored
 * (db-harden is retired everywhere). Labels name services and variables only, never a value.
 */
function dbSetupContractChecks(rel, services, [apiName, workerName], { selfWait, requireHarden = false, bundledCa = true, expectedSetupUrl } = {}) {
  void requireHarden;
  const waitsItself = selfWait ?? (rel === PRODUCTION_FILE || rel === EXTERNAL_FILE);
  // bundledCa false (docker-compose.external-db.yml, 3.4): no service mounts anything at the bundled db's CA directory.
  const caOk = (svc) => (bundledCa ? mountAt(svc, DB_CA_DIR)?.read_only === true : mountAt(svc, DB_CA_DIR) === undefined);
  const caLabel = bundledCa ? 'mounts the db CA read-only' : 'mounts no bundled db CA (there is no bundled db, 3.4)';
  const out = [];
  const setup = services['db-setup'];
  out.push([Boolean(setup), `${rel}: has the one-shot db-setup service (H250: the one start-up database job)`]);
  let setupSecret = null;
  if (setup) {
    out.push([JSON.stringify(setup.entrypoint ?? null) === JSON.stringify(['./db-setup.sh']) && !setup.command, `${rel}: db-setup runs exactly ./db-setup.sh (entrypoint, no command; H250: the wait-for-db wrapper is retired)`]);
    out.push([String(setup.restart ?? 'no') === 'no', `${rel}: db-setup restart is "no" (one-shot)`]);
    out.push([!(setup.ports ?? []).length, `${rel}: db-setup publishes no port`]);
    if (waitsItself) {
      const start = dbSetupSelfWaitProblems(services, { renderedWait: WAIT_SECONDS_DEFAULT });
      out.push([start.length === 0, `${rel}: db-setup waits for the database itself (no depends_on, the committed bounded wait; with CREWFLOW_BUNDLED_DB=0 there is no db container)${start.length ? ` (${start.join('; ')})` : ''}`]);
    } else {
      const deps = setup.depends_on;
      const onlyHealthyDb = Boolean(deps) && !Array.isArray(deps) && JSON.stringify(Object.keys(deps)) === JSON.stringify(['db']) && deps.db?.condition === 'service_healthy';
      out.push([onlyHealthyDb, `${rel}: db-setup starts after exactly a healthy db (dev / QA always have the bundled db)`]);
    }
    out.push([caOk(setup), `${rel}: db-setup ${caLabel}`]);
    setupSecret = envOf(setup).APP_SECRET;
    out.push([typeof setupSecret === 'string' && setupSecret.length >= 32, `${rel}: db-setup has APP_SECRET (H250: it derives the crewflow_owner password from it; 32+ characters)`]);
    out.push([String(setup.user ?? '') === '1000:1000' && setup.read_only === true, `${rel}: db-setup runs as 1000:1000 with a read-only root`]);
    const setupUrl = envOf(setup).PG_DATABASE_URL;
    const f = urlFacts(setupUrl);
    const adminOk = Boolean(f) && f.login !== OWNER_LOGIN && f.login !== '' && f.password && f.sslmode === 'verify-full' && (expectedSetupUrl === undefined || String(setupUrl) === expectedSetupUrl);
    out.push([adminOk, `${rel}: db-setup's PG_DATABASE_URL is the ADMIN URL (never crewflow_owner; a password; sslmode=verify-full${expectedSetupUrl === undefined ? '' : '; the expected admin URL'})`]);
    out.push([!Object.prototype.hasOwnProperty.call(envOf(setup), 'PG_ADMIN_URL'), `${rel}: db-setup has no PG_ADMIN_URL (H250: one admin URL input, PG_DATABASE_URL)`]);
  }
  for (const [name, entrypoint] of [[apiName, './api-prestart.sh'], [workerName, './worker-start.sh']]) {
    const svc = services[name];
    if (!svc) continue; // reported by the "service exists" check
    out.push([JSON.stringify(svc.entrypoint ?? null) === JSON.stringify([entrypoint]) && !svc.command, `${rel}: ${name} runs ${entrypoint} as PID 1 (entrypoint, no command)`]);
    out.push([svc.init !== true, `${rel}: ${name} has no compose init (${entrypoint} execs tini itself)`]);
    const env = envOf(svc);
    for (const key of ['PG_DATABASE_URL', 'PG_ADMIN_URL']) {
      out.push([Object.prototype.hasOwnProperty.call(env, key) && String(env[key] ?? '') === '', `${rel}: ${name} pins ${key} to "" (H250: the admin URL reaches db-setup only; ${name} builds its own crewflow_owner URL)`]);
    }
    const urls = Object.entries(env).filter(([, v]) => DB_URL_VALUE.test(String(v ?? ''))).map(([k]) => k);
    out.push([urls.length === 0 && !DB_URL_VALUE.test(JSON.stringify(svc)), `${rel}: ${name} carries no database URL anywhere (environment, health check, command, labels)${urls.length ? ` (found in ${urls.join(', ')})` : ''}`]);
    out.push([setupSecret !== null && setupSecret !== undefined && String(env.APP_SECRET ?? '') === String(setupSecret), `${rel}: ${name}'s APP_SECRET is exactly db-setup's (one crewflow_owner password)`]);
    out.push([caOk(svc), `${rel}: ${name} ${caLabel}`]);
    out.push([svc.depends_on?.['db-setup']?.condition === 'service_completed_successfully', `${rel}: ${name} starts only after db-setup completed successfully (H250: the Compose initContainers)`]);
  }
  // PG_ADMIN_URL with a value: nowhere (H250: retired as an input; only the "" pin on the API and the Worker).
  const admins = Object.entries(services).filter(([, svc]) => String(envOf(svc ?? {}).PG_ADMIN_URL ?? '') !== '').map(([n]) => n);
  out.push([admins.length === 0, `${rel}: no service has a PG_ADMIN_URL value (H250: retired)${admins.length ? ` (found on ${admins.join(', ')})` : ''}`]);
  out.push(...dbHardenContractChecks(rel, services, apiName));
  // Security review I6: db-setup, the API and the Worker run ONE image (they cannot drift apart).
  const images = [setup, services[apiName], services[workerName]].map((s) => String(s?.image ?? ''));
  out.push([images[0] !== '' && images.every((i) => i === images[0]), `${rel}: db-setup, ${apiName} and ${workerName} run the same image`]);
  return out;
}

/**
 * H250: the one-shot db-harden (owner decision 2026-11-18, M1) is RETIRED: db-setup removes CREATEROLE itself in the same
 * run. Pure: [ok, label] pairs: no db-harden service, no service depends on it, no service runs `./db-setup.sh harden`.
 * The former options are accepted and ignored.
 */
function dbHardenContractChecks(rel, services, apiName, _options = {}) {
  void _options;
  const out = [];
  out.push([!services['db-harden'], `${rel}: has no db-harden service (H250: merged into db-setup, which removes CREATEROLE itself)`]);
  const waiters = Object.entries(services).filter(([, svc]) => {
    const deps = svc?.depends_on;
    return (Array.isArray(deps) ? deps : Object.keys(deps ?? {})).includes('db-harden');
  }).map(([n]) => n);
  out.push([waiters.length === 0, `${rel}: no service depends on db-harden (retired; ${apiName} and the Worker wait for db-setup)${waiters.length ? ` (found on ${waiters.join(', ')})` : ''}`]);
  const commandText = (svc) => (Array.isArray(svc?.command) ? svc.command.map(String).join(' ') : String(svc?.command ?? ''));
  const runners = Object.entries(services).filter(([, svc]) => JSON.stringify(svc?.entrypoint ?? null) === JSON.stringify(HARDEN_ENTRYPOINT) || commandText(svc).includes('db-setup.sh harden')).map(([n]) => n);
  out.push([runners.length === 0, `${rel}: no service runs ./db-setup.sh harden (retired by H250)${runners.length ? ` (found on ${runners.join(', ')})` : ''}`]);
  return out;
}

/**
 * Owner decision 2026-11-14 (#136 b): the dev database survives `docker compose down -v`. ONLY the dev file's db DATA volume
 * is external, with this exact dev-only name (never rab_devdb_data, the previous dev database). QA (throwaway) and the
 * production files keep project-scoped volumes; the CA volume stays project-scoped everywhere (a lost CA is recovered by
 * the next `up`).
 */
const DEV_DB_DATA_VOLUME = 'crewflow_dev_db_data';
const EXTERNAL_DB_VOLUMES = Object.freeze({ 'packages/rab-docker/docker-compose.yml': Object.freeze({ 'crewflow-db-data': DEV_DB_DATA_VOLUME }) });

/** The throw-away Compose project every file is rendered under (render()). */
const RENDER_PROJECT = 'compose-isolation-check';
/** The bundled db's top-level resources, compared with production's (security review of F2, L2-1). */
const DB_NETWORK = 'crewflow-db';
const DB_VOLUME_KEYS = Object.freeze(['crewflow-db-data', 'crewflow-db-ca']);
/** Strips the throw-away project prefix from a rendered resource name, so a custom `name:` stands out. */
const unprefixed = (resource) => {
  if (!resource || typeof resource !== 'object') return resource ?? null;
  const out = { ...resource };
  if (typeof out.name === 'string' && out.name.startsWith(`${RENDER_PROJECT}_`)) out.name = out.name.slice(RENDER_PROJECT.length + 1);
  return out;
};

/**
 * Part F2 (X2.3): the dev and QA `db` services are verbatim copies of production's. Pure: [ok, label] pairs comparing the
 * two rendered models (same throw-away project, dummy values and password sentinel, so identical text renders
 * identically): the `db` service; the crewflow-db network (internal, no custom name); and the two db volumes (never
 * external, no custom name), EXCEPT the volumes `externalVolumes` names ({key: exact external name}): those must be
 * external with exactly that name (owner decision 2026-11-14: the dev data volume, DEV_EXTERNAL_DB_VOLUMES). Names the
 * differing keys only, never a value.
 */
function bundledDbParityChecks(rel, model, productionModel, externalVolumes = {}) {
  const db = model?.services?.db;
  const productionDb = productionModel?.services?.db;
  if (!db || !productionDb) return [[false, `${rel}: has a bundled db rendered like ${PRODUCTION_FILE}'s (missing: ${!db ? rel : PRODUCTION_FILE})`]];
  const out = [];
  const keys = [...new Set([...Object.keys(db), ...Object.keys(productionDb)])].sort();
  const differ = keys.filter((k) => JSON.stringify(db[k] ?? null) !== JSON.stringify(productionDb[k] ?? null));
  out.push([differ.length === 0, `${rel}: db renders exactly as ${PRODUCTION_FILE}'s db${differ.length ? ` (differs in ${differ.join(', ')})` : ''}`]);
  const net = unprefixed(model.networks?.[DB_NETWORK]);
  out.push([
    Boolean(net) && net.internal === true && !net.external && net.name === DB_NETWORK && JSON.stringify(net) === JSON.stringify(unprefixed(productionModel.networks?.[DB_NETWORK])),
    `${rel}: the ${DB_NETWORK} network is production's (internal, not external, no custom name)`,
  ]);
  for (const key of DB_VOLUME_KEYS) {
    const vol = unprefixed(model.volumes?.[key]);
    const externalName = externalVolumes[key];
    if (externalName) {
      const keys = Object.keys(vol ?? {}).sort();
      out.push([
        Boolean(vol) && vol.external === true && vol.name === externalName && JSON.stringify(keys) === JSON.stringify(['external', 'name']),
        `${rel}: the ${key} volume is external with exactly the name ${externalName} (survives \`down -v\`; owner decision 2026-11-14)`,
      ]);
      continue;
    }
    out.push([
      Boolean(vol) && !vol.external && vol.name === key && JSON.stringify(vol) === JSON.stringify(unprefixed(productionModel.volumes?.[key])),
      `${rel}: the ${key} volume is production's (project-scoped, not external, no custom name)`,
    ]);
  }
  return out;
}

/**
 * Part F2 security review, L2-4: the committed TEXT of a file's `db` service (from `  db:` to the next service or top-level
 * key), normalised: `$$` -> `$`, and the POSTGRES_PASSWORD interpolation (dev and QA use their own variable name, L4)
 * replaced by a placeholder (production's `${PG_DATABASE_PASSWORD:-}` since 2026-11-17, dev / QA's `${..._DB_PASSWORD:?...}`).
 * Returns null when the file has no `db` service.
 */
function rawDbServiceText(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.indexOf('  db:');
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^( {2}\S|\S)/.test(lines[end])) end += 1;
  while (end > start + 1 && lines[end - 1].trim() === '') end -= 1;
  return lines
    .slice(start, end)
    .join('\n')
    .split('$$')
    .join('$')
    .replace(/^(\s*POSTGRES_PASSWORD: )\$\{[A-Z0-9_]+:[?-][^}\n]*\}$/m, '$1${PASSWORD}');
}

/** Pure: [ok, label] comparing two committed `db` texts (rawDbServiceText of each). */
function rawDbTextParityChecks(rel, text, productionText) {
  const mine = rawDbServiceText(text);
  const theirs = rawDbServiceText(productionText);
  return [[mine !== null && theirs !== null && mine === theirs, `${rel}: the committed db service text is ${BUNDLED_FILE}'s, word for word (after $$ -> $ and the password variable)`]];
}

/**
 * Part F2 security review, L2-2: only db mounts the data volume (the retired setup volume is refused in every file by
 * retiredTargetVolumeChecks). Pure: [ok, label] pairs over a rendered model's services.
 */
function dbVolumeMountChecks(rel, services) {
  const allowed = { 'crewflow-db-data': ['db'] };
  const violations = [];
  for (const [name, svc] of Object.entries(services)) {
    for (const [source, who] of Object.entries(allowed)) {
      const mounts = (svc?.volumes ?? []).some((v) => v && typeof v === 'object' && v.source === source);
      if (mounts && !who.includes(name)) violations.push(`${name} mounts ${source}`);
    }
  }
  return [[violations.length === 0, `${rel}: only db mounts crewflow-db-data${violations.length ? ` (${violations.join('; ')})` : ''}`]];
}

/**
 * Part F2 security review, L2-3 and L4, under H250: in a NON-production file db-setup's one admin URL (PG_DATABASE_URL) is
 * PINNED to the bundled superuser at host `db` (never the `${PG_DATABASE_URL...}` / `${PG_ADMIN_URL...}` interpolation
 * production offers for your own database), and db-setup has no PG_ADMIN_URL. The API and the Worker (`runtimeNames`) commit
 * PG_DATABASE_URL and PG_ADMIN_URL as exactly "" and a REQUIRED APP_SECRET (`${...:?...}`), as db-setup does. The file never
 * interpolates production's PG_DATABASE_PASSWORD or a retired crewflow_owner password variable. `rawDoc` is the parsed,
 * uninterpolated YAML (comments are not part of it). Pure; labels never print a value.
 */
const REQUIRED_INTERPOLATION = /^\$\{[A-Z0-9_]+:\?[^}]+\}$/;
function nonProductionDbSetupChecks(rel, services, rawDoc, runtimeNames = []) {
  const out = [];
  const rawEnv = rawDoc?.services?.['db-setup']?.environment ?? {};
  const rawUrl = String(rawEnv.PG_DATABASE_URL ?? '');
  out.push([rawUrl !== '' && !rawUrl.includes('${PG_ADMIN_URL') && !rawUrl.includes('${PG_DATABASE_URL'), `${rel}: db-setup's PG_DATABASE_URL is pinned to the bundled db (no \${PG_ADMIN_URL} / \${PG_DATABASE_URL} interpolation: no external-database mode)`]);
  out.push([!Object.prototype.hasOwnProperty.call(rawEnv, 'PG_ADMIN_URL'), `${rel}: db-setup commits no PG_ADMIN_URL (H250: one admin URL input)`]);
  const admin = urlFacts(services['db-setup']?.environment?.PG_DATABASE_URL);
  out.push([admin?.host === 'db' && admin?.login === 'postgres', `${rel}: db-setup's rendered PG_DATABASE_URL is the bundled superuser (postgres) at host db`]);
  out.push([REQUIRED_INTERPOLATION.test(String(rawEnv.APP_SECRET ?? '')), `${rel}: db-setup commits APP_SECRET as a required \${...:?...} interpolation`]);
  for (const name of runtimeNames) {
    const env = rawDoc?.services?.[name]?.environment ?? {};
    for (const key of ['PG_DATABASE_URL', 'PG_ADMIN_URL']) {
      out.push([Object.prototype.hasOwnProperty.call(env, key) && String(env[key] ?? '') === '', `${rel}: ${name} commits ${key} as exactly "" (H250: it builds its own crewflow_owner URL)`]);
    }
    out.push([REQUIRED_INTERPOLATION.test(String(env.APP_SECRET ?? '')), `${rel}: ${name} commits APP_SECRET as a required \${...:?...} interpolation`]);
  }
  const text = JSON.stringify(rawDoc ?? {});
  out.push([!text.includes('${PG_DATABASE_PASSWORD'), `${rel}: never interpolates PG_DATABASE_PASSWORD (production's variable; this file has its own)`]);
  for (const key of RETIRED_APP_PASSWORD_KEYS) out.push([!text.includes(`\${${key}`), `${rel}: never interpolates ${key} (H250: retired; the crewflow_owner password is derived from APP_SECRET)`]);
  return out;
}

/**
 * Part F2 security review, M1: ONE server per data volume. The rendered db entrypoint takes a kernel lock on a file in the
 * data volume (`flock -n` on fd 8) before it touches the volume or starts the image's entrypoint. Pure.
 */
function dbServerLockChecks(rel, services) {
  const entry = (services.db?.entrypoint ?? []).map(String).join('\n');
  const lockAt = entry.indexOf('exec 8>/var/lib/postgresql/.crewflow-server.lock');
  const flockAt = entry.search(/flock -n 8 \|\| \{[^}]*exit 1; \}/);
  const firstUse = Math.min(...['openssl', 'printf', 'exec docker-entrypoint.sh'].map((m) => (entry.indexOf(m) < 0 ? Infinity : entry.indexOf(m))));
  return [[lockAt >= 0 && flockAt > lockAt && flockAt < firstUse, `${rel}: db takes the one-server lock (flock -n on the data volume) before it touches the volume or starts postgres`]];
}

/** The YAML parser (the root devDependency `yaml`), or null when it cannot be loaded. `requireFn` is the test seam. */
function loadYamlParser(requireFn = require) {
  try {
    const YAML = requireFn(requireFn.resolve ? requireFn.resolve('yaml', { paths: [REPO] }) : 'yaml');
    return YAML && typeof YAML.parse === 'function' ? YAML : null;
  } catch {
    return null;
  }
}

/**
 * `config` inlines env_file contents into `environment` and drops the key, so which service NAMES .env.migrate is read
 * from the committed YAML itself, with the `yaml` parser (required: see the header, X1.9).
 */
function rawEnvFiles(rel, YAML = loadYamlParser()) {
  if (!YAML || typeof YAML.parse !== 'function') throw new Error('the yaml parser (root devDependency "yaml") did not load');
  const doc = YAML.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'), { merge: true });
  const out = {};
  // Compose split 3.1: the services of the ONE allowed included file count as the file's own (any other include is refused
  // by includeParseProblems, and its services would be missing here: "the parsed YAML lists every rendered service" fails).
  const services = { ...(doc?.services ?? {}) };
  if (Array.isArray(doc?.include) && doc.include.length === 1 && doc.include[0] === BUNDLED_DB_FILE) {
    const included = YAML.parse(fs.readFileSync(BUNDLED_DB_PATH, 'utf8'), { merge: true });
    for (const [name, svc] of Object.entries(included?.services ?? {})) if (!(name in services)) services[name] = svc;
  }
  for (const [name, svc] of Object.entries(services)) {
    const list = svc.env_file === undefined ? [] : Array.isArray(svc.env_file) ? svc.env_file : [svc.env_file];
    out[name] = list.map((e) => (typeof e === 'string' ? e : e.path ?? ''));
  }
  return out;
}

/**
 * Runs every check and returns the exit code. Test seams: `options.loadYaml` (the parser loader) and `options.execFileSync`
 * (every docker call: `docker compose version` and each render).
 */
function main(options = {}) {
  failures = 0;
  const exec = options.execFileSync ?? execFileSync;
  // X1.9: fail closed BEFORE anything else when the parser is unavailable (never a silent skip of the env_file checks).
  const YAML = (options.loadYaml ?? loadYamlParser)();
  if (!YAML) {
    check(false, 'the yaml parser (root devDependency "yaml") loads, so the env_file checks can run: it did not. Run `yarn install`.');
    console.log('[compose-isolation] 1 check(s) failed');
    return 1;
  }
  try {
    exec('docker', ['compose', 'version'], { stdio: 'ignore' });
  } catch {
    console.error('[compose-isolation] docker compose is not available');
    return 2;
  }
  // Compose split 3.1, with the parser (what a line check cannot see: quoted or complex keys, aliases, flow mappings).
  for (const file of composeFilesInPackages()) {
    let problems;
    try {
      problems = includeParseProblems(YAML, file, fs.readFileSync(file, 'utf8'));
    } catch (error) {
      problems = [`${path.relative(REPO, file)}: its include: could not be checked (${String(error.message).split('\n')[0]})`];
    }
    check(problems.length === 0, `${path.relative(REPO, file).split(path.sep).join('/')}: include: is allowed (3.1: only image.yml / production.yml, only ${BUNDLED_DB_FILE})${problems.length ? ` (${problems.join('; ')})` : ''}`);
  }
  let bundledShape;
  try {
    bundledShape = bundledDbParseProblems(YAML, fs.readFileSync(BUNDLED_DB_PATH, 'utf8'));
  } catch (error) {
    bundledShape = [`cannot be checked (${String(error.message).split('\n')[0]})`];
  }
  check(bundledShape.length === 0, `${BUNDLED_FILE}: holds only db and crewflow-db-data, and includes nothing${bundledShape.length ? ` (${bundledShape.join('; ')})` : ''}`);
  // The committed db text lives ONLY in the included file (production.yml and image.yml include it).
  for (const rel of [PRODUCTION_FILE, IMAGE_FILE]) {
    let own;
    try { own = rawDbServiceText(fs.readFileSync(path.join(REPO, rel), 'utf8')); } catch { own = 'unreadable'; }
    check(own === null, `${rel}: has no db service text of its own (it includes ${BUNDLED_DB_FILE})`);
  }
  const bundledText = (() => {
    try { return fs.readFileSync(BUNDLED_DB_PATH, 'utf8'); } catch { return ''; }
  })();
  let productionModel = null;
  let productionText = null;
  let productionRawText = null;
  for (const [rel, migrateName, runtimeNames, production, dbSetup] of FILES) {
    let model;
    try {
      model = render(rel, exec);
    } catch (error) {
      check(false, `${rel}: docker compose config renders (${String(error.stderr ?? error.message).split('\n')[0].replace(SENTINEL_PASSWORD, '***')})`);
      continue;
    }
    const services = model.services ?? {};
    let raw;
    try {
      raw = rawEnvFiles(rel, YAML);
    } catch (error) {
      check(false, `${rel}: the committed YAML parses, so the env_file checks can run (${String(error.message).split('\n')[0]})`);
      continue;
    }
    // The env_file checks have input: every rendered service is a service of the committed YAML the parser read.
    const unparsed = Object.keys(services).filter((name) => !Object.prototype.hasOwnProperty.call(raw, name));
    check(unparsed.length === 0, `${rel}: the parsed YAML lists every rendered service${unparsed.length ? ` (missing: ${unparsed.join(', ')})` : ''}`);
    const namesMigrateFile = (name) => (raw[name] ?? []).some((f) => /(^|\/)\.env\.migrate$/.test(f));
    // rab-ops removal (PR 2): no service (runtime, migrate, or the dev/QA files) carries anything of the ops environment.
    for (const [ok, label] of opsRefusalChecks(rel, services, raw, { production })) check(ok, label);
    for (const [ok, label] of dbPasswordChecks(rel, services)) check(ok, label);
    for (const [ok, label] of appPasswordChecks(rel, services, runtimeNames)) check(ok, label);
    for (const [ok, label] of retiredDbInputChecks(rel, services, runtimeNames)) check(ok, label);
    if (rel === PRODUCTION_FILE || rel === EXTERNAL_FILE) for (const [ok, label] of redisUrlPasswordChecks(rel, services)) check(ok, label);
    for (const [ok, label] of dbTargetVolumeChecks(rel, model, { readers: runtimeNames })) check(ok, label);
    if (dbSetup) {
      const external = rel === EXTERNAL_FILE;
      for (const [ok, label] of appSecretChecks(rel, services, ['db-setup', ...runtimeNames])) check(ok, label);
      for (const [ok, label] of dbSetupContractChecks(rel, services, runtimeNames, { selfWait: production, bundledCa: !external, expectedSetupUrl: external ? ADMIN_SENTINEL_URL : BUNDLED_SETUP_URL })) check(ok, label);
      for (const [ok, label] of dbVolumeMountChecks(rel, services)) check(ok, label);
      const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
      if (external) {
        // Compose split 3.3 / 3.4: no bundled db at all, and production.yml's document minus exactly the bundled db.
        const modelProblems = externalModelProblems(model, rel);
        check(modelProblems.length === 0, `${rel}: renders exactly its five services and nothing of the bundled db${modelProblems.length ? ` (${modelProblems.join('; ')})` : ''}`);
        let parity;
        try {
          parity = externalParseParityProblems(YAML, text, productionRawText ?? fs.readFileSync(path.join(REPO, PRODUCTION_FILE), 'utf8'), rel);
        } catch (error) {
          parity = [`cannot be compared (${String(error.message).split('\n')[0]})`];
        }
        check(parity.length === 0, `${rel}: its parsed YAML is ${PRODUCTION_FILE}'s minus the bundled db, nothing else${parity.length ? ` (${parity.join('; ')})` : ''}`);
      } else for (const [ok, label] of dbServerLockChecks(rel, services)) check(ok, label);
      if (external) {
        // Checked above: no bundled db, so no parity with production's db and no dev / QA pinning.
      } else if (rel === PRODUCTION_FILE) {
        productionModel = model;
        productionRawText = text;
        // The committed db TEXT is the included file's (compose split 3.1).
        productionText = bundledText;
        // Against itself: production's own network is internal and its db volumes are project-scoped (never external).
        for (const [ok, label] of bundledDbParityChecks(rel, model, model)) check(ok, label);
      } else {
        for (const [ok, label] of bundledDbParityChecks(rel, model, productionModel, EXTERNAL_DB_VOLUMES[rel] ?? {})) check(ok, label);
        for (const [ok, label] of rawDbTextParityChecks(rel, text, productionText ?? '')) check(ok, label);
        for (const [ok, label] of nonProductionDbSetupChecks(rel, services, YAML.parse(text, { merge: true }), runtimeNames)) check(ok, label);
      }
    }
    const migrate = migrateName ? services[migrateName] : undefined;
    // A migration service (none is committed today): on an owner-login file nothing may read .env.migrate.
    const ownerLogin = rel === 'packages/rab-docker/docker-compose.production.yml' || rel === EXTERNAL_FILE || rel === 'packages/rab-docker/docker-compose.local-build.yml';
    if (migrateName) check(Boolean(migrate), `${rel}: service ${migrateName} exists`);
    else {
      // O3: the API migrates on start; a migration service would be a second migrating process.
      for (const name of ['rab-migrate', 'migrate']) check(!services[name], `${rel}: has no ${name} service (O3: the API migrates on start)`);
      check(Object.values(raw).every((files) => !files.some((f) => /\.env\.migrate$/.test(f))), `${rel}: no service names .env.migrate`);
    }
    if (migrate) {
      if (ownerLogin) {
        // Owner-login deployment (owner's final decision 2026-11-04): ONE login, no .env.migrate. The owner-login contract
        // (one identical PG_DATABASE_URL, no second identity) is scripts/compose-owner-login.cjs; here: nothing reads it.
        check(envOf(migrate).PG_DATABASE_URL !== SENTINEL_URL, `${rel}: ${migrateName} does not read .env.migrate (owner login)`);
        check(!namesMigrateFile(migrateName), `${rel}: ${migrateName} names no .env.migrate (owner login)`);
      } else {
        check(envOf(migrate).PG_DATABASE_URL === SENTINEL_URL, `${rel}: ${migrateName} receives PG_DATABASE_URL from .env.migrate`);
        check(namesMigrateFile(migrateName), `${rel}: ${migrateName} names .env.migrate as its env_file`);
      }
      check(String(migrate.restart ?? 'no') === 'no', `${rel}: ${migrateName} restart is "no"`);
    }
    for (const name of runtimeNames) {
      const svc = services[name];
      check(Boolean(svc), `${rel}: service ${name} exists`);
      if (!svc) continue;
      const env = envOf(svc);
      const values = Object.values(env).map((v) => String(v ?? ''));
      check(!namesMigrateFile(name), `${rel}: ${name} does not name .env.migrate`);
      check(Object.entries(raw).every(([other, files]) => other === migrateName || !files.some((f) => /\.env\.migrate$/.test(f))), `${rel}: no service but ${migrateName} names .env.migrate`);
      check(!values.some((v) => v.includes(SENTINEL_PASSWORD)), `${rel}: ${name} carries no value of the migration credential`);
      check(!values.some((v) => v.includes('crewflow_migrator')), `${rel}: ${name} carries no migrator login`);
      const authority = MIGRATION_AUTHORITY.filter((k) => String(env[k] ?? '').trim() !== '');
      check(authority.length === 0, `${rel}: ${name} holds no migration authority${authority.length ? ` (${authority.join(', ')})` : ''}`);
      if (migrateName) {
        const dep = (svc.depends_on ?? {})[migrateName];
        check(dep?.condition === 'service_completed_successfully', `${rel}: ${name} depends on ${migrateName} completing successfully`);
      } else {
        check(!(svc.depends_on ?? {})['rab-migrate'], `${rel}: ${name} does not depend on a rab-migrate (O3)`);
      }
      if (production) {
        const legacy = ['DATABASE_URL', 'DATABASE_DIRECT_URL', 'DB_POOL_MAX'].filter((k) => k in env);
        check(legacy.length === 0, `${rel}: ${name} declares no legacy database name${legacy.length ? ` (${legacy.join(', ')})` : ''}`);
      }
    }
    if (production && migrate) {
      check(!migrate.profiles || migrate.profiles.length === 0, `${rel}: ${migrateName} has no profile (it always runs first)`);
      check(JSON.stringify(migrate.command ?? []).includes('deploy-prepare.js'), `${rel}: ${migrateName} runs deploy-prepare.js`);
    }
    if (production) {
      if (ownerLogin) check(!('CREWFLOW_PROVISIONER_ENABLED' in (services['rab-worker']?.environment ?? {})), `${rel}: rab-worker sets no separated provisioner switch (in-process provisioning, owner login)`);
      else check(services['rab-worker']?.environment?.CREWFLOW_PROVISIONER_ENABLED === 'true', `${rel}: rab-worker keeps CREWFLOW_PROVISIONER_ENABLED "true" (gate G2 not passed)`);
    }
  }
  // OWNER REQUIREMENT (H250): no admin URL reaches the API or the Worker in any deploy variant.
  for (const variant of ADMIN_REACH_VARIANTS) {
    for (const [ok, label] of adminUrlReachChecks(variant, { exec, YAML })) check(ok, label);
  }
  console.log(`[compose-isolation] ${failures === 0 ? 'all checks passed' : `${failures} check(s) failed`}`);
  return failures === 0 ? 0 : 1;
}

/**
 * OWNER REQUIREMENT (H250): the deploy variants in which no admin URL may reach the API / the Worker. `files` relative to
 * the repository (or absolute: a test's weakened copy); `runtime` = [api, worker]; `env`: extra compose.env values.
 */
const DO_FILE = 'packages/rab-docker/digitalocean/docker-compose.digitalocean.yml';
const ADMIN_REACH_VARIANTS = Object.freeze([
  { label: 'digitalocean (image + digitalocean override)', files: [IMAGE_FILE, DO_FILE], runtime: ['rab-api', 'rab-worker'], env: { CREWFLOW_BUNDLED_DB: '0' } },
  { label: 'image', files: [IMAGE_FILE], runtime: ['rab-api', 'rab-worker'] },
  { label: 'external-db', files: [EXTERNAL_FILE], runtime: ['rab-api', 'rab-worker'] },
  { label: 'production', files: [PRODUCTION_FILE], runtime: ['rab-api', 'rab-worker'] },
  { label: 'dev (docker-compose.yml)', files: ['packages/rab-docker/docker-compose.yml'], runtime: ['server', 'worker'] },
  { label: 'qa', files: ['packages/rab-docker/docker-compose.qa.yml'], runtime: ['server', 'worker'] },
]);
/** A key only compose.env (the interpolation file) holds: if it reaches a service, compose.env was read as an env_file. */
const COMPOSE_ENV_MARKER_KEY = 'CREWFLOW_COMPOSE_ENV_MARKER';
const COMPOSE_ENV_MARKER = 'SENTINEL-COMPOSE-ENV-ONLY-8e1f4a'; // gitleaks:allow (synthetic marker, not a credential)
const COMPOSE_ENV_FILE = /(^|[/\\])compose(\.[^/\\]*)?\.env$/;

/**
 * The fixture env files of one variant (the gate carries its own; nothing of this machine is read): compose.env (the
 * interpolation file: every required value, the admin URL in PG_DATABASE_URL, the retired inputs planted, the marker), and
 * in the secrets directory database.env / runtime.env, each with the admin URL PLANTED under PG_DATABASE_URL and
 * PG_ADMIN_URL (a stale or misplaced entry must still not reach the API / Worker). Returns the text of each file.
 */
function adminReachFixtures(variant, secretsDir) {
  const composeEnv = {
    ...DUMMY_ENV,
    PG_DATABASE_URL: ADMIN_SENTINEL_URL,
    CREWFLOW_SECRETS_DIR: String(secretsDir).split(path.sep).join('/'),
    CREWFLOW_REDIS_IMAGE: `redis@sha256:${'2'.repeat(64)}`,
    CREWFLOW_REDIS_CONF: '/etc/crewflow/redis.conf',
    [COMPOSE_ENV_MARKER_KEY]: COMPOSE_ENV_MARKER,
    ...(variant.env ?? {}),
  };
  const planted = `PG_DATABASE_URL=${ADMIN_SENTINEL_URL}\nPG_ADMIN_URL=${ADMIN_SENTINEL_URL}\n`;
  return {
    'compose.env': `${Object.entries(composeEnv).map(([k, v]) => `${k}=${v}`).join('\n')}\n`,
    'database.env': planted,
    'runtime.env': `${planted}REDIS_URL=redis://crewflow:${REDIS_SENTINEL_PASSWORD}@rab-redis:6379\nCREWFLOW_AUDIT_SINK=stdout\n`,
  };
}

/** Renders one variant with its fixtures (`docker compose --env-file compose.env config`). Test seam: `exec`. */
function renderVariant(variant, exec = execFileSync) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-admin-reach-'));
  try {
    const project = path.join(tmp, 'rab-docker');
    const secrets = path.join(tmp, 'secrets');
    fs.mkdirSync(project);
    fs.mkdirSync(secrets);
    stageIncludedFiles(project);
    fs.mkdirSync(path.join(tmp, 'rab-server'));
    fs.writeFileSync(path.join(tmp, 'rab-server', '.env'), '');
    fs.writeFileSync(path.join(project, '.env'), '');
    const fixtures = adminReachFixtures(variant, secrets);
    const composeEnv = path.join(tmp, 'compose.env');
    fs.writeFileSync(composeEnv, fixtures['compose.env'], { mode: 0o600 });
    fs.writeFileSync(path.join(secrets, 'database.env'), fixtures['database.env'], { mode: 0o600 });
    fs.writeFileSync(path.join(secrets, 'runtime.env'), fixtures['runtime.env'], { mode: 0o600 });
    fs.writeFileSync(path.join(secrets, 'do-pg-ca.crt'), '', { mode: 0o600 });
    const args = ['compose', '--env-file', composeEnv, '--project-directory', project, '-p', RENDER_PROJECT];
    for (const f of variant.files) args.push('-f', path.isAbsolute(f) ? f : path.join(REPO, f));
    args.push('--profile', '*', 'config', '--format', 'json');
    return JSON.parse(exec('docker', args, { env: strippedProcessEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The decoded login of every postgres URL in a text (the JSON of a service); null = unparseable. Never the password. */
function postgresUrlLogins(text) {
  return [...String(text).matchAll(/postgres(?:ql)?:\/\/[^\s"'\\]*/gi)].map((m) => {
    try { return decodeURIComponent(new URL(m[0]).username); } catch { return null; }
  });
}

/**
 * OWNER REQUIREMENT (H250), pure: [ok, label] pairs for one rendered variant. For each API / Worker service (`runtime`): it
 * exists; PG_DATABASE_URL and PG_ADMIN_URL are present and exactly ""; every postgres URL anywhere in its definition logs in
 * as crewflow_owner (none is expected at all: the "" pins); no admin password (the operator's, the bundled superuser's)
 * reaches it; compose.env is not one of its env_files (rendered: compose.env's marker is absent; raw: no env_file path names
 * a compose.env). `rawEnvFileNames` = {service: [env_file paths]} from the committed YAML of every file of the variant.
 */
function adminUrlReachProblems(label, model, runtime, rawEnvFileNames = {}) {
  const out = [];
  const services = model?.services ?? {};
  for (const name of runtime) {
    const svc = services[name];
    out.push([Boolean(svc), `admin URL reach, ${label}: ${name} exists`]);
    if (!svc) continue;
    const env = envOf(svc);
    for (const key of ['PG_DATABASE_URL', 'PG_ADMIN_URL']) {
      out.push([Object.prototype.hasOwnProperty.call(env, key) && String(env[key] ?? '') === '', `admin URL reach, ${label}: ${name}'s ${key} is "" (H250: the admin URL reaches db-setup only)`]);
    }
    const text = JSON.stringify(svc);
    const others = postgresUrlLogins(text).filter((l) => l !== OWNER_LOGIN);
    out.push([others.length === 0, `admin URL reach, ${label}: ${name} carries no postgres URL whose login is not crewflow_owner${others.length ? ` (${others.length} found; logins not shown)` : ''}`]);
    out.push([![ADMIN_SENTINEL_PASSWORD, DB_SENTINEL_PASSWORD, RETIRED_SENTINEL_PASSWORD].some((x) => text.includes(x)), `admin URL reach, ${label}: ${name} carries no admin password (the operator's, the bundled superuser's, or one planted under a retired name)`]);
    const rawCompose = (rawEnvFileNames[name] ?? []).filter((f) => COMPOSE_ENV_FILE.test(String(f)));
    out.push([!Object.prototype.hasOwnProperty.call(env, COMPOSE_ENV_MARKER_KEY) && !text.includes(COMPOSE_ENV_MARKER) && rawCompose.length === 0, `admin URL reach, ${label}: ${name} does not read compose.env as an env_file (it is only the interpolation file; it holds the admin URL)`]);
  }
  return out;
}

/** Renders one variant and runs adminUrlReachProblems on it. A render failure is a FAILED check. Test seams: exec, YAML. */
function adminUrlReachChecks(variant, { exec = execFileSync, YAML = loadYamlParser() } = {}) {
  let model;
  try {
    model = renderVariant(variant, exec);
  } catch (error) {
    const first = [ADMIN_SENTINEL_PASSWORD, DB_SENTINEL_PASSWORD, RETIRED_SENTINEL_PASSWORD].reduce((t, x) => t.split(x).join('***'), String(error.stderr ?? error.message).split('\n')[0]);
    return [[false, `admin URL reach, ${variant.label}: docker compose config renders with the fixtures (${first})`]];
  }
  const names = {};
  try {
    for (const f of variant.files) {
      const doc = YAML.parse(fs.readFileSync(path.isAbsolute(f) ? f : path.join(REPO, f), 'utf8'), { merge: true });
      for (const [name, svc] of Object.entries(doc?.services ?? {})) {
        const list = svc?.env_file === undefined || svc?.env_file === null ? [] : Array.isArray(svc.env_file) ? svc.env_file : [svc.env_file];
        (names[name] ??= []).push(...list.map((e) => (typeof e === 'string' ? e : e?.path ?? '')));
      }
    }
  } catch (error) {
    return [[false, `admin URL reach, ${variant.label}: the committed YAML parses (${String(error.message).split('\n')[0]})`]];
  }
  return adminUrlReachProblems(variant.label, model, variant.runtime, names);
}

module.exports = {
  loadYamlParser,
  rawEnvFiles,
  main,
  FILES,
  opsRefusalChecks,
  dbPasswordChecks,
  appPasswordChecks,
  redisUrlPasswordChecks,
  REDIS_SENTINEL_PASSWORD,
  retiredTargetVolumeChecks,
  dbTargetVolumeChecks,
  DB_TARGET_VOLUME,
  DB_TARGET_DIR,
  appSecretChecks,
  retiredDbInputChecks,
  RETIRED_DB_INPUTS,
  RETIRED_APP_PASSWORD_KEYS,
  APP_SECRET_SENTINEL,
  ADMIN_SENTINEL_PASSWORD,
  ADMIN_SENTINEL_URL,
  RETIRED_SENTINEL_PASSWORD,
  RETIRED_SENTINEL_URL,
  BUNDLED_SETUP_URL,
  ADMIN_REACH_VARIANTS,
  adminReachFixtures,
  renderVariant,
  adminUrlReachProblems,
  adminUrlReachChecks,
  postgresUrlLogins,
  COMPOSE_ENV_MARKER_KEY,
  COMPOSE_ENV_MARKER,
  dbSetupContractChecks,
  dbHardenContractChecks,
  ADMIN_SERVICES,
  bundledDbParityChecks,
  DEV_DB_DATA_VOLUME,
  EXTERNAL_DB_VOLUMES,
  rawDbServiceText,
  rawDbTextParityChecks,
  dbVolumeMountChecks,
  nonProductionDbSetupChecks,
  dbServerLockChecks,
  PRODUCTION_FILE,
  BUNDLED_FILE,
  EXTERNAL_FILE,
  IMAGE_FILE,
  DO_FILE,
  DB_SENTINEL_PASSWORD,
  APP_SENTINEL_PASSWORD,
  render,
  OPS_ONLY_NAMES,
  OPS_SENTINEL_PASSWORD,
  OPS_SENTINEL_APP_URL,
};

if (require.main === module) process.exit(main());
