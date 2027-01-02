'use strict';
/**
 * Tests for compose-owner-login.cjs: env-file lint, raw-text lint, and the bundled-database (STATIC mode) rules.
 *
 *   node --test packages/rab-docker/scripts/compose-owner-login.test.cjs
 *
 * The rendered-model cases render docker-compose.image.yml (with its bundled `db`, DB-SETUP) once with `docker compose`
 * (they report as skipped without it; CI requires it), then mutate a COPY, so each proves one specific refusal. The FULL-mode
 * cases (the in-place docker-compose.image.yml contract) live in compose-owner-login.full.test.cjs, which lands with the
 * in-place compose edits after #61/#62.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const gate = require('./compose-owner-login.cjs');
const { STATIC_COMBO, checkStaticModel, lintEnvText, lintComposeText, durationSeconds, forbiddenReason, renderModels, staticProblems } = gate;

const assertRefused = (problems, pattern) => {
  assert.ok(problems.some((p) => pattern.test(p)), `expected a problem matching ${pattern}; got: ${problems.join(' | ') || '(none)'}`);
};
const URL_OK = 'postgresql://crewflow_owner:Zq81-not-a-real-password-77@db.internal.example:5432/crewflow?sslmode=verify-full'; // gitleaks:allow
// DB-SETUP: PG_DATABASE_URL is a compose.env interpolation value now, never a database.env entry.
const DATABASE_OK = [
  'PG_SSL_CA_CERT_PATH=/run/crewflow/pg-ca.crt',
  'PG_EXPECTED_DATABASE_NAME=crewflow',
  'CREWFLOW_DEPLOYMENT_ENVIRONMENT=production',
  'CREWFLOW_DEPLOYMENT_ID=6f1e3c1a-4b8e-4d7a-9a0b-2c3d4e5f6a7b',
].join('\n');

// ------------------------------------------------------------------------------------------------ pure helpers

test('durations: compose renderings parse to seconds', () => {
  assert.equal(durationSeconds('45s'), 45);
  assert.equal(durationSeconds('15m0s'), 900);
  assert.equal(durationSeconds('1h2m3s'), 3723);
  assert.equal(durationSeconds('1m30.5s'), 90.5);
  assert.ok(Number.isNaN(durationSeconds(undefined)));
  assert.ok(Number.isNaN(durationSeconds('soon')));
});

test('forbidden names: every second database identity, role password, authority and the mode switch are refused', () => {
  assert.equal(forbiddenReason('PG_DATABASE_URL'), null);
  assert.equal(forbiddenReason('APP_SECRET'), null);
  for (const name of [
    'DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'DATABASE_DIRECT_URL', 'PG_WORKER_DATABASE_URL', 'CREWFLOW_PROVISIONER_DATABASE_URL',
    'CREWFLOW_MIGRATION_DATABASE_URL', 'CREWFLOW_PRESTART_MIGRATION_DATABASE_URL', 'PG_DATABASE_REPLICA_URL', 'PG_DATABASE_REPLICA_MAX_LAG_MS',
    'PG_OPS_APP_DATABASE_URL', 'POSTURE_DATABASE_URL', 'DRIFT_DATABASE_URL', 'SOME_OTHER_DATABASE_URL', 'TEST_DATABASE_URL',
    'CREWFLOW_MIGRATION_APPROVED', 'CREWFLOW_BOOTSTRAP_PASSWORD', 'CREWFLOW_APP_BOOTSTRAP_PASSWORD', 'CREWFLOW_WORKER_BOOTSTRAP_PASSWORD',
    'CREWFLOW_MIGRATOR_PASSWORD', 'CREWFLOW_OPS_RUN', 'ALLOW_PRODUCTION_DB_COMMANDS', 'DB_TARGET', 'CREWFLOW_DB_MODE', 'PGPASSWORD',
    'PGHOST', 'PGCONNECT_TIMEOUT', 'NODE_OPTIONS', 'BOOTSTRAP_ADMIN_PASSWORD', 'BOOTSTRAP_ADMIN_ROLE', 'WORKER_CLAIM_MODE', 'CREWFLOW_PROVISIONER_ENABLED',
  ]) {
    assert.ok(forbiddenReason(name), `${name} must be forbidden`);
  }
  assert.match(forbiddenReason('CREWFLOW_MIGRATION_APPROVED'), /approval mode none; there is no token/);
  assert.match(forbiddenReason('CREWFLOW_DB_MODE'), /no mode switch/);
  // Part C4: the retired HWS runtime switch is forbidden in every service and env file, whatever its value.
  assert.match(forbiddenReason('HWS_RUNTIME_ENABLED'), /retired \(Part C4.*"true" included/);
  assert.match(forbiddenReason('WORKSPACE_PROVISIONER_INTERVAL_SECONDS'), /retired \(Part C4.*built only on the server/);
});

// rab-ops removal (PR 2, plan §2.6): the separated operations container is gone, but every one of its variables stays
// refused, by exact name and as a whole family, in a rendered service and in every env file.
const RETIRED_OPS_NAMES = Object.freeze([
  'CREWFLOW_OPS_RUN', 'PG_OPS_APP_DATABASE_URL', 'CREWFLOW_OPS_ACTOR_SOURCE', 'CREWFLOW_OPS_ACTOR_ID', 'CREWFLOW_OPS_CHANGE_REF',
]);

test('DENIAL: every retired ops variable (PG_OPS_* / CREWFLOW_OPS_*) is still refused, including unknown family members', () => {
  for (const name of RETIRED_OPS_NAMES) assert.ok(forbiddenReason(name), `${name} must be refused`);
  // The family pattern catches every name, not only the five known ones.
  for (const name of [...RETIRED_OPS_NAMES.filter((n) => n.startsWith('CREWFLOW_OPS_')), 'CREWFLOW_OPS_ANYTHING_NEW', 'PG_OPS_SOMETHING']) {
    assert.match(forbiddenReason(name), /retired separated-mode operations variable/, name);
  }
});

test('DENIAL: an env file carrying any retired ops variable fails the env-file lint (database, runtime and compose)', () => {
  for (const name of RETIRED_OPS_NAMES) {
    const value = name.endsWith('_URL') ? URL_OK : 'one-off';
    assertRefused(lintEnvText('database', `${DATABASE_OK}\n${name}=${value}`), new RegExp(`^${name}: `));
    assertRefused(lintEnvText('runtime', `${name}=${value}`), new RegExp(`^${name}: `));
    assertRefused(lintEnvText('compose', `${name}=${value}`), new RegExp(`^${name}: `));
  }
});

// ------------------------------------------------------------------------------------------------ env-file lint

test('the committed templates and compose text pass the static checks', () => {
  assert.deepEqual(staticProblems(), []);
});

test('no committed template assigns CREWFLOW_MIGRATION_APPROVED or CREWFLOW_DB_MODE (they are only named in MUST-NOT lists)', () => {
  for (const file of Object.values(gate.TEMPLATES)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/^\s*(export\s+)?CREWFLOW_MIGRATION_APPROVED\s*=/m.test(text), `${file} assigns the approval token`);
    assert.ok(!/^\s*(export\s+)?CREWFLOW_DB_MODE\s*=/m.test(text), `${file} assigns the retired mode switch`);
  }
});

test('database env: a clean real file passes', () => {
  assert.deepEqual(lintEnvText('database', DATABASE_OK), []);
});

// A real public test CA (rab-server's unit fixture; the private key was discarded), read from the fixture source.
const TEST_CA = /export const TEST_CA_A = `([^`]+)`/.exec(fs.readFileSync(path.join(__dirname, '../../rab-server/src/database/postgres/__tests__/fixtures/pg-test-ca.ts'), 'utf8'))[1];
const TEST_CA_LINE = TEST_CA.trim().split('\n').join('\\n'); // one env-file line, \n escapes

test('database env: the inline CA PG_SSL_CA_CERT (one line, \\n escapes) is accepted instead of the path, never beside it; the boot rules apply', () => {
  const inline = `PG_SSL_CA_CERT=${TEST_CA_LINE}`;
  const withoutPath = DATABASE_OK.split('\n').filter((l) => !l.startsWith('PG_SSL_CA_CERT_PATH=')).join('\n');
  assert.deepEqual(lintEnvText('database', `${withoutPath}\n${inline}`), []);
  assert.deepEqual(lintEnvText('database', `${withoutPath}\nPG_SSL_CA_CERT="${TEST_CA_LINE}"`), []);
  const KEY_LABEL = ['PRIVATE', 'KEY'].join(' '); // built, so no secret scanner mistakes the fixture for a key
  const both = lintEnvText('database', `${DATABASE_OK}\n${inline}`);
  assertRefused(both, /PG_SSL_CA_CERT and PG_SSL_CA_CERT_PATH: set exactly one/);
  const key = lintEnvText('database', `${withoutPath}\n${inline}\\n-----BEGIN ${KEY_LABEL}-----\\nMIGHAgEAMBMG\\n-----END ${KEY_LABEL}-----`);
  assertRefused(key, /PG_SSL_CA_CERT contains a PRIVATE KEY block/);
  const bare = lintEnvText('database', `${withoutPath}\n${inline}\\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgAAAAAAAAAAAAAAAAAAAAAAAA`);
  assertRefused(bare, /PG_SSL_CA_CERT holds a long base64 run outside the PEM blocks, which looks like key material/);
  assertRefused(lintEnvText('database', `${withoutPath}\nPG_SSL_CA_CERT=/run/crewflow/pg-ca.crt`), /PG_SSL_CA_CERT does not contain a PEM certificate/);
  assertRefused(lintEnvText('database', `${withoutPath}\nPG_SSL_CA_CERT=-----BEGIN CERTIFICATE-----\\nMIIBfake\\n-----END CERTIFICATE-----`), /certificate 1 is not a parseable X\.509 certificate/);
  // The value is never echoed.
  for (const p of [...both, ...key, ...bare]) assert.ok(!/MIIB|MIGH/.test(p), p);
});

test('runtime env: the database CA keys belong in database.env only (I-3)', () => {
  assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\nPG_SSL_CA_CERT=${TEST_CA_LINE}`), /PG_SSL_CA_CERT: belongs in database.env only/);
  assertRefused(lintEnvText('runtime', 'CREWFLOW_AUDIT_SINK=stdout\nPG_SSL_CA_CERT_PATH=/run/crewflow/pg-ca.crt'), /PG_SSL_CA_CERT_PATH: belongs in database.env only/);
});

test('database env: the approval token is refused (O3: approval mode none, there is no token)', () => {
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nCREWFLOW_MIGRATION_APPROVED=pending-1-${'a'.repeat(64)}`), /CREWFLOW_MIGRATION_APPROVED: .*no token/);
  assertRefused(lintEnvText('runtime', `export CREWFLOW_MIGRATION_APPROVED=pending-1-${'a'.repeat(64)}`), /CREWFLOW_MIGRATION_APPROVED/);
});

test('database env: a second database URL under any name is refused', () => {
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nDATABASE_URL_UNPOOLED=${URL_OK}`), /DATABASE_URL_UNPOOLED/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nPG_DATABASE_REPLICA_URL=${URL_OK}`), /PG_DATABASE_REPLICA_URL: .*replica/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nPG_WORKER_DATABASE_URL=${URL_OK}`), /PG_WORKER_DATABASE_URL/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nCREWFLOW_PROVISIONER_DATABASE_URL=${URL_OK}`), /CREWFLOW_PROVISIONER_DATABASE_URL/);
  assertRefused(lintEnvText('runtime', `SENTRY_DSN=${URL_OK}`), /SENTRY_DSN: holds a PostgreSQL URL/);
});

test('database env: libpq variables, the mode switch, committed keys, duplicates and foreign keys are refused', () => {
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nPGPASSWORD=x`), /PGPASSWORD: a libpq variable/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nCREWFLOW_DB_MODE=twenty`), /CREWFLOW_DB_MODE: there is no mode switch/);
  for (const value of ['true', 'false']) assertRefused(lintEnvText('runtime', `HWS_RUNTIME_ENABLED=${value}`), /HWS_RUNTIME_ENABLED: retired \(Part C4/);
  for (const value of ['300', '5']) assertRefused(lintEnvText('runtime', `WORKSPACE_PROVISIONER_INTERVAL_SECONDS=${value}`), /WORKSPACE_PROVISIONER_INTERVAL_SECONDS: retired \(Part C4/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nCREWFLOW_MIGRATE_ON_START=true`), /CREWFLOW_MIGRATE_ON_START: committed/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nPG_EXPECTED_DATABASE_NAME=other`), /set more than once/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nAPP_SECRET=x`), /APP_SECRET: does not belong in the shared database file/);
  assertRefused(lintEnvText('database', `${DATABASE_OK}\nCREWFLOW_WORKER_BOOTSTRAP_PASSWORD=x`), /role password/);
});

// H250 (owner decision 2027-01-02 05:55, Twenty's Helm way): compose.env holds THE database inputs, the admin URL (or, for
// the bundled db, PG_DATABASE_PASSWORD) plus APP_SECRET. Two modes:
// (a) the bundled db: PG_DATABASE_PASSWORD (its superuser) and APP_SECRET, no URL (compose builds db-setup's admin URL);
// (b) CREWFLOW_BUNDLED_DB=0 + PG_DATABASE_URL (your database's ADMIN login, direct host) + APP_SECRET.
const COMPOSE_BASE = `CREWFLOW_IMAGE_TAG=sha256:${'a'.repeat(64)}\nCREWFLOW_REDIS_IMAGE=redis@sha256:${'b'.repeat(64)}\nCREWFLOW_SECRETS_DIR=/etc/crewflow/secrets`;
const APP_SECRET_OK = 'e'.repeat(96);
const APP_PW = 'd'.repeat(64);
const COMPOSE_DB_PW = `${COMPOSE_BASE}\nPG_DATABASE_PASSWORD=${'c'.repeat(64)}`;
const COMPOSE_OK = `${COMPOSE_DB_PW}\nAPP_SECRET=${APP_SECRET_OK}`;
const ADMIN_OK = URL_OK.replace('crewflow_owner', 'doadmin');
const OWN = `${COMPOSE_BASE}\nCREWFLOW_BUNDLED_DB=0\nAPP_SECRET=${APP_SECRET_OK}`;
const RETIRED_MSG = /retired \(H250, one db-setup job\)/;
test('H250 database modes: (a) bundled with PG_DATABASE_PASSWORD + APP_SECRET; (b) own db + the ADMIN URL in PG_DATABASE_URL + APP_SECRET', () => {
  assert.deepEqual(lintEnvText('compose', COMPOSE_OK), []);
  assert.deepEqual(lintEnvText('compose', `${COMPOSE_OK}\nCREWFLOW_BUNDLED_DB=1`), []);
  // (b) whatever the admin login is called (provider-neutral).
  for (const login of ['postgres', 'neondb_owner', 'doadmin', 'someone_admin']) {
    assert.deepEqual(lintEnvText('compose', `${OWN}\nPG_DATABASE_URL=${URL_OK.replace('crewflow_owner', login)}`), [], login);
  }
});

test('DENIAL H250 database modes: crewflow_owner (or a former separated login) in PG_DATABASE_URL, a URL beside the bundled db, own db without a URL, the bundled host with CREWFLOW_BUNDLED_DB=0', () => {
  // The retired pass-through: a hand-made crewflow_owner URL is never db-setup's input (it creates crewflow_owner).
  for (const base of [COMPOSE_OK, OWN]) assertRefused(lintEnvText('compose', `${base}\nPG_DATABASE_URL=${URL_OK}`), /^PG_DATABASE_URL: logs in as crewflow_owner, the app login db-setup creates/);
  for (const login of ['crewflow_app', 'crewflow_migrator', 'crewflow_worker', 'crewflow', 'rab_app', 'rab_secure_owner', 'rab_owner']) {
    assertRefused(lintEnvText('compose', `${OWN}\nPG_DATABASE_URL=${URL_OK.replace('crewflow_owner', login)}`), /^PG_DATABASE_URL: logs in as a former separated login or schema role/);
  }
  // One source with the bundled db: compose builds the superuser URL from PG_DATABASE_PASSWORD.
  assertRefused(lintEnvText('compose', `${COMPOSE_OK}\nPG_DATABASE_URL=${ADMIN_OK}`), /^PG_DATABASE_URL: remove it with the bundled database/);
  assertRefused(lintEnvText('compose', OWN), /^CREWFLOW_BUNDLED_DB: 0 \(no bundled db\) needs your own database's ADMIN URL in PG_DATABASE_URL/);
  assertRefused(lintEnvText('compose', `${OWN}\nPG_DATABASE_URL=`), /^CREWFLOW_BUNDLED_DB: 0 \(no bundled db\) needs your own database's ADMIN URL/);
  // Review F2: the bundled db's own host is not "your own database" (db would never start).
  assertRefused(lintEnvText('compose', `${OWN}\nPG_DATABASE_URL=${ADMIN_OK.replace('db.internal.example', 'db')}`), /^CREWFLOW_BUNDLED_DB: 0 \(no bundled db\), but PG_DATABASE_URL names the bundled host db/);
});

test('DENIAL no dummy password: PG_DATABASE_PASSWORD is required with the bundled db and refused with your own database', () => {
  assertRefused(lintEnvText('compose', `${COMPOSE_BASE}\nAPP_SECRET=${APP_SECRET_OK}`), /^PG_DATABASE_PASSWORD: required for the bundled database/);
  assertRefused(lintEnvText('compose', `${COMPOSE_BASE}\nAPP_SECRET=${APP_SECRET_OK}\nCREWFLOW_BUNDLED_DB=1`), /^PG_DATABASE_PASSWORD: required for the bundled database/);
  assertRefused(lintEnvText('compose', `${COMPOSE_DB_PW}\nAPP_SECRET=${APP_SECRET_OK}\nCREWFLOW_BUNDLED_DB=0\nPG_DATABASE_URL=${ADMIN_OK}`), /^PG_DATABASE_PASSWORD: remove it with CREWFLOW_BUNDLED_DB=0/);
});

test('DENIAL H250 APP_SECRET: required in compose.env, 32+ characters, no surrounding whitespace; never database.env / runtime.env', () => {
  assertRefused(lintEnvText('compose', COMPOSE_DB_PW), /^APP_SECRET: required in compose\.env/);
  assertRefused(lintEnvText('compose', `${COMPOSE_DB_PW}\nAPP_SECRET=`), /^APP_SECRET: required in compose\.env/);
  assertRefused(lintEnvText('compose', `${COMPOSE_DB_PW}\nAPP_SECRET=${'e'.repeat(31)}`), /^APP_SECRET: must be at least 32 characters/);
  assertRefused(lintEnvText('compose', `${COMPOSE_DB_PW}\nAPP_SECRET=" ${'e'.repeat(40)}"`), /^APP_SECRET: starts or ends with whitespace/);
  assert.deepEqual(lintEnvText('compose', `${COMPOSE_DB_PW}\nAPP_SECRET=${'e'.repeat(32)}`), []);
  assert.deepEqual(lintEnvText('compose', `${COMPOSE_DB_PW}\nAPP_SECRET=<app-secret>`, { template: true }), []);
  for (const kind of ['database', 'runtime']) {
    assertRefused(lintEnvText(kind, `${kind === 'database' ? `${DATABASE_OK}\n` : 'CREWFLOW_AUDIT_SINK=stdout\n'}APP_SECRET=${APP_SECRET_OK}`), /^APP_SECRET: set it in compose\.env \(the interpolation file; H250\)/);
  }
  // The shared rule, fail closed: a caller that does not pass APP_SECRET gets "required".
  assertRefused(gate.dbSettingsProblems({ passwordSet: true }), /^APP_SECRET: required/);
  assert.deepEqual(gate.dbSettingsProblems({ passwordSet: true, appSecret: APP_SECRET_OK }), []);
});

test('DENIAL H250 retired inputs: PG_DATABASE_APP_PASSWORD, PG_ADMIN_URL, PG_ADMIN_DIRECT_URL, PG_DATABASE_HOST / PORT / NAME, CREWFLOW_ROTATE_APP_PASSWORD, CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS, CREWFLOW_BUNDLED_DB_ADMIN_URL refused in every env file', () => {
  const retired = {
    PG_DATABASE_APP_PASSWORD: APP_PW, PG_ADMIN_URL: ADMIN_OK, PG_ADMIN_DIRECT_URL: ADMIN_OK, PG_DATABASE_HOST: 'db.internal.example',
    PG_DATABASE_PORT: '5432', PG_DATABASE_NAME: 'crewflow', CREWFLOW_ROTATE_APP_PASSWORD: '1', CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: '1200',
    CREWFLOW_BUNDLED_DB_ADMIN_URL: ADMIN_OK,
  };
  assert.deepEqual(Object.keys(gate.RETIRED_DB_KEYS).sort(), Object.keys(retired).sort());
  for (const [key, value] of Object.entries(retired)) {
    assert.match(forbiddenReason(key), RETIRED_MSG, key);
    for (const kind of ['compose', 'database', 'runtime']) {
      const base = kind === 'compose' ? COMPOSE_OK : kind === 'database' ? DATABASE_OK : 'CREWFLOW_AUDIT_SINK=stdout';
      assertRefused(lintEnvText(kind, `${base}\n${key}=${value}`), new RegExp(`^${key}: retired \\(H250`));
    }
  }
  // Even empty (a retired key left behind is removed, never tolerated).
  assertRefused(lintEnvText('compose', `${COMPOSE_OK}\nPG_DATABASE_APP_PASSWORD=`), /^PG_DATABASE_APP_PASSWORD: retired \(H250/);
  // The shared rule refuses each retired input too (the --environment preflight passes them from the deployed model).
  for (const [arg, key] of [['adminUrl', 'PG_ADMIN_URL'], ['adminDirectUrl', 'PG_ADMIN_DIRECT_URL'], ['dbHost', 'PG_DATABASE_HOST'], ['dbPort', 'PG_DATABASE_PORT'], ['dbName', 'PG_DATABASE_NAME']]) {
    assertRefused(gate.dbSettingsProblems({ passwordSet: true, appSecret: APP_SECRET_OK, [arg]: 'x' }), new RegExp(`^${key}: retired \\(H250`));
  }
  assertRefused(gate.dbSettingsProblems({ passwordSet: true, appSecret: APP_SECRET_OK, appPasswordSet: true }), /^PG_DATABASE_APP_PASSWORD: retired \(H250/);
});

test('DENIAL bundled db switch: any value but 0 or 1', () => {
  for (const v of ['2', '', 'false', 'no', '00', '-1', 'true', '"0"x']) {
    assertRefused(lintEnvText('compose', `${COMPOSE_OK}\nCREWFLOW_BUNDLED_DB=${v}`), /^CREWFLOW_BUNDLED_DB: must be exactly 0 or 1/);
  }
});

// Security review L1: the committed default wait ends inside OpenShip's 180 s window for rab-api -> db-setup
// (service_completed_successfully on a service without a health check), so db-setup exits 70 with its own line first.
// H250: db-setup.sh's own block is the wait (no compose wrapper); the compose files commit the same default.
test('db-setup wait: the default bound is below 180 s and the same in db-setup.sh, the deploy files and both environments', () => {
  const wait = require('./db-setup-wait.cjs');
  assert.ok(Number(wait.WAIT_SECONDS_DEFAULT) < wait.OPENSHIP_DEPENDENCY_WINDOW_SECONDS && wait.OPENSHIP_DEPENDENCY_WINDOW_SECONDS === 180, wait.WAIT_SECONDS_DEFAULT);
  assert.equal(wait.WAIT_SECONDS_EXPR, `\${CREWFLOW_DB_WAIT_SECONDS:-${wait.WAIT_SECONDS_DEFAULT}}`);
  for (const rel of ['rab/db-setup.sh', 'docker-compose.production.yml', 'docker-compose.image.yml', 'docker-compose.external-db.yml']) {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const defaults = [...text.matchAll(/CREWFLOW_DB_WAIT_SECONDS:-(\d+)\}/g)].map((m) => m[1]);
    assert.ok(defaults.length >= 1, `${rel}: ${defaults.length} defaults`);
    assert.deepEqual([...new Set(defaults)], [wait.WAIT_SECONDS_DEFAULT], rel);
  }
  assert.ok(wait.committedWaitBlock().length > 0);
});

// Owner instruction 2026-11-18 (Twenty's Helm wait-for-db): db-setup's wait bound, a compose.env value only, 0-900 seconds.
test('DENIAL db-setup wait: CREWFLOW_DB_WAIT_SECONDS is 0-900 whole seconds in compose.env, never in database.env / runtime.env', () => {
  for (const v of ['0', '10', '170', '900', '']) assert.deepEqual(lintEnvText('compose', `${COMPOSE_OK}\nCREWFLOW_DB_WAIT_SECONDS=${v}`), [], v);
  for (const v of ['901', '1000', '-1', '30s', '1e3', '0300', 'x']) {
    assertRefused(lintEnvText('compose', `${COMPOSE_OK}\nCREWFLOW_DB_WAIT_SECONDS=${v}`), /^CREWFLOW_DB_WAIT_SECONDS: must be a whole number of seconds from 0 to 900/);
  }
  for (const kind of ['database', 'runtime']) {
    assertRefused(lintEnvText(kind, 'CREWFLOW_DB_WAIT_SECONDS=170'), /^CREWFLOW_DB_WAIT_SECONDS: set it in compose\.env/);
  }
});

test('DENIAL L1: a CREWFLOW_TEST_* seam is refused in every env file and as a container variable', () => {
  for (const name of ['CREWFLOW_TEST_DB_SETUP_WAIT_SECONDS', 'CREWFLOW_TEST_OWNER_SETUP_ABORT', 'CREWFLOW_TEST_ANYTHING']) {
    assert.match(forbiddenReason(name), /a test seam/);
    assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${name}=1`), new RegExp(`${name}: a test seam`));
    assertRefused(lintEnvText('database', `${DATABASE_OK}\n${name}=1`), new RegExp(`${name}: a test seam`));
    assertRefused(lintEnvText('compose', `${COMPOSE_OK}\n${name}=1`), new RegExp(`${name}: a test seam`));
  }
});

test('DENIAL Twenty Helm model: a variable carrying the crewflow_owner password is refused in every env file', () => {
  for (const name of ['CREWFLOW_OWNER_PASSWORD', 'CREWFLOW_DB_OWNER_PASSWORD', 'CREWFLOW_DB_PASSWORD_FILE', 'PG_OWNER_PW']) {
    assert.match(forbiddenReason(name), /crewflow_owner password/);
    assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${name}=1`), new RegExp(`${name}: `));
    assertRefused(lintEnvText('database', `${DATABASE_OK}\n${name}=1`), new RegExp(`${name}: `));
    assertRefused(lintEnvText('compose', `${COMPOSE_OK}\n${name}=1`), new RegExp(`${name}: `));
  }
});

test('DENIAL N4: a CREWFLOW_MIGRATION_TEST_* seam is refused in every env file and as a container variable', () => {
  for (const name of ['CREWFLOW_MIGRATION_TEST_FAIL_AT', 'CREWFLOW_MIGRATION_TEST_ANYTHING']) {
    assert.match(forbiddenReason(name), /a migration test seam/);
    assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${name}=1`), new RegExp(`${name}: a migration test seam`));
    assertRefused(lintEnvText('database', `${DATABASE_OK}\n${name}=1`), new RegExp(`${name}: a migration test seam`));
    assertRefused(lintEnvText('compose', `${COMPOSE_OK}\n${name}=1`), new RegExp(`${name}: a migration test seam`));
  }
});

test('DENIAL admin URL names: PG_DATABASE_ADMIN_URL and PG_ADMIN_URL are refused everywhere; PG_DATABASE_URL never in database.env / runtime.env', () => {
  assert.match(forbiddenReason('PG_DATABASE_ADMIN_URL'), /^renamed, then retired by H250/);
  for (const kind of ['compose', 'database', 'runtime']) {
    const base = kind === 'compose' ? COMPOSE_OK : kind === 'database' ? DATABASE_OK : 'CREWFLOW_AUDIT_SINK=stdout';
    assertRefused(lintEnvText(kind, `${base}\nPG_DATABASE_ADMIN_URL=${ADMIN_OK}`), /^PG_DATABASE_ADMIN_URL: renamed, then retired by H250/);
    assertRefused(lintEnvText(kind, `${base}\nPG_DATABASE_ADMIN_URL=${ADMIN_OK}`), /PG_DATABASE_ADMIN_URL: holds a PostgreSQL URL/);
    assertRefused(lintEnvText(kind, `${base}\nPG_ADMIN_URL=${ADMIN_OK}`), /^PG_ADMIN_URL: retired \(H250.*put the admin URL in PG_DATABASE_URL/);
  }
  // PG_DATABASE_URL in an app env file: refused (db-setup's committed line and the "" pins override it).
  for (const kind of ['database', 'runtime']) {
    assertRefused(lintEnvText(kind, `${kind === 'database' ? `${DATABASE_OK}\n` : 'CREWFLOW_AUDIT_SINK=stdout\n'}PG_DATABASE_URL=${ADMIN_OK}`), /PG_DATABASE_URL: set it in compose\.env \(the interpolation file; H250/);
  }
});

test('DENIAL DB-SETUP compose env: the admin URL needs require / verify-ca / verify-full, a password, a postgres:// URL, no login query parameter', () => {
  const withUrl = (url) => `${OWN}\nPG_DATABASE_URL=${url}`;
  // Owner rule 2026-11-19: require / verify-ca / verify-full (all mean full verification), with or without
  // channel_binding=require; disable / allow / prefer / no-verify / none refused.
  for (const mode of ['require', 'verify-ca', 'verify-full', 'require&channel_binding=require', 'verify-full&channel_binding=require']) {
    assert.deepEqual(lintEnvText('compose', withUrl(ADMIN_OK.replace('verify-full', mode))), [], mode);
  }
  for (const mode of ['disable', 'allow', 'prefer', 'no-verify']) {
    assertRefused(lintEnvText('compose', withUrl(ADMIN_OK.replace('verify-full', mode))), /sslmode must be require, verify-ca or verify-full/);
  }
  assertRefused(lintEnvText('compose', withUrl(ADMIN_OK.replace('verify-full', 'verify-full&channel_binding=maybe'))), /channel_binding must be require, prefer or disable/);
  assertRefused(lintEnvText('compose', withUrl(ADMIN_OK.replace('?sslmode=verify-full', ''))), /sslmode must be require, verify-ca or verify-full/);
  // No host-name or port rule for a pooler (provider-neutral; db-setup decides by capability).
  for (const address of ['pool-a.internal.example:6432', 'db.internal.example:6543']) {
    assert.deepEqual(lintEnvText('compose', withUrl(ADMIN_OK.replace('db.internal.example:5432', address))), [], address);
  }
  assertRefused(lintEnvText('compose', withUrl('postgresql://doadmin@db.internal.example:5432/crewflow?sslmode=verify-full')), /no password/);
  assertRefused(lintEnvText('compose', withUrl('postgresql://:x@db.internal.example:5432/crewflow?sslmode=verify-full')), /has no login/);
  assertRefused(lintEnvText('compose', withUrl('mysql://root:x@db.internal.example:3306/crewflow?sslmode=verify-full')), /not a postgres:\/\/ URL/);
  assertRefused(lintEnvText('compose', withUrl('not a url')), /not a parseable URL/);
  for (const param of ['user', 'password', 'host', 'hostaddr', 'dbname']) {
    assertRefused(lintEnvText('compose', withUrl(`${ADMIN_OK}&${param}=crewflow_owner`)), new RegExp(`has a \\?${param}= query parameter`));
  }
});

test('DENIAL DB-SETUP: PG_DATABASE_PASSWORD is a compose.env value only, URL-safe and long; never an env file or container variable', () => {
  assert.match(forbiddenReason('PG_DATABASE_PASSWORD'), /compose\.env only/);
  for (const kind of ['database', 'runtime']) {
    assertRefused(lintEnvText(kind, `${kind === 'database' ? `${DATABASE_OK}\n` : 'CREWFLOW_AUDIT_SINK=stdout\n'}PG_DATABASE_PASSWORD=${'c'.repeat(64)}`), /PG_DATABASE_PASSWORD: an interpolation value of compose\.env only/);
  }
  for (const bad of ['short', `${'c'.repeat(40)}@x`, `${'c'.repeat(40)}/x`, `${'c'.repeat(40)}%41`, '']) {
    assertRefused(lintEnvText('compose', COMPOSE_OK.replace(`PG_DATABASE_PASSWORD=${'c'.repeat(64)}`, `PG_DATABASE_PASSWORD=${bad}`)), /PG_DATABASE_PASSWORD: must be at least 32 URL-safe characters/);
  }
  // Every other secret-like or non-CREWFLOW_ name stays refused in compose.env.
  assertRefused(lintEnvText('compose', 'PG_DATABASE_REPLICA_URL=postgresql://a:b@h:5432/d?sslmode=verify-full'), /replica/);
  assertRefused(lintEnvText('compose', 'CREWFLOW_DB_URL=postgresql://a:b@h:5432/d?sslmode=verify-full'), /secret-like name|URL with credentials/);
  assertRefused(lintEnvText('compose', 'PGPASSWORD=x'), /libpq/);
});

test('DENIAL DB-SETUP: PG_DATABASE_URL in database.env or runtime.env is refused (the committed default would silently override it)', () => {
  for (const kind of ['database', 'runtime']) {
    assertRefused(lintEnvText(kind, `${kind === 'database' ? `${DATABASE_OK}\n` : 'CREWFLOW_AUDIT_SINK=stdout\n'}PG_DATABASE_URL=${URL_OK}`), /PG_DATABASE_URL: set it in compose\.env/);
  }
});

test('runtime env: PG_DATABASE_URL is refused there (compose.env only)', () => {
  assertRefused(lintEnvText('runtime', `PG_DATABASE_URL=${URL_OK}`), /set it in compose\.env/);
  assertRefused(lintEnvText('runtime', 'NODE_OPTIONS=--require /tmp/x.js'), /NODE_OPTIONS/);
  assertRefused(lintEnvText('runtime', 'WORKER_INVITE_AUTO_DELETE_ENABLED=true'), /WORKER_INVITE_AUTO_DELETE_ENABLED/);
});

test('BC-11 opt-in: the deployment identity lives in database.env only; O3: the approval mode is committed, never an env file value', () => {
  const noIdentity = DATABASE_OK.split('\n').filter((l) => !l.startsWith('CREWFLOW_DEPLOYMENT_')).join('\n');
  assert.deepEqual(lintEnvText('database', noIdentity), [], 'the deployment identity is optional');
  for (const key of ['CREWFLOW_DEPLOYMENT_ID', 'CREWFLOW_DEPLOYMENT_ENVIRONMENT']) {
    assertRefused(lintEnvText('runtime', `${key}=x`), new RegExp(`${key}: belongs in database.env only`));
    assertRefused(lintComposeText('x.yml', `services:\n  a:\n    environment:\n      ${key}: x\n`), /commits a BC-11 opt-in/);
  }
  // O3 + BC-11/C4: the approval mode is a compose.env interpolation value (none by default, token an opt-in). In
  // database.env / runtime.env rab-api's committed expression would silently override it, so it is refused there and the
  // refusal names compose.env.
  for (const kind of ['database', 'runtime']) {
    for (const mode of ['none', 'token']) assertRefused(lintEnvText(kind, `${kind === 'database' ? `${DATABASE_OK}\n` : ''}CREWFLOW_MIGRATION_APPROVAL_MODE=${mode}`), /CREWFLOW_MIGRATION_APPROVAL_MODE: set it in compose\.env/);
  }
  for (const mode of ['none', 'token']) assert.deepEqual(lintEnvText('compose', `${COMPOSE_OK}\nCREWFLOW_MIGRATION_APPROVAL_MODE=${mode}`), [], mode);
  assertRefused(lintEnvText('compose', 'CREWFLOW_MIGRATION_APPROVAL_MODE=off'), /must be exactly none or token/);
  // The compose files may carry only the interpolation, never a literal that pins the mode.
  assert.deepEqual(lintComposeText('x.yml', 'services:\n  a:\n    environment:\n      CREWFLOW_MIGRATION_APPROVAL_MODE: ${CREWFLOW_MIGRATION_APPROVAL_MODE:-none}\n'), []);
  for (const literal of ['none', 'token', '${CREWFLOW_MIGRATION_APPROVAL_MODE:-token}']) {
    assertRefused(lintComposeText('x.yml', `services:\n  a:\n    environment:\n      CREWFLOW_MIGRATION_APPROVAL_MODE: ${literal}\n`), /must be exactly \$\{CREWFLOW_MIGRATION_APPROVAL_MODE:-none\}/);
  }
});

// Owner decision 2026-11-20 (AI wanted in production, Anthropic only): AI_ENABLED is operator-set, default OFF. The compose
// files commit exactly ${AI_ENABLED:-false}; compose.env alone may set it (exactly true or false); a committed literal, true
// as much as the former 'false' pin, another default, `:?` or no default is refused.
test('DENIAL AI switch: committed only as exactly ${AI_ENABLED:-false}; operator-set in compose.env, never database.env / runtime.env', () => {
  const { AI_ENABLED_EXPR, aiEnabledExpressionProblems } = gate;
  assert.equal(AI_ENABLED_EXPR, '${AI_ENABLED:-false}');
  const svc = (line) => `services:\n  rab-api:\n    environment:\n      ${line}\n`;
  assert.deepEqual(lintComposeText('x.yml', svc('AI_ENABLED: ${AI_ENABLED:-false}')), []);
  for (const line of [
    "AI_ENABLED: 'true'", 'AI_ENABLED: "true"', 'AI_ENABLED: true', "AI_ENABLED: 'false'", 'AI_ENABLED: "false"', 'AI_ENABLED: false',
    'AI_ENABLED: ${AI_ENABLED:-true}', 'AI_ENABLED: ${AI_ENABLED-false}', 'AI_ENABLED: ${AI_ENABLED}', 'AI_ENABLED: ${AI_ENABLED:?set it}',
    'AI_ENABLED: "${AI_ENABLED:-false}"', 'AI_ENABLED: ${AI_ENABLED:-false} # on', 'AI_ENABLED:', '- AI_ENABLED=${AI_ENABLED:-false}', '- AI_ENABLED=true',
  ]) assertRefused(lintComposeText('x.yml', svc(line)), /AI_ENABLED must be committed as exactly AI_ENABLED: \$\{AI_ENABLED:-false\}/);
  // A comment naming it is not a commitment.
  assert.deepEqual(lintComposeText('x.yml', svc("# AI_ENABLED: 'true' was the old idea")), []);
  // docker-compose.production.yml must carry it (the shared optional list both services merge).
  assertRefused(aiEnabledExpressionProblems('docker-compose.production.yml', 'services: {}\n', { required: true }), /AI_ENABLED is missing/);
  // The committed files: production carries it exactly once (shared by rab-api and rab-worker), image.yml on each service.
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const count = (f) => (read(f).match(/^\s*AI_ENABLED: \$\{AI_ENABLED:-false\}$/gm) ?? []).length;
  assert.deepEqual(aiEnabledExpressionProblems('docker-compose.production.yml', read('docker-compose.production.yml'), { required: true }), []);
  assert.equal(count('docker-compose.production.yml'), 1);
  assert.deepEqual(aiEnabledExpressionProblems('docker-compose.image.yml', read('docker-compose.image.yml'), { required: true }), []);
  assert.equal(count('docker-compose.image.yml'), 2);
  // compose.env: exactly true or false (empty = the default, false); anything else is refused (X3.1 strict switch).
  assert.ok(gate.STRICT_SWITCHES.includes('AI_ENABLED'));
  for (const v of ['true', 'false', '']) assert.deepEqual(lintEnvText('compose', `${COMPOSE_OK}\nAI_ENABLED=${v}`), [], v);
  for (const v of ['True', 'yes', '1', 'on']) assertRefused(lintEnvText('compose', `${COMPOSE_OK}\nAI_ENABLED=${v}`), /AI_ENABLED: must be exactly true or false/);
  // database.env / runtime.env: the committed expression would silently override it, so refused, naming compose.env.
  for (const kind of ['database', 'runtime']) {
    for (const v of ['true', 'false']) assertRefused(lintEnvText(kind, `${kind === 'database' ? `${DATABASE_OK}\n` : ''}AI_ENABLED=${v}`), /AI_ENABLED: set it in compose\.env/);
  }
  // The development-only real-provider switch is never an operator value in production.
  assertRefused(lintEnvText('compose', `${COMPOSE_OK}\nAI_DEV_ALLOW_REAL_PROVIDERS=true`), /AI_DEV_ALLOW_REAL_PROVIDERS: compose\.env holds only/);
});

test('BC-07: CREWFLOW_AUDIT_SINK is required in runtime.env, with a production-accepted value only', () => {
  const ok = 'CREWFLOW_AUDIT_SINK=stdout';
  assert.deepEqual(lintEnvText('runtime', ok), []);
  // missing
  assertRefused(lintEnvText('runtime', 'APP_URL=https://crewflow.example'), /CREWFLOW_AUDIT_SINK: missing \(BC-07/);
  // invalid value, and values the code accepts but production refuses
  assertRefused(lintEnvText('runtime', 'CREWFLOW_AUDIT_SINK=syslog'), /must be exactly none, stdout or file/);
  assertRefused(lintEnvText('runtime', 'CREWFLOW_AUDIT_SINK=STDOUT'), /must be exactly none, stdout or file/);
  for (const v of ['none', 'file']) assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=${v}`), new RegExp(`production refuses ${v}`));
  assertRefused(lintEnvText('runtime', `${ok}\nCREWFLOW_AUDIT_SINK_FAILURE=log`), /production requires refuse/);
  assertRefused(lintEnvText('runtime', `${ok}\nCREWFLOW_AUDIT_SINK_FAILURE=maybe`), /must be exactly refuse or log/);
  assert.deepEqual(lintEnvText('runtime', `${ok}\nCREWFLOW_AUDIT_SINK_FAILURE=refuse`), []);
  assertRefused(lintEnvText('runtime', `${ok}\nCREWFLOW_AUDIT_SINK_FILE=/var/log/audit.jsonl`), /development-only/);
  // only in runtime.env, never in another file and never committed in compose
  assertRefused(lintEnvText('database', `${DATABASE_OK}\n${ok}`), /belongs in runtime\.env/);
  assertRefused(lintEnvText('compose', ok), /belongs in runtime\.env/);
  assertRefused(lintComposeText('x.yml', 'services:\n  a:\n    environment:\n      CREWFLOW_AUDIT_SINK: stdout\n'), /commits the audit sink/);
});

test('BC-07: the gate\'s audit-sink values are exactly the code\'s (security-audit-sink.ts), never invented', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../rab-server/src/engine/core-modules/audit-sink/security-audit-sink.ts'), 'utf8');
  const modes = /if \(mode !== '(\w+)' && mode !== '(\w+)' && mode !== '(\w+)'\)/.exec(src);
  assert.ok(modes, 'the mode check moved: update the gate and this test together');
  assert.deepEqual([...modes.slice(1)].sort(), [...gate.AUDIT_SINK_MODES].sort());
  const failures = /if \(failure !== '(\w+)' && failure !== '(\w+)'\)/.exec(src);
  assert.ok(failures, 'the failure-policy check moved');
  assert.deepEqual([...failures.slice(1)].sort(), [...gate.AUDIT_SINK_FAILURES].sort());
  // Production refuses none and file, and log; it accepts stdout and refuse (the gate's production lists).
  assert.match(src, /if \(production && mode === 'none'\)/);
  assert.match(src, /if \(production && mode === 'file'\)/);
  assert.match(src, /if \(production && failure === 'log'\)/);
  assert.deepEqual([...gate.AUDIT_SINK_PRODUCTION_MODES], gate.AUDIT_SINK_MODES.filter((m) => m !== 'none' && m !== 'file'));
  assert.deepEqual([...gate.AUDIT_SINK_PRODUCTION_FAILURES], gate.AUDIT_SINK_FAILURES.filter((f) => f !== 'log'));
});

test('O3 / Part B3: the removed upgrade-failure choices, the scheduler keys and the start-up flag', () => {
  for (const v of ['continue', 'refuse']) {
    for (const kind of ['runtime', 'database']) assertRefused(lintEnvText(kind, `${kind === 'database' ? `${DATABASE_OK}\n` : ''}CREWFLOW_UPGRADE_FAILURE=${v}`), /removed \(OWNER-DB-ULTIMATE Part B3\)/);
  }
  assertRefused(lintEnvText('runtime', 'CREWFLOW_UPGRADE_FAILURE_POLICY=refuse'), /removed \(OWNER-DB-ULTIMATE Part B3\)/);
  assertRefused(lintEnvText('runtime', 'CREWFLOW_UPGRADE_INCOMPLETE=Beta1'), /retired with the C3 continue path/);
  for (const key of ['DISABLE_DB_MIGRATIONS', 'DISABLE_CRON_JOBS_REGISTRATION', 'CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS', 'WORKER_SCHEDULER']) {
    assertRefused(lintEnvText('runtime', `${key}=x`), new RegExp(`${key}: committed in the compose files`));
  }
});

test('notification delivery (owner decision 2026-11-06): committed in compose, never re-entered in an env file', () => {
  for (const key of ['WORKER_FAST_PUBLISH_NOTIFY', 'WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS']) {
    for (const value of ['true', 'false', '2', '30', '300']) {
      assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout
${key}=${value}`), new RegExp(`${key}: committed in the compose files`));
      assertRefused(lintEnvText('database', `${DATABASE_OK}
${key}=${value}`), new RegExp(`${key}: committed in the compose files`));
    }
  }
  assert.deepEqual({ ...gate.NOTIFICATION_DELIVERY }, { WORKER_FAST_PUBLISH_NOTIFY: 'true', WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: '300' });
});

test('notification delivery: the committed values are valid for the code (bounds and switch read from the TypeScript source)', () => {
  const intervals = fs.readFileSync(path.join(__dirname, '../../rab-server/src/engine/core-modules/environment/worker-scan-intervals.ts'), 'utf8');
  const m = /WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS:\s*s\('email-dispatch',\s*([\d_]+),\s*([\d_]+),\s*([\d_]+)\)/.exec(intervals);
  assert.ok(m, 'email-dispatch interval setting not found in worker-scan-intervals.ts');
  const [def, min, max] = m.slice(1).map((x) => Number(x.replace(/_/g, '')));
  const committed = Number(gate.NOTIFICATION_DELIVERY.WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS);
  assert.ok(committed >= min && committed <= max, `300 s must lie within the code bounds ${min}-${max}`);
  // Idle-quiet B1: the code default is the 300 s safety sweep too (interval mode, development and tests, keeps the old 2 s
  // poll: rab-worker scheduler-plan.ts); fast publish stays false by default.
  assert.equal(def, 300);
  const vars = fs.readFileSync(path.join(__dirname, '../../rab-server/src/engine/core-modules/environment/environment-variables.ts'), 'utf8');
  // X3.1: strict (exactly true / false; a typo refuses to boot), default still false.
  assert.match(vars, /@Transform\(\(\{ value \}\) => strictBoolean\(value\)\)\s*@IsBoolean\(\{ message: STRICT_BOOLEAN_MESSAGE \}\)\s*WORKER_FAST_PUBLISH_NOTIFY: boolean = false;/);
});

const PHASE_D_KEYS = ['WORKER_TIMER_TRIGGERS', 'WORKER_TIMER_TRIGGER_KINDS', 'WORKER_OFFER_EXPIRY_INTERVAL_SECONDS', 'WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS', 'WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS'];

test('Phase D switches (owner decision 2026-11-06): committed in compose, never re-entered in an env file', () => {
  assert.deepEqual({ ...gate.PHASE_D_SWITCHES }, {
    WORKER_TIMER_TRIGGERS: 'on',
    WORKER_TIMER_TRIGGER_KINDS: 'offer-expiry,manager-confirmation,no-show,late-clock-in',
    WORKER_OFFER_EXPIRY_INTERVAL_SECONDS: '300',
    WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS: '120',
    WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS: '300',
  });
  for (const key of PHASE_D_KEYS) {
    // Every value, including the committed one and "off": an env-file copy would either duplicate or silently undo it.
    for (const value of ['on', 'off', 'shadow', 'offer-expiry', '60', '120', '300']) {
      assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout
${key}=${value}`), new RegExp(`${key}: committed in the compose files`));
      assertRefused(lintEnvText('database', `${DATABASE_OK}
${key}=${value}`), new RegExp(`${key}: committed in the compose files`));
    }
  }
});

test('Phase D (owner decision 2026-11-06): the shift monitor keeps 300 s and the combined shift scan stays off', () => {
  assert.deepEqual({ ...gate.PHASE_D_UNCHANGED }, { WORKER_SHIFT_MONITOR_INTERVAL_SECONDS: '300', WORKER_SHIFT_SCAN_MODE: 'separate' });
  for (const value of ['combined', 'Combined', 'COMBINED']) {
    assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout
WORKER_SHIFT_SCAN_MODE=${value}`), /WORKER_SHIFT_SCAN_MODE: the owner decision 2026-11-06 keeps it at separate/);
  }
  for (const value of ['30', '120', '299', '600']) {
    assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout
WORKER_SHIFT_MONITOR_INTERVAL_SECONDS=${value}`), /WORKER_SHIFT_MONITOR_INTERVAL_SECONDS: the owner decision 2026-11-06 keeps it at 300/);
  }
  // The code defaults themselves are accepted (they change nothing).
  assert.deepEqual(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout
WORKER_SHIFT_SCAN_MODE=separate
WORKER_SHIFT_MONITOR_INTERVAL_SECONDS=300`), []);
});

test('Phase D switches: the committed values are valid for the code (bounds, modes and kinds read from the TypeScript source)', () => {
  const src = (rel) => fs.readFileSync(path.join(__dirname, '../../rab-server/src/engine', rel), 'utf8');
  const intervals = src('core-modules/environment/worker-scan-intervals.ts');
  const setting = (key, job) => {
    const m = new RegExp(`${key}:\\s*s\\('${job}',\\s*([\\d_]+),\\s*([\\d_]+),\\s*([\\d_]+)\\)`).exec(intervals);
    assert.ok(m, `${key} not found in worker-scan-intervals.ts`);
    return m.slice(1).map((x) => Number(x.replace(/_/g, '')));
  };
  // [key, BullMQ job name, code default that stays unchanged for development and tests]
  for (const [key, job, codeDefault] of [
    ['WORKER_OFFER_EXPIRY_INTERVAL_SECONDS', 'offer-expiry', 60],
    ['WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS', 'manager-confirmation-timeout', 60],
    ['WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS', 'late-clock-in', 120],
  ]) {
    const [def, min, max] = setting(key, job);
    const committed = Number(gate.PHASE_D_SWITCHES[key]);
    assert.ok(Number.isInteger(committed) && committed >= min && committed <= max, `${key}=${committed} must lie within the code bounds ${min}-${max}`);
    assert.equal(def, codeDefault, `${key}: the code default stays ${codeDefault}`);
  }
  // The shift monitor is NOT changed: the kept value is the code default.
  assert.equal(setting('WORKER_SHIFT_MONITOR_INTERVAL_SECONDS', 'shift-monitor')[0], Number(gate.PHASE_D_UNCHANGED.WORKER_SHIFT_MONITOR_INTERVAL_SECONDS));
  const vars = src('core-modules/environment/environment-variables.ts');
  assert.match(vars, /@IsIn\(\['off', 'shadow', 'on'\][^)]*\)\s*WORKER_TIMER_TRIGGERS: 'off' \| 'shadow' \| 'on' = 'off';/);
  assert.match(vars, /WORKER_SHIFT_SCAN_MODE: 'separate' \| 'combined' = 'separate';/);
  // The committed kinds are EXACTLY the code's kinds: a kind added later fails here, so switching it on is a new decision.
  const contract = src('worker-shared/timer-trigger.contract.ts');
  const kinds = /export const TIMER_TRIGGER_KINDS = \[([^\]]*)\] as const;/.exec(contract);
  assert.ok(kinds, 'TIMER_TRIGGER_KINDS not found in timer-trigger.contract.ts');
  const codeKinds = kinds[1].split(',').map((k) => k.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.deepEqual(gate.PHASE_D_SWITCHES.WORKER_TIMER_TRIGGER_KINDS.split(','), codeKinds);
});

test('pay-statement sweep (owner decision 2026-11-11, J1a): committed in compose, never re-entered in an env file', () => {
  assert.deepEqual({ ...gate.STATEMENT_DISPATCH }, { WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS: '300' });
  // Every value, the committed one and the 5 s code default included: an env-file copy would duplicate or silently undo it.
  for (const value of ['1', '5', '30', '300']) {
    assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout
WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS=${value}`), /WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS: committed in the compose files/);
    assertRefused(lintEnvText('database', `${DATABASE_OK}
WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS=${value}`), /WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS: committed in the compose files/);
  }
});

test('pay-statement sweep: 300 s is valid for the code (bounds read from the TypeScript source; idle-quiet B1 default 300 s)', () => {
  const intervals = fs.readFileSync(path.join(__dirname, '../../rab-server/src/engine/core-modules/environment/worker-scan-intervals.ts'), 'utf8');
  const m = /WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS:\s*s\('shift-statement-dispatch',\s*([\d_]+),\s*([\d_]+),\s*([\d_]+)\)/.exec(intervals);
  assert.ok(m, 'shift-statement-dispatch interval setting not found in worker-scan-intervals.ts');
  const [def, min, max] = m.slice(1).map((x) => Number(x.replace(/_/g, '')));
  const committed = Number(gate.STATEMENT_DISPATCH.WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS);
  assert.ok(Number.isInteger(committed) && committed >= min && committed <= max, `300 s must lie within the code bounds ${min}-${max}`);
  assert.equal(def, 300, 'idle-quiet B1: the code default is the safety sweep (interval mode keeps the old 5 s poll)');
});

test('Phase D switches: the gate and the image-compose verifier enforce the same values', () => {
  const verifier = require('../staging/verify-image-compose.cjs');
  assert.deepEqual({ ...verifier.STATEMENT_DISPATCH }, { ...gate.STATEMENT_DISPATCH });
  assert.deepEqual({ ...verifier.PHASE_D_SWITCHES }, { ...gate.PHASE_D_SWITCHES });
  assert.deepEqual({ ...verifier.PHASE_D_UNCHANGED }, { ...gate.PHASE_D_UNCHANGED });
  assert.deepEqual({ ...verifier.NOTIFICATION_DELIVERY }, { ...gate.NOTIFICATION_DELIVERY });
});

test('command authority and a bootstrap password are refused in every env file and on every service', () => {
  for (const kind of ['database', 'runtime', 'compose']) {
    for (const name of ['DB_TARGET', 'ALLOW_PRODUCTION_DB_COMMANDS', 'BOOTSTRAP_ADMIN_PASSWORD', 'BOOTSTRAP_ADMIN_ROLE']) {
      assertRefused(lintEnvText(kind, `${name}=x`), new RegExp(`${name}: `));
    }
  }
  assert.match(forbiddenReason('BOOTSTRAP_ADMIN_PASSWORD'), /a bootstrap password/);
  assert.match(forbiddenReason('BOOTSTRAP_ADMIN_ROLE'), /unknown bootstrap-admin input/);
  for (const service of ['rab-api', 'rab-worker']) {
    for (const name of ['DB_TARGET', 'ALLOW_PRODUCTION_DB_COMMANDS', 'BOOTSTRAP_ADMIN_PASSWORD']) assert.ok(forbiddenReason(name), `${name} on ${service}`);
  }
});

test('first platform admin (owner H66/H90 (a)): the five former BOOTSTRAP_ADMIN_* inputs are retired: tolerated with one warning in an env file (H43), refused on any compose service', () => {
  assert.deepEqual([...gate.RETIRED_BOOTSTRAP_ADMIN_KEYS], [
    'BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_FIRST_NAME', 'BOOTSTRAP_ADMIN_LAST_NAME', 'BOOTSTRAP_ADMIN_ORG_SLUG', 'BOOTSTRAP_ADMIN_ORG_NAME',
  ]);
  for (const name of gate.RETIRED_BOOTSTRAP_ADMIN_KEYS) {
    assert.equal(forbiddenReason(name), null, name);
    // On every compose service, rab-api included: refused (nothing reads it; the first admin is the first sign-up).
    for (const service of ['rab-api', 'rab-worker', 'db-setup', 'db-harden', 'rab-redis']) {
      assert.match(gate.bootstrapAdminPlacementProblem(name, { service }), /retired: nothing reads it; the first platform admin is the first sign-up/, `${name} on ${service}`);
    }
    // In any operator env file: accepted (owner H43, a retired key warns and never refuses), with ONE warning naming it.
    assert.deepEqual(lintEnvText('compose', `${COMPOSE_OK}
${name}=admin@example.test`), []);
    for (const kind of ['database', 'runtime']) {
      assert.deepEqual(lintEnvText(kind, `${name}=x`).filter((msg) => msg.includes(name)), [], `${name} in ${kind}.env`);
    }
    assert.match(gate.retiredBootstrapAdminWarning(`${name}=admin@example.test`), new RegExp(`^${name}: retired: nothing reads it`));
    assert.doesNotMatch(gate.retiredBootstrapAdminWarning(`${name}=admin@example.test`), /admin@example\.test/); // names only
  }
  assert.equal(gate.retiredBootstrapAdminWarning('APP_SECRET=x'), null);
  assert.equal(
    gate.retiredBootstrapAdminWarning('BOOTSTRAP_ADMIN_ORG_SLUG=a\nBOOTSTRAP_ADMIN_EMAIL=b'),
    `BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_ORG_SLUG: ${gate.RETIRED_BOOTSTRAP_ADMIN_REASON}. Remove when convenient (value not shown).`,
  );
  // BOOTSTRAP_ADMIN_PASSWORD (and any other BOOTSTRAP_ADMIN_* name) is still refused in every env file.
  for (const kind of ['database', 'runtime', 'compose']) {
    assertRefused(lintEnvText(kind, 'BOOTSTRAP_ADMIN_PASSWORD=x'), /BOOTSTRAP_ADMIN_PASSWORD: a bootstrap password/);
  }
  // Not one of the five: never placement-checked (forbiddenReason decides).
  assert.equal(gate.bootstrapAdminPlacementProblem('APP_SECRET', { service: 'rab-worker' }), null);
});

test('compose env: interpolation values only, digests, never a secret, never every interface', () => {
  const ok = COMPOSE_OK;
  assert.deepEqual(lintEnvText('compose', ok), []);
  assertRefused(lintEnvText('compose', 'CREWFLOW_REDIS_IMAGE=redis:7-alpine'), /not pinned by digest/);
  assertRefused(lintEnvText('compose', 'CREWFLOW_IMAGE_TAG=latest'), /not a sha256/);
  assertRefused(lintEnvText('compose', 'CREWFLOW_IMAGE_TAG=0e0a6edd4'), /a plain tag is refused/);
  assertRefused(lintEnvText('compose', `CREWFLOW_IMAGE_DIGEST=sha256:${'a'.repeat(64)}`), /renamed \(2026-11-11\); set CREWFLOW_IMAGE_TAG/);
  assertRefused(lintEnvText('compose', `CREWFLOW_API_IMAGE_TAG=sha256:${'a'.repeat(64)}`), /retired \(O2: one image\); set CREWFLOW_IMAGE_TAG/);
  assertRefused(lintEnvText('compose', `CREWFLOW_WORKER_IMAGE_TAG=sha256:${'a'.repeat(64)}`), /retired/);
  // O2: the retired per-role image variables are refused with the replacement named.
  assertRefused(lintEnvText('compose', `CREWFLOW_API_IMAGE_DIGEST=sha256:${'a'.repeat(64)}`), /retired \(O2: one image\); set CREWFLOW_IMAGE_TAG/);
  assertRefused(lintEnvText('compose', `CREWFLOW_WORKER_IMAGE_DIGEST=sha256:${'a'.repeat(64)}`), /retired/);
  assertRefused(lintEnvText('compose', 'CREWFLOW_WORKER_IMAGE_REPOSITORY=example/repo'), /set CREWFLOW_IMAGE_REPOSITORY/);
  assertRefused(lintEnvText('compose', 'CREWFLOW_OWNER_PASSWORD=x'), /secret-like name/);
  assertRefused(lintEnvText('compose', 'CREWFLOW_PG_CA_FILE=postgresql://a:b@h/d'), /URL with credentials/);
  assertRefused(lintEnvText('compose', `${COMPOSE_DB_PW}\nAPP_SECRET=x`), /^APP_SECRET: must be at least 32 characters/);
  assertRefused(lintEnvText('compose', `SESSION_SECRET=${APP_SECRET_OK}`), /only CREWFLOW_\* interpolation values/);
  assertRefused(lintEnvText('compose', 'CREWFLOW_API_BIND=0.0.0.0'), /binds every interface/);
});

test('lint messages never contain a value', () => {
  const secret = 'Kq7-unique-marker-value-91'; // gitleaks:allow (synthetic)
  const text = `PG_DATABASE_URL=postgresql://neondb_owner:${secret}@ep-x-pooler.neon.tech:5432/db?sslmode=require\nPGPASSWORD=${secret}\nCREWFLOW_MIGRATION_APPROVED=${secret}\nAPP_SECRET=${secret}`;
  for (const kind of ['database', 'runtime', 'compose']) {
    for (const msg of lintEnvText(kind, text)) assert.ok(!msg.includes(secret), `${kind}: message leaks a value: ${msg}`);
  }
});

test('raw compose text: build, a committed token, the mode switch and privileged are refused', () => {
  assertRefused(lintComposeText('x.yml', 'services:\n  a:\n    build:\n      context: .\n'), /build/);
  assertRefused(lintComposeText('x.yml', 'services:\n  a:\n    environment:\n      CREWFLOW_MIGRATION_APPROVED: pending-1\n'), /CREWFLOW_MIGRATION_APPROVED/);
  assertRefused(lintComposeText('x.yml', 'services:\n  a:\n    environment:\n      CREWFLOW_DB_MODE: twenty\n'), /no mode switch/);
  assertRefused(lintComposeText('x.yml', 'services:\n  a:\n    privileged: true\n'), /privileged/);
  assert.deepEqual(lintComposeText('x.yml', '# run -e CREWFLOW_MIGRATION_APPROVED=<token> rab-migrate\n'), []);
});

// H250: ${PG_DATABASE_URL...} is interpolated ONLY as db-setup's one committed admin-URL line; the retired inputs are never
// interpolated; APP_SECRET is ONE required interpolation per file; db-harden is gone; the hand-over volume is named only in
// its declaration and its mounts.
test('raw compose text (H250): PG_DATABASE_URL only as db-setup\'s committed admin-URL line; retired inputs, db-harden and a second APP_SECRET form refused', () => {
  const expr = gate.DB_SETUP_URL_EXPR;
  assert.equal(expr, '${PG_DATABASE_URL:-postgresql://postgres:${PG_DATABASE_PASSWORD:-}@db:5432/crewflow?sslmode=verify-full}');
  assert.equal(gate.dbSetupUrlExprFor('packages/rab-docker/docker-compose.external-db.yml'), gate.EXT_ADMIN_URL_VALUE);
  assert.match(gate.EXT_ADMIN_URL_VALUE, /^\$\{PG_DATABASE_URL:\?[^}]*\}$/);
  const setup = (line) => `services:\n  db-setup:\n    environment:\n      ${line}\n`;
  const api = (line) => `services:\n  rab-api:\n    environment:\n      ${line}\n`;
  assert.deepEqual(lintComposeText('x.yml', setup(`PG_DATABASE_URL: ${expr}`)), []);
  assert.deepEqual(lintComposeText('x.yml', `${setup(`PG_DATABASE_URL: ${expr}`)}  rab-api:\n    environment:\n      PG_DATABASE_URL: ""\n      PG_ADMIN_URL: ""\n`), []);
  for (const line of [
    'PG_DATABASE_URL: ${PG_DATABASE_URL:-}',
    'PG_DATABASE_URL: ${PG_DATABASE_URL}',
    gate.EXT_ADMIN_URL_VALUE.replace(/^/, 'PG_DATABASE_URL: '), // the external-db form, outside the external-db file
    `PG_DATABASE_URL: ${expr.replace('verify-full', 'require')}`,
    `PG_DATABASE_URL: ${expr.replace('@db:', '@db.evil.example:')}`,
    `OTHER_URL: ${expr}`,
    `- PG_DATABASE_URL=${expr}`,
    // Every Compose form stays refused (the name match is exact, not a prefix match).
    'X: ${PG_DATABASE_URL-x}', 'X: ${PG_DATABASE_URL:?x}', 'X: ${PG_DATABASE_URL?x}', 'X: ${PG_DATABASE_URL:+x}', 'X: ${PG_DATABASE_URL+x}',
  ]) {
    assertRefused(lintComposeText('x.yml', setup(line)), /interpolates \$\{PG_DATABASE_URL\.\.\.\} other than as db-setup's committed line/);
  }
  // On rab-api / rab-worker (or any other service) the admin URL is never interpolated, not even as the committed line.
  assertRefused(lintComposeText('x.yml', api(`PG_DATABASE_URL: ${expr}`)), /\$\{PG_DATABASE_URL\.\.\.\} interpolated in service rab-api \(H250/);
  assertRefused(lintComposeText('x.yml', `services:\n  db-setup:\n    environment:\n      PG_DATABASE_URL: ${expr}\n    labels:\n      PG_DATABASE_URL: ${expr}\n`), /interpolates \$\{PG_DATABASE_URL\.\.\.\} 2 times in db-setup|commits db-setup's PG_DATABASE_URL line 2 times/);
  // The retired inputs are never interpolated, in any form.
  for (const key of ['PG_DATABASE_APP_PASSWORD', 'PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL', 'PG_DATABASE_HOST', 'PG_DATABASE_PORT', 'PG_DATABASE_NAME', 'CREWFLOW_ROTATE_APP_PASSWORD', 'CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS', 'CREWFLOW_BUNDLED_DB_ADMIN_URL']) {
    for (const form of [`\${${key}}`, `\${${key}:-}`, `\${${key}:?x}`]) {
      assertRefused(gate.databaseExpressionProblems('p.yml', setup(`X: ${form}`)), new RegExp(`interpolates \\$\\{${key}\\.\\.\\.\\} \\(retired \\(H250`));
    }
  }
  assertRefused(lintComposeText('x.yml', setup('PG_DATABASE_URL: ${PG_DATABASE_URL:-postgresql://postgres:${PG_DATABASE_PASSWORD:?required}@db:5432/crewflow?sslmode=verify-full}')), /PG_DATABASE_PASSWORD:\?\.\.\.\} demands the bundled db's password/);
  // Another variable whose name only STARTS with PG_DATABASE_URL (a boolean, no credential) is not PG_DATABASE_URL.
  assert.deepEqual(lintComposeText('x.yml', api('PG_DATABASE_URL_IS_DIRECT: ${PG_DATABASE_URL_IS_DIRECT:-}')), []);
  assert.deepEqual(gate.databaseExpressionProblems('p.yml', api('PG_DATABASE_URL_IS_DIRECT: ${PG_DATABASE_URL_IS_DIRECT:-}')), []);
  // A comment may name anything.
  assert.deepEqual(lintComposeText('x.yml', `# PG_DATABASE_URL: \${PG_DATABASE_APP_PASSWORD:-}\n# db-harden was merged\n${setup(`PG_DATABASE_URL: ${expr}`)}`), []);
  // APP_SECRET: one required interpolation per file, never a literal or a default.
  const secret = '${APP_SECRET:?APP_SECRET is required}';
  assert.deepEqual(gate.databaseExpressionProblems('p.yml', `services:\n  db-setup:\n    environment:\n      APP_SECRET: ${secret}\n  rab-api:\n    environment:\n      APP_SECRET: ${secret}\n`), []);
  for (const bad of ['${APP_SECRET:-}', '${APP_SECRET}', '${APP_SECRET:-x}', 'literal-secret', '"${APP_SECRET:?x}"']) {
    assertRefused(gate.databaseExpressionProblems('p.yml', api(`APP_SECRET: ${bad}`)), /APP_SECRET must be committed as a required interpolation/);
  }
  assertRefused(gate.databaseExpressionProblems('p.yml', `services:\n  db-setup:\n    environment:\n      APP_SECRET: ${secret}\n  rab-api:\n    environment:\n      APP_SECRET: \${APP_SECRET:?other}\n`), /commits 2 different APP_SECRET expressions/);
  // db-harden (merged into db-setup) is refused by name and by its entrypoint.
  assertRefused(gate.databaseExpressionProblems('p.yml', 'services:\n  db-harden:\n    image: x\n'), /retired db-harden service/);
  assertRefused(gate.databaseExpressionProblems('p.yml', 'services:\n  x:\n    entrypoint: ["./db-setup.sh", "harden"]\n'), /retired db-harden service or \.\/db-setup\.sh harden/);
  // The hand-over volume: only its declaration and the short-form mounts (who mounts what: the rendered models).
  assert.deepEqual(gate.databaseExpressionProblems('p.yml', 'services:\n  db-setup:\n    volumes:\n      - crewflow-db-target:/run/crewflow/db-target\n  rab-api:\n    volumes:\n      - crewflow-db-target:/run/crewflow/db-target:ro\nvolumes:\n  crewflow-db-target:\n'), []);
  for (const text of [
    'services:\n  rab-api:\n    volumes:\n      - other:/run/crewflow/db-target:ro\n',
    'services:\n  rab-api:\n    volumes:\n      - crewflow-db-target:/elsewhere:ro\n',
    'services:\n  rab-api:\n    tmpfs:\n      - /run/crewflow/db-target\n',
    'volumes:\n  x:\n    name: crewflow-db-target\n',
  ]) assertRefused(gate.databaseExpressionProblems('p.yml', text), /names crewflow-db-target or \/run\/crewflow\/db-target other than as its declaration/);
  // The committed deploy files pass, and each carries exactly its committed db-setup line.
  for (const [rel, file] of [['docker-compose.production.yml', gate.PRODUCTION_FILE], ['docker-compose.external-db.yml', path.join(__dirname, '..', 'docker-compose.external-db.yml')], ['docker-compose.image.yml', gate.FILES.image]]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.deepEqual(gate.databaseExpressionProblems(rel, text), [], rel);
    assert.ok(text.includes(`PG_DATABASE_URL: ${gate.dbSetupUrlExprFor(rel)}`), `${rel} commits db-setup's admin URL line`);
    assertRefused(gate.databaseExpressionProblems(rel, text.replace(`PG_DATABASE_URL: ${gate.dbSetupUrlExprFor(rel)}`, 'PG_DATABASE_URL: ${PG_DATABASE_URL:-}')), /other than as db-setup's committed line/);
  }
});

// ------------------------------------------------------------------------------------------------ bundled database

let composeAvailable = true;
try {
  execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
} catch {
  composeAvailable = false;
}
const skip = composeAvailable ? false : 'docker compose is not available';
let model;
const fresh = () => {
  model ??= renderModels([STATIC_COMBO])[STATIC_COMBO.name];
  return structuredClone(model);
};
const problemsAfter = (mutate) => {
  const m = fresh();
  mutate(m.services, m);
  return checkStaticModel(m);
};

test('image (bundled db): the committed file passes the bundled-database rules', { skip }, () => {
  assert.deepEqual(checkStaticModel(fresh()), []);
});

test('DENIAL bundled db: hardening keys, digest, no port, health check', { skip }, () => {
  assertRefused(problemsAfter((s) => { s.db.read_only = false; }), /db: read_only/);
  assertRefused(problemsAfter((s) => { s.db.user = '0:0'; }), /db: user "0:0" is root/);
  assertRefused(problemsAfter((s) => { delete s.db.user; }), /db: no explicit user/);
  assertRefused(problemsAfter((s) => { s.db.cap_add = ['CHOWN']; }), /adds capabilities/);
  assertRefused(problemsAfter((s) => { s.db.cap_drop = []; }), /db: cap_drop ALL is missing/);
  assertRefused(problemsAfter((s) => { s.db.security_opt = []; }), /db: security_opt no-new-privileges/);
  assertRefused(problemsAfter((s) => { s.db.image = 'postgres:16'; }), /not pinned by digest/);
  assertRefused(problemsAfter((s) => { s.db.image = `someone/postgres@sha256:${'1'.repeat(64)}`; }), /official postgres repository/);
  assertRefused(problemsAfter((s) => { s.db.ports = [{ target: 5432, host_ip: '127.0.0.1', published: '5432' }]; }), /db: publishes a port/);
  assertRefused(problemsAfter((s) => { delete s.db.healthcheck; }), /db: no health check/);
  assertRefused(problemsAfter((s) => { s.db.healthcheck.test = ['CMD-SHELL', 'pg_isready -q -h /var/run/postgresql']; }), /pg_isready over TCP/);
  assertRefused(problemsAfter((s) => { delete s.db.pids_limit; }), /db: pids_limit/);
  assertRefused(problemsAfter((s) => { s.db.restart = 'no'; }), /db: restart/);
});

test('DENIAL bundled db: password only from PG_DATABASE_PASSWORD (T-2), never trust, superuser never the app login, no URL, TLS made by itself', { skip }, () => {
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_USER = 'crewflow_owner'; }), /superuser is the app login/);
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_PASSWORD = 'postgres'; }), /POSTGRES_PASSWORD must be exactly/);
  assertRefused(problemsAfter((s) => { delete s.db.environment.POSTGRES_PASSWORD; }), /POSTGRES_PASSWORD must be exactly/);
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_PASSWORD_FILE = '/run/secrets/x'; }), /POSTGRES_PASSWORD_FILE/);
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_HOST_AUTH_METHOD = 'trust'; }), /trust/);
  // PR #125 finding 6: any value of the switch is refused, and the environment is an exact allow-list.
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_HOST_AUTH_METHOD = 'scram-sha-256'; }), /POSTGRES_HOST_AUTH_METHOD is set/);
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_INITDB_WALDIR = '/x'; }), /environment has POSTGRES_INITDB_WALDIR \(only/);
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_USER = 'admin'; }), /POSTGRES_USER must be postgres/);
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_DB = 'other'; }), /POSTGRES_DB must be crewflow/);
  assertRefused(problemsAfter((s) => { s.db.environment.HOME = '/var/lib/postgresql'; }), /HOME must be \/tmp/);
  // PR #125 finding 5: TLS-only network logins from the pg_hba.conf the entrypoint writes.
  assertRefused(problemsAfter((s) => { s.db.command = s.db.command.filter((t) => !t.startsWith('hba_file=')); }), /does not read the TLS-only pg_hba\.conf/);
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((t) => t.replace('hostssl all all 0.0.0.0/0', 'host all all 0.0.0.0/0')); }), /does not write exactly the TLS-only pg_hba\.conf/);
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((t) => t.replace('exec docker-entrypoint.sh', "echo 'host all all all trust' >> x\n        exec docker-entrypoint.sh")); }), /does not write exactly the TLS-only pg_hba\.conf/);
  // Security review of F2, M1: the one-server-per-volume lock, present and taken first.
  const noLock = /does not take the one-server lock/;
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((t) => t.replace(/ *flock -n 8 [^\n]*\n/, '')); }), noLock);
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((t) => t.replace('flock -n 8', 'flock 8')); }), noLock);
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((t) => t.replace('/var/lib/postgresql/.crewflow-server.lock', '/tmp/x.lock')); }), noLock);
  assertRefused(
    problemsAfter((s) => {
      s.db.entrypoint = s.db.entrypoint.map((t) => {
        const m = t.match(/ *exec 8>[^\n]*\n *flock -n 8[^\n]*\n/);
        return m ? t.replace(m[0], '').replace('exec docker-entrypoint.sh', `${m[0].trimStart()}exec docker-entrypoint.sh`) : t;
      });
    }),
    noLock,
  );
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_INITDB_ARGS = '--auth-host=trust'; }), /trust/);
  assertRefused(problemsAfter((s) => { s.db.environment.PG_DATABASE_URL = 'postgresql://postgres:x@db:5432/crewflow'; }), /db: has PG_DATABASE_URL/);
  assertRefused(problemsAfter((s) => { s.db.environment.PGPASSWORD = 'x'; }), /db: environment has PGPASSWORD/);
  assertRefused(problemsAfter((s) => { s.db.environment.PGDATA = '/var/lib/postgresql/data'; }), /PGDATA must be/);
  assertRefused(problemsAfter((s) => { s.db.environment.PGDATA = '/var/lib/postgresql/18/docker'; }), /PGDATA must be/);
  assertRefused(problemsAfter((s) => { delete s.db.environment.PGDATA; }), /PGDATA is not set/);
  // Area 6 note (T-3 tightened): SCRAM for socket and TCP, never trust / peer.
  for (const args of ['--auth-local=peer --data-checksums', '--auth-local=scram-sha-256 --data-checksums', '--auth-host=scram-sha-256', '--auth-local=scram-sha-256 --auth-host=scram-sha-256 --auth-local=peer', '--auth-local=scram-sha-256 --auth-host=md5', '']) {
    assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_INITDB_ARGS = args; }), /POSTGRES_INITDB_ARGS must be exactly/);
  }
  assertRefused(problemsAfter((s) => { s.db.environment.POSTGRES_INITDB_ARGS = '--auth=trust'; }), /trust/);
  assertRefused(problemsAfter((s) => { s.db.tmpfs = s.db.tmpfs.filter((t) => !t.startsWith('/var/lib/postgresql/data')); }), /not an empty read-only tmpfs/);
  assertRefused(problemsAfter((s) => { s.db.command = s.db.command.filter((t) => t !== 'ssl=on'); }), /TLS is not on/);
  assertRefused(problemsAfter((s) => { s.db.command = s.db.command.map((t) => t.replace('/tls/server.key', '/other.key')); }), /certificate it makes itself/);
  assertRefused(problemsAfter((s) => { delete s.db.entrypoint; }), /create its own CA/);
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((t) => t.replace('rm -f ca.key', 'rm -f ca.srl')); }), /CA key deleted/);
  assertRefused(problemsAfter((s) => { s.db.volumes.push({ type: 'bind', source: '/x/01-crewflow-owner.sql', target: '/docker-entrypoint-initdb.d/01.sql', read_only: true }); }), /mounts an init script/);
});

test('DENIAL bundled db: internal network only, its own volumes, nothing depends on it, the app mounts only its CA read-only', { skip }, () => {
  assertRefused(problemsAfter((s) => { s.db.networks.default = null; }), /internal crewflow-db network only/);
  assertRefused(problemsAfter((s, m) => { m.networks['crewflow-db'].internal = false; }), /crewflow-db is not internal/);
  assertRefused(problemsAfter((s) => { s.db.volumes = s.db.volumes.filter((v) => v.target !== '/var/lib/postgresql'); }), /crewflow-db-data at \/var\/lib\/postgresql is missing/);
  assertRefused(problemsAfter((s) => { s.db.volumes = s.db.volumes.filter((v) => v.target !== '/var/tmp'); }), /crewflow-db-ca at \/var\/tmp is missing/);
  assertRefused(problemsAfter((s) => { s.db.volumes.find((v) => v.target === '/var/tmp').source = 'other'; }), /db: unexpected named volume/);
  // The pre-fix layout (data on /var/lib/postgresql/data: root-owned on postgres:18, so the db cannot start there).
  assertRefused(problemsAfter((s) => { s.db.volumes.find((v) => v.target === '/var/lib/postgresql').target = '/var/lib/postgresql/data'; }), /db: unexpected named volume at \/var\/lib\/postgresql\/data/);
  // Owner instruction 2026-11-18 (Twenty's Helm wait-for-db): nothing depends on db (with CREWFLOW_BUNDLED_DB=0 it has no
  // container, and OpenShip then skipped the dependent instead of starting it); db-setup waits for the database itself.
  for (const svc of ['rab-api', 'rab-worker', 'db-setup']) {
    assertRefused(problemsAfter((s) => { s[svc].depends_on = { ...(s[svc].depends_on ?? {}), db: { condition: 'service_healthy', required: true } }; }), new RegExp(`${svc}: depends on db`));
  }
  for (const svc of ['rab-api', 'rab-worker']) {
    assertRefused(problemsAfter((s) => { delete s[svc].networks['crewflow-db']; }), new RegExp(`${svc}: is not on the crewflow-db network`));
    assertRefused(problemsAfter((s) => { s[svc].volumes.find((v) => v.source === 'crewflow-db-ca').read_only = false; }), new RegExp(`${svc}: (the bundled db's CA volume must be mounted read-only|does not mount)`));
    assertRefused(problemsAfter((s) => { s[svc].volumes = s[svc].volumes.filter((v) => v.source !== 'crewflow-db-ca'); }), new RegExp(`${svc}: does not mount the bundled db's CA`));
    assertRefused(problemsAfter((s) => { s[svc].volumes.push({ type: 'volume', source: 'crewflow-db-data', target: '/x', read_only: true }); }), new RegExp(`${svc}: (mounts the bundled db's data volume|unexpected named volume)`));
  }
  assertRefused(problemsAfter((s) => { delete s.db; }), /db: missing/);
  // PR #124's any-profile rule: the committed db has none; a profiled db is refused.
  assert.equal(fresh().services.db.profiles, undefined);
  assertRefused(problemsAfter((s) => { s.db.profiles = ['db']; }), /db: has profiles/);
});

test('SJ-05: the gate and production env validation refuse the same claim / dispatch switches (two layers, one rule)', () => {
  // The gate refuses the names in every compose and env file.
  for (const name of ['WORKER_CLAIM_MODE', 'WORKER_DISPATCH_MODE']) assert.ok(forbiddenReason(name), name);
  // Env validation refuses global claims and event dispatch in production (re-read from the TypeScript source).
  const validation = fs.readFileSync(path.join(__dirname, '../../rab-server/src/engine/core-modules/environment/env.validation.ts'), 'utf8');
  // assert.ok, not assert.match: a failure must not print the whole source file.
  assert.ok(/export const WORKER_GLOBAL_CLAIMS_PRODUCTION_APPROVED = false as boolean;/.test(validation), 'env.validation.ts lacks WORKER_GLOBAL_CLAIMS_PRODUCTION_APPROVED = false');
  assert.ok(/env\.WORKER_CLAIM_MODE === 'global'/.test(validation), 'env.validation.ts does not refuse WORKER_CLAIM_MODE=global in production');
  assert.ok(/env\.WORKER_DISPATCH_MODE === 'event'/.test(validation), 'env.validation.ts does not refuse WORKER_DISPATCH_MODE=event in production');
});

// Phase X J2 (S0-J SJ-03): the push / realtime sweep rule once the feature is switched on.
test('J2: the rule values (push 300 s: owner rule 2026-11-06 + idle-quiet B1 safety sweep; realtime not pinned) and the verifier mirrors them', () => {
  assert.equal(gate.FEATURE_SWEEPS.PUSH_ENABLED.key, 'WORKER_PUSH_DISPATCH_INTERVAL_SECONDS');
  assert.equal(gate.FEATURE_SWEEPS.PUSH_ENABLED.value, '300');
  assert.equal(gate.FEATURE_SWEEPS.REALTIME_ENABLED.key, 'WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS');
  assert.equal(gate.FEATURE_SWEEPS.REALTIME_ENABLED.value, null);
  const verifier = require('../staging/verify-image-compose.cjs');
  assert.deepEqual(JSON.parse(JSON.stringify(verifier.FEATURE_SWEEPS)), JSON.parse(JSON.stringify(gate.FEATURE_SWEEPS)));
});

test('J2: 300 s lies within the push sweep bounds read from the TypeScript source; the switches parse exactly as the code does', () => {
  const src = (rel) => fs.readFileSync(path.join(__dirname, '../../rab-server/src/engine/core-modules/environment', rel), 'utf8');
  const m = /WORKER_PUSH_DISPATCH_INTERVAL_SECONDS:\s*s\('push-dispatch',\s*([\d_]+),\s*([\d_]+),\s*([\d_]+)\)/.exec(src('worker-scan-intervals.ts'));
  assert.ok(m, 'push-dispatch interval setting not found');
  const [, min, max] = m.slice(1).map((x) => Number(x.replace(/_/g, '')));
  assert.ok(300 >= min && 300 <= max);
  const vars = src('environment-variables.ts');
  for (const flag of ['PUSH_ENABLED', 'REALTIME_ENABLED']) {
    // X3.1: strictBoolean (exactly true / false), the same values SWITCH_VALUES accepts.
    assert.match(vars, new RegExp(`@Transform\\(\\(\\{ value \\}\\) => strictBoolean\\(value\\)\\)\\s*@IsBoolean\\(\\{ message: STRICT_BOOLEAN_MESSAGE \\}\\)\\s*${flag}: boolean = false;`), flag);
  }
});

test('J2 featureSweepProblems: push on needs 300 s on BOTH services; the switch must match; off enforces nothing', () => {
  const f = gate.featureSweepProblems;
  assert.deepEqual(f({}, {}), []);
  assert.deepEqual(f({ PUSH_ENABLED: 'false' }, { PUSH_ENABLED: 'false' }), []);
  // Review J2-1 (fail closed): anything but exactly true / false is refused, never silently read as off.
  for (const bad of ['TRUE', '1', 'yes', ' true', 'true # on', '']) {
    assertRefused(f({ PUSH_ENABLED: bad }, { PUSH_ENABLED: bad }), /rab-api: PUSH_ENABLED must be exactly true or false/);
    assertRefused(f({ PUSH_ENABLED: 'false' }, { REALTIME_ENABLED: bad }), /rab-worker: REALTIME_ENABLED must be exactly true or false/);
  }
  const on = { PUSH_ENABLED: 'true' };
  assertRefused(f(on, on), /rab-api: PUSH_ENABLED=true needs WORKER_PUSH_DISPATCH_INTERVAL_SECONDS="300" committed in the compose files \(owner rule 2026-11-06, idle-quiet B1\); it is ""/);
  assertRefused(f(on, on), /rab-worker: PUSH_ENABLED=true needs WORKER_PUSH_DISPATCH_INTERVAL_SECONDS="300"/);
  assertRefused(f({ ...on, WORKER_PUSH_DISPATCH_INTERVAL_SECONDS: '300' }, { ...on, WORKER_PUSH_DISPATCH_INTERVAL_SECONDS: '30' }), /rab-worker: PUSH_ENABLED=true needs .*it is "30"/);
  assertRefused(f(on, {}), /PUSH_ENABLED differs between rab-api and rab-worker/);
  assert.deepEqual(f({ ...on, WORKER_PUSH_DISPATCH_INTERVAL_SECONDS: '300' }, { ...on, WORKER_PUSH_DISPATCH_INTERVAL_SECONDS: '300' }), []);
  const rt = { REALTIME_ENABLED: 'true' };
  assertRefused(f({ ...rt, WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS: '2' }, { ...rt, WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS: '10' }), /REALTIME_ENABLED=true: WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS differs between rab-api and rab-worker/);
  assertRefused(f({ ...rt, WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS: '5' }, rt), /WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS differs/);
  assert.deepEqual(f(rt, rt), []); // unset on both = the same 300 s default on both (the value itself is the owner's decision)
  assertRefused(f(rt, {}), /REALTIME_ENABLED differs between rab-api and rab-worker/);
});

test('J2: the push and realtime sweep intervals are never accepted from an env file', () => {
  for (const key of ['WORKER_PUSH_DISPATCH_INTERVAL_SECONDS', 'WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS']) {
    for (const value of ['2', '30', '300']) {
      assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${key}=${value}`), new RegExp(`${key}: commit it in the compose files on rab-api and rab-worker`));
    }
  }
  // The switches themselves stay runtime.env values (off by default; turning one on is the owner's decision).
  assert.deepEqual(lintEnvText('runtime', 'CREWFLOW_AUDIT_SINK=stdout\nPUSH_ENABLED=false\nREALTIME_ENABLED=false'), []);
});

// Review of #97, finding J2-1: switch values are read the way Docker Compose reads them, and anything but true/false fails closed.
test('J2-1: composeEnvValue reads a value the way Docker Compose does (quotes, inline # comments); ambiguous → null', () => {
  const v = gate.composeEnvValue;
  assert.equal(v('true # on'), 'true');
  assert.equal(v('true\t# on'), 'true');
  assert.equal(v('"true"'), 'true');
  assert.equal(v("'true' # on"), 'true');
  assert.equal(v('"true" # on'), 'true');
  assert.equal(v('  false  '), 'false');
  assert.equal(v('a#b'), 'a#b'); // a # not preceded by a blank is part of the value
  assert.equal(v('"a # b"'), 'a # b'); // inside quotes it is not a comment
  assert.equal(v('"true'), null); // unterminated quote
  assert.equal(v('"true" yes'), null); // text after the closing quote
  const verifier = require('../staging/verify-image-compose.cjs');
  for (const raw of ['true # on', '"true"', "'true' # x", 'a#b', '"a # b"', '"true', '"true" yes', '', 'yes']) assert.equal(verifier.composeEnvValue(raw), v(raw), raw);
});

test('J2-1: lintEnvText refuses a switch that is not exactly true or false once read as Compose reads it', () => {
  for (const line of ['PUSH_ENABLED=yes', 'PUSH_ENABLED=TRUE', 'PUSH_ENABLED=1', 'PUSH_ENABLED=', 'PUSH_ENABLED="true', 'PUSH_ENABLED="true" x', 'REALTIME_ENABLED=on # enabled']) {
    assertRefused(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${line}`), /(PUSH|REALTIME)_ENABLED: must be exactly true or false/);
  }
  for (const line of ['PUSH_ENABLED=false # off for now', 'PUSH_ENABLED="false"', "REALTIME_ENABLED='false'", 'export PUSH_ENABLED=false']) {
    assert.deepEqual(lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${line}`), [], line);
  }
  // parseEnvText now gives every rule the value Compose gives the app.
  const [entry] = gate.parseEnvText('PUSH_ENABLED=true # on');
  assert.deepEqual([entry.key, entry.value, entry.unreadable], ['PUSH_ENABLED', 'true', false]);
  assert.equal(gate.parseEnvText('PUSH_ENABLED="true')[0].unreadable, true);
});

// Phase X3.1 (XR-05 / ENV-01): the app now refuses a non-boolean on/off switch at boot, so the gate refuses it first.
test('X3.1: lintEnvText refuses a strict on/off switch that is not exactly true or false; empty keeps the default', () => {
  const app = ['EMAIL_DELIVERY_ENABLED', 'AUTH_CONTEXT_CACHE_ENABLED', 'USER_SESSION_CACHE_ENABLED', 'CORE_ENTITY_CACHE_ENABLED',
    'WORKSPACE_METADATA_CACHE_ENABLED', 'WORKER_FAST_PUBLISH_NOTIFY', 'USER_SESSION_ENFORCEMENT_CUTOVER', 'AUTH_PASSWORD_ENABLED',
    'AUTH_GOOGLE_ENABLED', 'AUTH_MICROSOFT_ENABLED', 'AUTH_OAUTH_HANDOFF_ENABLED', 'EMAIL_SMTP_NO_TLS', 'REALTIME_ENABLED', 'PUSH_ENABLED'];
  assert.deepEqual([...gate.X31_SWITCHES].sort(), [...app].sort());
  for (const key of app) assert.ok(gate.STRICT_SWITCHES.includes(key), key);
  for (const key of gate.STRICT_SWITCHES.filter((k) => !Object.hasOwn(gate.FEATURE_SWEEPS, k))) {
    for (const value of ['True', 'TRUE', '1', '0', 'yes', 'on', 'flase', '"true', '"true" x']) {
      const problems = lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${key}=${value}`);
      assertRefused(problems, new RegExp(`${key}: must be exactly true or false \\(X3\\.1`));
      for (const msg of problems) assert.ok(!msg.includes('flase'), msg); // names only, never the value
    }
    for (const value of ['true', 'false', '', '"false"', 'true # on']) {
      // (WORKER_FAST_PUBLISH_NOTIFY is also refused in an env file for being committed; that rule is not under test here.)
      const problems = lintEnvText('runtime', `CREWFLOW_AUDIT_SINK=stdout\n${key}=${value}`);
      assert.deepEqual(problems.filter((msg) => /X3\.1/.test(msg)), [], `${key}=${value}`);
    }
  }
});

test('X3.1: strictSwitchProblems checks what each service receives (names only, never a value)', () => {
  assert.deepEqual(gate.strictSwitchProblems('rab-api', { EMAIL_DELIVERY_ENABLED: 'true', AUTH_GOOGLE_ENABLED: 'false', EMAIL_SMTP_NO_TLS: '' }), []);
  assert.deepEqual(gate.strictSwitchProblems('rab-worker', undefined), []);
  const problems = gate.strictSwitchProblems('rab-worker', { USER_SESSION_ENFORCEMENT_CUTOVER: 'True', WORKER_FAST_PUBLISH_NOTIFY: '1' });
  assert.equal(problems.length, 2);
  assertRefused(problems, /rab-worker: USER_SESSION_ENFORCEMENT_CUTOVER must be exactly true or false/);
  assertRefused(problems, /rab-worker: WORKER_FAST_PUBLISH_NOTIFY must be exactly true or false/);
  // PUSH_ENABLED / REALTIME_ENABLED are featureSweepProblems' job (one message, not two).
  assert.deepEqual(gate.strictSwitchProblems('rab-api', { PUSH_ENABLED: 'yes' }), []);
  // An already-strict switch from before X3.1 is checked too (the list is read from environment-variables.ts).
  assertRefused(gate.strictSwitchProblems('rab-api', { AUTH_MFA_ENROLMENT_ENABLED: 'True' }), /rab-api: AUTH_MFA_ENROLMENT_ENABLED must be exactly true or false/);
});

// Review of #169: the switch list is read from environment-variables.ts, never retyped.
test('X3.1: STRICT_SWITCHES equals an independent scan of environment-variables.ts (every strictBoolean property)', () => {
  const source = fs.readFileSync(gate.ENVIRONMENT_VARIABLES_TS, 'utf8');
  // A different method from the gate's: one multi-line regex over the whole file (decorators may sit between the
  // transform and the property).
  const re = /@Transform\(\(\{ value(?:, obj)? \}\) => strictBoolean\(value\)\)[^\n]*\n(?:[ \t]*@[^\n]*\n)*[ \t]*([A-Z][A-Z0-9_]*)[?!]?\s*:/g;
  const independent = [...source.matchAll(re)].map((m) => m[1]).sort();
  assert.deepEqual([...gate.STRICT_SWITCHES], independent);
  // The switches that were strict before X3.1 are linted now as well.
  for (const key of ['APP_JWT_LEGACY_VERIFY_ENABLED', 'AUTH_MFA_ENROLMENT_ENABLED', 'WORKSPACE_HOST_ROUTING_ENABLED', 'S3_FORCE_PATH_STYLE']) {
    assert.ok(gate.STRICT_SWITCHES.includes(key), key);
  }
  // AI_AGENTS_ENABLED stays loose on purpose (any value but true is off, never a boot refusal): never linted.
  assert.ok(!gate.STRICT_SWITCHES.includes('AI_AGENTS_ENABLED'));
  // Every strictBoolean transform in the file is accounted for (no property the scan could not attach to).
  assert.equal(independent.length, (source.match(/@Transform\(\(\{ value \}\) => strictBoolean\(value\)\)/g) ?? []).length);
  // Part C4: the retired HWS switch is no strict switch any more; it is a forbidden name everywhere.
  assert.ok(!gate.STRICT_SWITCHES.includes('HWS_RUNTIME_ENABLED'));
  // The scan is pure and attaches a transform to the next property only.
  assert.deepEqual(gate.scanStrictSwitches("  @Type(() => String)\n  @Transform(({ value }) => strictBoolean(value))\n  @IsBoolean()\n  A_ON: boolean = false;\n  B_LOOSE?: string;\n"), ['A_ON']);
});

test('PR #125 finding 6: bundledDbEnvironmentProblems (shared with the deployed-model check) accepts the committed env and a real-shaped password', () => {
  const ok = { POSTGRES_USER: 'postgres', POSTGRES_DB: 'crewflow', CREWFLOW_BUNDLED_DB: '1', POSTGRES_PASSWORD: 'a'.repeat(64), POSTGRES_INITDB_ARGS: gate.DB_INITDB_ARGS, PGDATA: '/var/lib/postgresql/pgdata', HOME: '/tmp' };
  assert.deepEqual(gate.bundledDbEnvironmentProblems(ok), []);
  assert.deepEqual(gate.bundledDbEnvironmentProblems(ok, { replicas: 1 }), []);
  // Owner decision 2026-12-19 (compose split 3.2 b): db receives the switch, rendered exactly as its replica count.
  const { CREWFLOW_BUNDLED_DB: _switch, ...noSwitch } = ok;
  assertRefused(gate.bundledDbEnvironmentProblems(noSwitch), /db: CREWFLOW_BUNDLED_DB is not set \(its entrypoint refuses 0/);
  for (const v of ['2', 'true', '', 'yes']) assertRefused(gate.bundledDbEnvironmentProblems({ ...ok, CREWFLOW_BUNDLED_DB: v }), /db: CREWFLOW_BUNDLED_DB must render 0 or 1/);
  assertRefused(gate.bundledDbEnvironmentProblems({ ...ok, CREWFLOW_BUNDLED_DB: '0' }, { replicas: 1 }), /db: CREWFLOW_BUNDLED_DB renders 0 but deploy\.replicas is 1/);
  assertRefused(gate.bundledDbEnvironmentProblems(ok, { replicas: 0 }), /db: CREWFLOW_BUNDLED_DB renders 1 but deploy\.replicas is 0/);
  assert.deepEqual(gate.bundledDbEnvironmentProblems({ ...ok, CREWFLOW_BUNDLED_DB: '0' }, { replicas: 0, requirePassword: false }), []);
  assertRefused(gate.bundledDbEnvironmentProblems({ ...ok, POSTGRES_PASSWORD: 'short' }), /POSTGRES_PASSWORD is missing or not 32\+ URL-safe/);
  assertRefused(gate.bundledDbEnvironmentProblems({ ...ok, POSTGRES_PASSWORD: '' }), /POSTGRES_PASSWORD is missing/);
  for (const msg of gate.bundledDbEnvironmentProblems({ ...ok, POSTGRES_PASSWORD: 'Kq7-unique-marker' })) assert.ok(!msg.includes('Kq7-unique-marker'), msg);
});

test('ADMIN_URL_PLACEMENT (H250): every committed compose file keeps the admin URL on db-setup only', () => {
  const files = gate.composeFilesInRepo();
  assert.ok(files.length >= 10, `found ${files.length} compose files`);
  for (const rel of ['docker-compose.production.yml', 'docker-compose.image.yml', 'docker-compose.external-db.yml', 'docker-compose.yml', 'docker-compose.qa.yml']) {
    assert.ok(files.some((f) => f.endsWith(path.join('rab-docker', rel))), rel);
  }
  const root = path.resolve(__dirname, '../../..');
  for (const file of files) assert.deepEqual(gate.adminUrlPlacementProblems(path.relative(root, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')), [], file);
  // The deploy files interpolate the admin URL exactly once (db-setup) and never the retired PG_ADMIN_URL. `$$` is
  // Compose's literal `$` (a shell reference), not an interpolation.
  for (const rel of ['docker-compose.production.yml', 'docker-compose.image.yml', 'docker-compose.external-db.yml']) {
    const code = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).map((l) => l.split('$$').join(''));
    assert.equal(code.filter((l) => /\$\{PG_DATABASE_URL(?![A-Za-z0-9_])/.test(l)).length, 1, rel);
    assert.equal(code.filter((l) => l.includes('${PG_ADMIN_URL')).length, 0, rel);
  }
});

test('DENIAL ADMIN_URL_PLACEMENT (H250): the admin URL outside db-setup, PG_ADMIN_URL with a value (map, list or flow form) or on db-setup, an x- anchor, an anchor inside db-setup, the retired names, db-harden', () => {
  const setup = `services:\n  db-setup:\n    environment:\n      PG_DATABASE_URL: ${gate.DB_SETUP_URL_EXPR}\n`;
  const pinned = `${setup}  rab-api:\n    environment:\n      PG_DATABASE_URL: ""\n      PG_ADMIN_URL: ""\n      PG_ADMIN_DIRECT_URL: ""\n  rab-worker:\n    environment:\n      PG_ADMIN_URL: ''\n`;
  assert.deepEqual(gate.adminUrlPlacementProblems('ok.yml', setup), []);
  // An escaped `$${PG_DATABASE_URL}` (a shell reference inside db-setup) is not an interpolation; an unescaped second one is.
  assert.deepEqual(gate.adminUrlPlacementProblems('ok.yml', `${setup}    entrypoint: ["/bin/sh", "-c", "echo ` + '$${PG_DATABASE_URL:-}"]\n'), []);
  assert.match(gate.adminUrlPlacementProblems('x.yml', `${setup}    entrypoint: ["/bin/sh", "-c", "echo ` + '$$${PG_DATABASE_URL:-}"]\n').join('\n'), /interpolates \$\{PG_DATABASE_URL\.\.\.\} 2 times in db-setup/);
  // Owner decision L-2: the exact empty pins on rab-api / rab-worker (dev / QA: server / worker) are the only occurrences.
  assert.deepEqual(gate.adminUrlPlacementProblems('ok.yml', pinned), []);
  assert.deepEqual(gate.adminUrlPlacementProblems('ok.yml', `${setup}  server:\n    environment:\n      PG_ADMIN_URL: ''\n  worker:\n    environment:\n      PG_ADMIN_URL: ""\n`), []);
  for (const rel of ['docker-compose.yml', 'docker-compose.qa.yml']) {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.equal(text.split('\n').filter((l) => /^\s*PG_ADMIN_URL: ''\s*$/.test(l)).length, 2, `${rel}: server and worker pin PG_ADMIN_URL`);
  }
  // The dev stack blanks the host-native test / harness URLs its server and worker could read from ../rab-server/.env.
  const dev = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
  for (const name of ['TEST_DATABASE_URL', 'TEST_DATABASE_ADMIN_URL', 'TEST_DATABASE_CREWFLOW_URL', 'MIGRATION_SECURITY_ADMIN_URL']) {
    assert.equal(dev.split('\n').filter((l) => new RegExp(`^\\s*${name}: ''\\s*$`).test(l)).length, 2, `docker-compose.yml: ${name} blanked on server and worker`);
  }
  // L-3: anchored, tagged and merge-key service headers are still read as service headers.
  for (const header of ['rab-api: &api', 'rab-api: !override', 'rab-api: <<']) {
    assert.deepEqual(gate.adminUrlPlacementProblems('ok.yml', `${setup}  ${header}\n    environment:\n      PG_ADMIN_URL: ""\n`), [], header);
  }
  const cases = [
    // H250: the admin URL on any service but db-setup, even as the committed expression.
    [`${setup}  rab-api:\n    environment:\n      PG_DATABASE_URL: ${gate.DB_SETUP_URL_EXPR}\n`, /\$\{PG_DATABASE_URL\.\.\.\} interpolated in service rab-api/],
    [`${setup}  rab-worker:\n    environment:\n      X: \${PG_DATABASE_URL:-}\n`, /\$\{PG_DATABASE_URL\.\.\.\} interpolated in service rab-worker/],
    [`x-env: &e\n  PG_DATABASE_URL: \${PG_DATABASE_URL:-}\n${setup}`, /\$\{PG_DATABASE_URL\.\.\.\} interpolated in top-level x-env/],
    // PG_ADMIN_URL: only the "" pin, never on db-setup, never interpolated.
    [`services:\n  db-setup:\n    environment:\n      PG_ADMIN_URL: \${PG_ADMIN_URL:-}\n`, /PG_ADMIN_URL in service db-setup \(retired \(H250/],
    [`${setup}  rab-api:\n    environment:\n      PG_ADMIN_URL: x\n`, /PG_ADMIN_URL in service rab-api/],
    [`${setup}  rab-worker:\n    environment:\n      - PG_ADMIN_URL=postgres://a:b@h/d\n`, /PG_ADMIN_URL in service rab-worker/],
    [`${setup}  rab-worker:\n    environment:\n      - PG_ADMIN_URL=\n`, /PG_ADMIN_URL in service rab-worker/],
    [`${setup}  rab-worker:\n    environment:\n      X: \${PG_ADMIN_URL:-}\n`, /PG_ADMIN_URL in service rab-worker/],
    [`${setup}  rab-api:\n    environment:\n      PG_ADMIN_DIRECT_URL: x\n`, /PG_ADMIN_DIRECT_URL in service rab-api/],
    // L-3: a flow mapping, the token anywhere on the line.
    [`${setup}  rab-api:\n    environment: { NODE_ENV: production, PG_ADMIN_URL: x }\n`, /PG_ADMIN_URL in service rab-api/],
    [`${setup}  rab-api:\n    environment: { PG_ADMIN_URL: "" }\n`, /PG_ADMIN_URL in service rab-api/],
    // An x- anchor merged into rab-api (the empty pin is allowed only in the service itself).
    [`x-env: &e\n  PG_ADMIN_URL: ""\n${setup}  rab-api:\n    environment:\n      <<: *e\n`, /PG_ADMIN_URL in top-level x-env/],
    // L-3: an anchor defined inside db-setup (its environment, or the service itself), aliased into rab-api.
    [`services:\n  db-setup:\n    environment: &setupenv\n      PG_DATABASE_URL: ${gate.DB_SETUP_URL_EXPR}\n  rab-api:\n    environment:\n      <<: *setupenv\n`, /an anchor defined inside the db-setup service/],
    [`services:\n  db-setup: &setup\n    environment:\n      PG_DATABASE_URL: ${gate.DB_SETUP_URL_EXPR}\n  rab-api:\n    <<: *setup\n`, /an anchor on the db-setup service/],
    // L-3: anchored / tagged headers of OTHER services do not hide them.
    [`${setup}  rab-api: &api\n    environment:\n      PG_ADMIN_URL: x\n`, /PG_ADMIN_URL in service rab-api/],
    [`${setup}  rab-worker: !reset\n    environment: { PG_ADMIN_URL: x }\n`, /PG_ADMIN_URL in service rab-worker/],
    [`${setup}  server:\n    environment:\n      PG_ADMIN_URL: x\n`, /PG_ADMIN_URL in service server/],
    [`${setup}  front:\n    environment:\n      PG_ADMIN_URL: ""\n`, /PG_ADMIN_URL in service front/],
    [`services:\n    db-setup:\n        environment:\n            PG_ADMIN_URL: x\n    rab-api:\n        environment:\n            PG_ADMIN_URL: x\n`, /PG_ADMIN_URL in service rab-api/],
    [`${setup}  db-setup2:\n    environment:\n      PG_DATABASE_ADMIN_URL: x\n`, /PG_DATABASE_ADMIN_URL \(renamed, then retired by H250/],
    [`${setup}  rab-api:\n    environment: { X: "\${PG_DATABASE_ADMIN_URL}" }\n`, /PG_DATABASE_ADMIN_URL \(renamed, then retired by H250/],
    // The retired H250 names anywhere (db-setup included), and the merged db-harden service or its entrypoint.
    [`${setup}      CREWFLOW_BUNDLED_DB_ADMIN_URL: x\n`, /CREWFLOW_BUNDLED_DB_ADMIN_URL in service db-setup \(retired \(H250/],
    [`${setup}      PG_DATABASE_APP_PASSWORD: x\n`, /PG_DATABASE_APP_PASSWORD in service db-setup \(retired \(H250/],
    [`${setup}      CREWFLOW_ROTATE_APP_PASSWORD: \${CREWFLOW_ROTATE_APP_PASSWORD:-}\n`, /CREWFLOW_ROTATE_APP_PASSWORD in service db-setup \(retired \(H250/],
    [`${setup}  rab-api:\n    environment:\n      PG_DATABASE_HOST: db\n`, /PG_DATABASE_HOST in service rab-api \(retired \(H250/],
    [`x-db: &db\n  PG_DATABASE_NAME: crewflow\n${setup}`, /PG_DATABASE_NAME in top-level x-db \(retired \(H250/],
    [`${setup}  db-harden:\n    image: x\n`, /a db-harden service \(retired \(H250/],
    [`${setup}  db-finish:\n    entrypoint: ["./db-setup.sh", "harden"]\n`, /\.\/db-setup\.sh harden in service db-finish/],
    [`${setup}  db-finish:\n    environment:\n      CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: x\n`, /CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS in service db-finish/],
  ];
  for (const [text, pattern] of cases) assertRefused(gate.adminUrlPlacementProblems('bad.yml', text), pattern);
  // The one previous-release test overlay keeps the pre-H250 expression (its names only; every other rule applies).
  const prev = gate.PREVIOUS_RELEASE_FILES[0];
  const old = 'services:\n  rab-api:\n    environment:\n      PG_DATABASE_URL: ${PG_DATABASE_URL:-postgresql://crewflow_owner:${PG_DATABASE_APP_PASSWORD:-}@${PG_DATABASE_HOST:-db}:5432/crewflow}\n';
  assert.deepEqual(gate.adminUrlPlacementProblems(prev, old), []);
  assertRefused(gate.adminUrlPlacementProblems('packages/rab-docker/other.yml', old), /PG_DATABASE_APP_PASSWORD in service rab-api/);
  assertRefused(gate.adminUrlPlacementProblems(prev, `${old}      PG_ADMIN_URL: x\n`), /PG_ADMIN_URL in service rab-api/);
  // lintComposeText (the deploy files) runs the same rule, and refuses a `:?` on the bundled db's password.
  assertRefused(lintComposeText('bad.yml', `${setup}  rab-api:\n    environment:\n      PG_ADMIN_URL: x\n`), /PG_ADMIN_URL in service rab-api/);
  assertRefused(lintComposeText('bad.yml', 'services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${PG_DATABASE_PASSWORD:?required}\n'), /demands the bundled db's password with your own database too/);
});

// ------------------------------------------------------------------------------------------- H250: one db-setup job
// These cases need no rendering: the raw-text rules, the env lint and the model rules on a hand-built model of the
// committed shape (what `docker compose config` renders for docker-compose.image.yml).

test('H250 db-harden retired: no deploy file commits it, nothing depends on it, its timeout is refused everywhere', () => {
  for (const rel of ['docker-compose.production.yml', 'docker-compose.image.yml', 'docker-compose.external-db.yml']) {
    const code = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.doesNotMatch(code, /^\s*db-harden\s*:/m, `${rel}: no db-harden service`);
    assert.doesNotMatch(code, /db-setup\.sh", "harden"/, `${rel}: no harden entrypoint`);
    assert.doesNotMatch(code, /CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS|CREWFLOW_ROTATE_APP_PASSWORD|PG_DATABASE_APP_PASSWORD|CREWFLOW_BUNDLED_DB_ADMIN_URL/, rel);
  }
  for (const kind of ['compose', 'database', 'runtime']) assertRefused(lintEnvText(kind, `${gate.HARDEN_TIMEOUT_KEY}=1200\n`), /CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: retired \(H250/);
  // The former rule stays importable (verify-image-compose.cjs) and unchanged.
  assert.equal(gate.hardenTimeoutOk('1200'), true);
  assert.equal(gate.hardenTimeoutOk('7201'), false);
});

/** A hand-built model of the committed H250 shape (what `docker compose config` renders for docker-compose.image.yml). */
function h250Model() {
  const image = `adhin007/adolphus@sha256:${'0'.repeat(64)}`;
  const hardening = {
    logging: { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '5' } },
    read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], pids_limit: 64, mem_limit: '805306368', cpus: 1, stop_grace_period: '40s',
  };
  const ca = { type: 'volume', source: 'crewflow-db-ca', target: '/run/crewflow/db-ca', read_only: true };
  const target = (ro) => ({ type: 'volume', source: 'crewflow-db-target', target: '/run/crewflow/db-target', ...(ro ? { read_only: true } : {}) });
  const app = (extra) => ({
    image, user: '1000:1000', networks: { default: null, 'crewflow-db': null }, volumes: [target(true), ca],
    environment: { PG_DATABASE_URL: '', PG_ADMIN_URL: '', PG_ADMIN_DIRECT_URL: '', APP_SECRET: gate.SENTINEL_APP_SECRET, NODE_ENV: 'production' }, ...hardening, ...extra,
  });
  const services = {
    'db-setup': {
      image, entrypoint: ['./db-setup.sh'], user: '1000:1000', restart: 'no', networks: { default: null, 'crewflow-db': null },
      env_file: [{ path: '/etc/crewflow/secrets/database.env', required: true }],
      environment: {
        PG_DATABASE_URL: gate.BUNDLED_URL, APP_SECRET: gate.SENTINEL_APP_SECRET, CREWFLOW_BUNDLED_DB: '1', CREWFLOW_DB_WAIT_SECONDS: '170',
        CREWFLOW_MIGRATION_APPROVAL_MODE: 'none', NODE_ENV: 'production', RAB_RUNTIME_ENV: 'production',
      },
      volumes: [target(false), ca], ...hardening,
    },
    'rab-api': app({ depends_on: { 'rab-redis': { condition: 'service_healthy' }, 'db-setup': { condition: 'service_completed_successfully' } } }),
    'rab-worker': app({ depends_on: { 'db-setup': { condition: 'service_completed_successfully' }, 'rab-redis': { condition: 'service_healthy' }, 'rab-api': { condition: 'service_healthy', restart: true } } }),
    'rab-redis': { user: '999:1000' },
  };
  const want = { PG_DATABASE_URL: gate.BUNDLED_URL, CREWFLOW_BUNDLED_DB: '1', APP_SECRET: gate.SENTINEL_APP_SECRET };
  return { name: 'rab-production', services, volumes: { 'crewflow-db-target': { name: 'rab-production_crewflow-db-target' } }, want };
}
const h250Problems = (mutate) => {
  const m = h250Model();
  if (mutate) mutate(m.services, m);
  const out = [];
  const p = (x) => out.push(x);
  gate.dbSetupProblems(m.services, p, m.want);
  gate.dbHardenProblems(m.services, p);
  gate.appCredentialProblems(m.services, p);
  out.push(...gate.credentialMountProblems(m.services), ...gate.topLevelVolumeProblems(m));
  return out;
};

test('H250 one db-setup job: the committed shape passes (dbSetupProblems, appCredentialProblems, the hand-over mounts and volume)', () => {
  assert.deepEqual(h250Problems(), []);
  assert.deepEqual(gate.DB_SETUP_DB_KEYS, ['PG_DATABASE_URL', 'CREWFLOW_BUNDLED_DB']);
  assert.deepEqual(gate.ADMIN_SERVICES, ['db-setup']);
});

test('DENIAL H250 db-setup: its start, its inputs, its mounts, the hand-over, and rab-api / rab-worker waiting for it', () => {
  const admin = gate.SENTINEL_ADMIN_URL;
  const wrapper = ['/bin/sh', '-c', require('./db-setup-wait.cjs').waitWrapperScript().split('$').join('$$'), 'db-setup'];
  const cases = [
    [(s) => { delete s['db-setup']; }, /db-setup: missing/],
    // The self-wait start: exactly ./db-setup.sh, no wrapper, no command, no depends_on, the committed wait.
    [(s) => { s['db-setup'].entrypoint = wrapper; }, /starts through the retired wait-for-db wrapper/],
    [(s) => { s['db-setup'].entrypoint = ['./db-setup.sh', 'harden']; }, /entrypoint is not exactly \["\.\/db-setup\.sh"\]|runs \.\/db-setup\.sh harden/],
    [(s) => { s['db-setup'].command = ['x']; }, /db-setup: has a command/],
    [(s) => { s['db-setup'].depends_on = { db: { condition: 'service_healthy' } }; }, /db-setup: has depends_on \(db\)/],
    [(s) => { delete s['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS; }, /CREWFLOW_DB_WAIT_SECONDS is missing/],
    [(s) => { s['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS = '900'; }, /CREWFLOW_DB_WAIT_SECONDS is not the committed/],
    [(s) => { s['rab-api'].depends_on.db = { condition: 'service_healthy' }; }, /rab-api: depends on db/],
    [(s) => { s['rab-worker'].depends_on.db = { condition: 'service_healthy' }; }, /rab-worker: depends on db/],
    // The inputs: exactly the admin URL, the switch, APP_SECRET (the same on all three), the approval mode.
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = admin; }, /db-setup: PG_DATABASE_URL is not the committed value/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = gate.SENTINEL_URL; }, /db-setup: PG_DATABASE_URL logs in as crewflow_owner/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = gate.BUNDLED_URL.replace('postgres:', 'crewflow_app:'); }, /db-setup: PG_DATABASE_URL logs in as a former separated login/],
    [(s) => { delete s['db-setup'].environment.CREWFLOW_BUNDLED_DB; }, /db-setup: CREWFLOW_BUNDLED_DB is missing/],
    [(s) => { delete s['db-setup'].environment.APP_SECRET; }, /db-setup: APP_SECRET is missing/],
    [(s) => { s['db-setup'].environment.APP_SECRET = 'other-secret-other-secret-other-secret'; }, /db-setup: APP_SECRET is not compose\.env's value/],
    [(s) => { s['rab-worker'].environment.APP_SECRET = 'other-secret-other-secret-other-secret'; }, /rab-worker: APP_SECRET differs from db-setup's/],
    [(s) => { s['db-setup'].environment.CREWFLOW_MIGRATION_APPROVAL_MODE = 'auto'; }, /CREWFLOW_MIGRATION_APPROVAL_MODE must render as none or token/],
    [(s) => { delete s['db-setup'].environment.CREWFLOW_MIGRATION_APPROVAL_MODE; }, /CREWFLOW_MIGRATION_APPROVAL_MODE must render as none or token/],
    [(s) => { s['db-setup'].environment.PG_ADMIN_URL = ''; }, /db-setup: has PG_ADMIN_URL \(retired \(H250/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_APP_PASSWORD = 'x'; }, /db-setup: has PG_DATABASE_APP_PASSWORD \(retired \(H250/],
    [(s) => { s['db-setup'].environment.CREWFLOW_ROTATE_APP_PASSWORD = ''; }, /db-setup: has CREWFLOW_ROTATE_APP_PASSWORD \(retired \(H250/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_ADMIN_URL = ''; }, /db-setup: has PG_DATABASE_ADMIN_URL/],
    [(s) => { s['db-setup'].environment.NODE_ENV = 'development'; }, /db-setup: NODE_ENV is not production/],
    [(s) => { s['db-setup'].environment.RAB_RUNTIME_ENV = 'staging'; }, /db-setup: RAB_RUNTIME_ENV is not production/],
    [(s) => { s['db-setup'].env_file.push({ path: '/etc/crewflow/secrets/runtime.env' }); }, /db-setup: reads runtime\.env/],
    // The one-shot shape.
    [(s) => { s['db-setup'].restart = 'on-failure'; }, /db-setup: restart is "on-failure", expected "no"/],
    [(s) => { s['db-setup'].profiles = ['setup']; }, /db-setup: has profiles/],
    [(s) => { s['db-setup'].user = '0:0'; }, /db-setup: user is "0:0"/],
    [(s) => { s['db-setup'].init = true; }, /db-setup: init: true/],
    [(s) => { s['db-setup'].ports = [{ target: 5432, published: '5432' }]; }, /^db-setup: publishes a port$/],
    [(s) => { s['db-setup'].deploy = { replicas: 2 }; }, /db-setup: 2 replicas/],
    [(s) => { s['db-setup'].image = `adhin007/adolphus@sha256:${'1'.repeat(64)}`; }, /db-setup: image differs from rab-api/],
    [(s) => { s['db-setup'].networks = { default: null }; }, /db-setup: is not on the crewflow-db network/],
    [(s) => { s['db-setup'].read_only = false; }, /db-setup: read_only root filesystem is not set/],
    [(s) => { s['db-setup'].cap_drop = []; }, /db-setup: cap_drop ALL is missing/],
    [(s) => { delete s['db-setup'].pids_limit; }, /db-setup: pids_limit is missing/],
    // rab-api and rab-worker start only after it succeeded (the Compose initContainer).
    [(s) => { delete s['rab-api'].depends_on['db-setup']; }, /rab-api: does not wait for db-setup/],
    [(s) => { s['rab-api'].depends_on['db-setup'].condition = 'service_started'; }, /rab-api: does not wait for db-setup/],
    [(s) => { delete s['rab-worker'].depends_on['db-setup']; }, /rab-worker: does not wait for db-setup/],
    [(s) => { s['rab-worker'].depends_on['db-setup'].condition = 'service_healthy'; }, /rab-worker: does not wait for db-setup/],
    // db-harden is gone.
    [(s) => { s['db-harden'] = { ...s['db-setup'], entrypoint: ['./db-setup.sh', 'harden'] }; }, /db-harden: present \(retired \(H250/],
    [(s) => { s['rab-api'].depends_on['db-harden'] = { condition: 'service_completed_successfully' }; }, /rab-api: depends on db-harden/],
    [(s) => { s['rab-worker'].environment.CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS = '1200'; }, /rab-worker: has CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS/],
  ];
  for (const [mutate, pattern] of cases) assertRefused(h250Problems(mutate), pattern);
});

test('DENIAL H250 rab-api / rab-worker never receive the admin URL: both URLs pinned "", no database credential, no postgres:// value', () => {
  const cases = [];
  for (const name of ['rab-api', 'rab-worker']) {
    cases.push(
      [(s) => { delete s[name].environment.PG_DATABASE_URL; }, new RegExp(`${name}: PG_DATABASE_URL is not pinned to ""`)],
      [(s) => { s[name].environment.PG_DATABASE_URL = gate.SENTINEL_ADMIN_URL; }, new RegExp(`${name}: has PG_DATABASE_URL with a value`)],
      [(s) => { s[name].environment.PG_DATABASE_URL = gate.SENTINEL_URL; }, new RegExp(`${name}: has PG_DATABASE_URL with a value`)],
      [(s) => { delete s[name].environment.PG_ADMIN_URL; }, new RegExp(`${name}: PG_ADMIN_URL is not pinned to ""`)],
      [(s) => { s[name].environment.PG_ADMIN_URL = gate.SENTINEL_ADMIN_URL; }, new RegExp(`${name}: has PG_ADMIN_URL with a value`)],
      [(s) => { s[name].environment.PG_ADMIN_DIRECT_URL = 'x'; }, new RegExp(`${name}: has PG_ADMIN_DIRECT_URL with a value`)],
      [(s) => { s[name].environment.PG_DATABASE_PASSWORD = 'x'; }, new RegExp(`${name}: has PG_DATABASE_PASSWORD`)],
      [(s) => { s[name].environment.CREWFLOW_BUNDLED_DB = '1'; }, new RegExp(`${name}: has CREWFLOW_BUNDLED_DB`)],
      [(s) => { s[name].environment.PG_DATABASE_APP_PASSWORD = 'x'; }, new RegExp(`${name}: has PG_DATABASE_APP_PASSWORD`)],
      [(s) => { s[name].labels = { x: gate.SENTINEL_ADMIN_PW }; }, new RegExp(`${name}: carries a database credential`)],
      [(s) => { s[name].healthcheck = { test: ['CMD', 'x', gate.SENTINEL_DB_PW] }; }, new RegExp(`${name}: carries a database credential`)],
      [(s) => { s[name].environment.OTHER = 'postgresql://x@h/d'; }, new RegExp(`${name}: holds a postgres:// value`)],
    );
  }
  for (const [mutate, pattern] of cases) assertRefused(h250Problems(mutate), pattern);
});

test('DENIAL H250 hand-over volume: rw on db-setup only, ro on rab-api / rab-worker, no other service, exactly its path, declared as a plain local volume', () => {
  const target = (ro) => ({ type: 'volume', source: 'crewflow-db-target', target: '/run/crewflow/db-target', ...(ro ? { read_only: true } : {}) });
  const cases = [
    [(s) => { s['db-setup'].volumes = s['db-setup'].volumes.filter((v) => v.source !== 'crewflow-db-target'); }, /db-setup: does not mount crewflow-db-target read-write|db-setup: mounts crewflow-db-target 0 times/],
    [(s) => { s['db-setup'].volumes[0] = target(true); }, /db-setup: mounts crewflow-db-target read-only/],
    [(s) => { s['rab-api'].volumes[0] = target(false); }, /rab-api: mounts crewflow-db-target read-write/],
    [(s) => { s['rab-worker'].volumes[0] = target(false); }, /rab-worker: mounts crewflow-db-target read-write/],
    [(s) => { s['rab-api'].volumes = s['rab-api'].volumes.filter((v) => v.source !== 'crewflow-db-target'); }, /rab-api: mounts crewflow-db-target 0 times/],
    [(s) => { s['rab-worker'].volumes.push(target(true)); }, /rab-worker: mounts crewflow-db-target 2 times/],
    [(s) => { s['rab-redis'].volumes = [target(true)]; }, /rab-redis: mounts crewflow-db-target \(H250/],
    [(s) => { s.db = { volumes: [target(true)] }; }, /db: mounts crewflow-db-target \(H250/],
    [(s) => { s['rab-api'].volumes[0] = { ...target(true), target: '/run/crewflow/db-target/sub' }; }, /rab-api: mounts crewflow-db-target at \/run\/crewflow\/db-target\/sub, expected exactly/],
    [(s) => { s['rab-api'].volumes[0] = { ...target(true), target: '/elsewhere' }; }, /rab-api: mounts crewflow-db-target at \/elsewhere/],
    [(s) => { s['rab-api'].volumes.push({ type: 'bind', source: '/tmp/x', target: '/run/crewflow/db-target', read_only: true }); }, /rab-api: mounts something other than the crewflow-db-target volume at \/run\/crewflow\/db-target/],
    [(s) => { s['rab-api'].volumes.push({ type: 'volume', source: 'other', target: '/run/crewflow/db-target/x', read_only: true }); }, /rab-api: mounts something other than the crewflow-db-target volume/],
    [(s) => { s['rab-worker'].tmpfs = ['/run/crewflow/db-target:size=1m']; }, /rab-worker: a tmpfs at \/run\/crewflow\/db-target/],
    [(s) => { s['rab-api'].volumes.push({ type: 'tmpfs', target: '/run/crewflow/db-target/../db-target' }); }, /rab-api: mounts something other than the crewflow-db-target volume/],
    [(s) => { s['rab-api'].secrets = [{ source: 'x', target: '/run/crewflow/db-target/target' }]; }, /rab-api: a secrets entry targets \/run\/crewflow/],
    [(s) => { s['rab-api'].volumes_from = ['db-setup']; }, /rab-api: has volumes_from/],
    [(s) => { s['rab-redis'].pid = 'service:db-setup'; }, /rab-redis: pid shares the namespace of db-setup/],
    [(s, m) => { delete m.volumes['crewflow-db-target']; }, /volume crewflow-db-target: not declared/],
    [(s, m) => { m.volumes['crewflow-db-target'] = { external: true }; }, /volume crewflow-db-target: is external/],
    [(s, m) => { m.volumes['crewflow-db-target'] = { name: 'other-project_crewflow-db-target' }; }, /volume crewflow-db-target: has a name override/],
    [(s, m) => { m.volumes['crewflow-db-target'] = { driver: 'nfs' }; }, /volume crewflow-db-target: has a non-local driver or driver options/],
    [(s, m) => { m.volumes['crewflow-db-target'] = { driver_opts: { type: 'none', o: 'bind', device: '/srv' } }; }, /volume crewflow-db-target: (has a non-local driver|is a host bind)/],
    [(s, m) => { m.volumes.alias = { name: 'rab-production_crewflow-db-target' }; }, /volume alias: is named like the crewflow-db-target hand-over/],
    [(s, m) => { m.volumes.alias = { name: 'crewflow-db-target' }; }, /volume alias: is named like the crewflow-db-target hand-over/],
  ];
  for (const [mutate, pattern] of cases) assertRefused(h250Problems(mutate), pattern);
  // The hardening rule allows the hand-over volume exactly where the mount rule does.
  const out = [];
  const { services } = h250Model();
  for (const name of ['db-setup', 'rab-api', 'rab-worker']) out.push(...gate.credentialMountProblems({ [name]: services[name] }));
  assert.deepEqual(out, []);
});

// Review of PR #230, I-2: the db entrypoint's password check, run for real (sh) from the committed production file.
test('I-2: the db entrypoint refuses an empty password always, and a weak one only on a FIRST initialisation (empty PGDATA)', (t) => {
  let sh = 'sh';
  try { execFileSync(sh, ['-c', 'true']); } catch { t.skip('no POSIX sh'); return; }
  // Compose split (owner decisions 2026-12-19, 3.1): the bundled db lives in docker-compose.bundled-db.yml.
  const prod = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.bundled-db.yml'), 'utf8');
  const m = /# BEGIN crewflow-db password check\n([\s\S]*?)# END crewflow-db password check/.exec(prod);
  assert.ok(m, 'the password-check block is in the db entrypoint');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'crewflow-db-pw-'));
  try {
    const pgdata = path.join(dir, 'pgdata').split(path.sep).join('/');
    fs.mkdirSync(pgdata);
    // Compose's `$$` is a literal `$`; PGDATA (the db service's environment) points at a temp dir.
    const script = `set -eu\n${m[1].split('$$').join('$')}echo CHECKED\n`;
    const run = (password, existing) => {
      if (existing) fs.writeFileSync(`${pgdata}/PG_VERSION`, '16\n'); else fs.rmSync(`${pgdata}/PG_VERSION`, { force: true });
      try {
        return { code: 0, out: execFileSync(sh, ['-c', script], { env: { ...process.env, PGDATA: pgdata, POSTGRES_PASSWORD: password }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
      } catch (e) {
        return { code: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
      }
    };
    const hex = 'a1'.repeat(32);
    for (const [label, password, existing, code, pattern] of [
      ['empty, fresh', '', false, 64, /is required for the bundled database/],
      ['empty, existing volume', '', true, 64, /is required for the bundled database/],
      ['64 hex, fresh', hex, false, 0, /CHECKED/],
      ['32 of A-Z a-z 0-9 _ -, fresh', `Ab_-${'9'.repeat(28)}`, false, 0, /CHECKED/],
      ['31 characters, fresh', 'a'.repeat(31), false, 64, /must be 32\+ characters/],
      ['a URL-breaking character, fresh', `${'a'.repeat(40)}@x`, false, 64, /must be 32\+ characters/],
      ['a dot and a tilde, fresh', `${'a'.repeat(40)}.~`, false, 64, /must be 32\+ characters/],
      ['a short password on an EXISTING volume (never refused: the image ignores it)', 'short', true, 0, /CHECKED/],
      ['an odd character on an EXISTING volume', `${'a'.repeat(40)}@x`, true, 0, /CHECKED/],
    ]) {
      const r = run(password, existing);
      assert.equal(r.code, code, `${label}: ${r.out}`);
      assert.match(r.out, pattern, label);
      if (password.length > 3) assert.ok(!r.out.includes(password), `${label}: the value was printed`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // The three files that carry the bundled db have the same block (dev and QA are verbatim copies; their parity gate checks
  // the rest of the service). image.yml and production.yml no longer carry it: they include docker-compose.bundled-db.yml.
  for (const f of ['docker-compose.yml', 'docker-compose.qa.yml']) {
    assert.equal(/# BEGIN crewflow-db password check\n[\s\S]*?# END crewflow-db password check/.exec(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))?.[0], m[0], f);
  }
  for (const f of ['docker-compose.image.yml', 'docker-compose.production.yml', 'docker-compose.external-db.yml']) {
    assert.ok(!/^ {2}db:$/m.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), `${f} has no db service text of its own`);
  }
});

// Owner decision 2026-12-19 (compose split 3.2 b): the db entrypoint refuses CREWFLOW_BUNDLED_DB other than 1 FIRST, where the
// bundled db runs although the switch says your own database (a platform that ignores deploy.replicas, `run`, `--scale`).
// Run for real (sh) from the committed docker-compose.bundled-db.yml.
test('DENIAL 3.2 b: the db entrypoint refuses CREWFLOW_BUNDLED_DB=0 (and anything but 1) before the password check and the volume', (t) => {
  const sh = 'sh';
  try { execFileSync(sh, ['-c', 'true']); } catch { t.skip('no POSIX sh'); return; }
  const text = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.bundled-db.yml'), 'utf8');
  const m = /# BEGIN crewflow-db bundled switch check\n([\s\S]*?)# END crewflow-db bundled switch check/.exec(text);
  assert.ok(m, 'the switch-check block is in the db entrypoint');
  assert.ok(text.indexOf('# BEGIN crewflow-db bundled switch check') < text.indexOf('# BEGIN crewflow-db password check'), 'the switch check comes first');
  // Compose's `$$` is a literal `$`.
  const script = `set -eu\n${m[1].split('$$').join('$')}echo RUNS\n`;
  const run = (value) => {
    const env = { ...process.env };
    delete env.CREWFLOW_BUNDLED_DB;
    if (value !== undefined) env.CREWFLOW_BUNDLED_DB = value;
    try {
      return { code: 0, out: execFileSync(sh, ['-c', script], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  };
  for (const [label, value, code, pattern] of [
    ['unset (the default: the bundled db)', undefined, 0, /RUNS/],
    ['1', '1', 0, /RUNS/],
    ['empty (compose renders it as 1)', '', 0, /RUNS/],
    ['0 (your own database)', '0', 64, /REFUSED - CREWFLOW_BUNDLED_DB is not 1/],
    ['yes', 'yes', 64, /REFUSED - CREWFLOW_BUNDLED_DB is not 1/],
    ['01', '01', 64, /REFUSED - CREWFLOW_BUNDLED_DB is not 1/],
  ]) {
    const r = run(value);
    assert.equal(r.code, code, `${label}: ${r.out}`);
    assert.match(r.out, pattern, label);
  }
  for (const f of ['docker-compose.yml', 'docker-compose.qa.yml']) {
    assert.equal(/# BEGIN crewflow-db bundled switch check\n[\s\S]*?# END crewflow-db bundled switch check/.exec(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))?.[0], m[0], f);
  }
});

test('DENIAL 3.2 b: the rendered db carries CREWFLOW_BUNDLED_DB like its replicas, and its entrypoint refuses 0 first', { skip }, () => {
  assertRefused(problemsAfter((s) => { delete s.db.environment.CREWFLOW_BUNDLED_DB; }), /db: CREWFLOW_BUNDLED_DB is not set/);
  assertRefused(problemsAfter((s) => { s.db.environment.CREWFLOW_BUNDLED_DB = '0'; }), /db: CREWFLOW_BUNDLED_DB renders 0 but deploy\.replicas is 1/);
  const noGuard = /does not refuse CREWFLOW_BUNDLED_DB other than 1 \(exit 64\) first/;
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((x) => x.replace(/ *# BEGIN crewflow-db bundled switch check[\s\S]*?# END crewflow-db bundled switch check\n/, '')); }), noGuard);
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((x) => x.replace('!= 1 ]; then', '= 0 ]; then')); }), noGuard);
  assertRefused(problemsAfter((s) => { s.db.entrypoint = s.db.entrypoint.map((x) => x.replace(/(REFUSED - CREWFLOW_BUNDLED_DB is not 1[^\n]*\n\s*)exit 64/, (_m, keep) => `${keep}exit 0`)); }), noGuard);
  // Moved after the password check: refused.
  assertRefused(
    problemsAfter((s) => {
      s.db.entrypoint = s.db.entrypoint.map((x) => {
        const g = x.match(/ *# BEGIN crewflow-db bundled switch check[\s\S]*?# END crewflow-db bundled switch check\n/);
        if (!g) return x;
        const without = x.replace(g[0], '');
        const end = '# END crewflow-db password check\n';
        assert.ok(without.includes(end), 'the password check is in the rendered entrypoint');
        const at = without.indexOf(end) + end.length;
        return without.slice(0, at) + g[0] + without.slice(at);
      });
    }),
    noGuard,
  );
});

test('dbSettingsProblems (H250): the shared rule of the compose.env lint, the DigitalOcean lint and the --environment preflight', () => {
  const r = gate.dbSettingsProblems;
  const secret = { appSecret: APP_SECRET_OK };
  assert.deepEqual(r({ bundled: '1', passwordSet: true, ...secret }), []);
  assert.deepEqual(r({ bundled: '0', url: ADMIN_OK, ...secret }), []);
  // `appUrl` is the same input (the former name of the one URL).
  assert.deepEqual(r({ bundled: '0', appUrl: ADMIN_OK, ...secret }), []);
  assertRefused(r({ bundled: '1', ...secret }), /^PG_DATABASE_PASSWORD: required for the bundled database/);
  assertRefused(r({ bundled: '1', passwordSet: true, url: ADMIN_OK, ...secret }), /^PG_DATABASE_URL: remove it with the bundled database/);
  assertRefused(r({ bundled: '0', ...secret }), /^CREWFLOW_BUNDLED_DB: 0 \(no bundled db\) needs your own database's ADMIN URL/);
  assertRefused(r({ bundled: '0', url: ADMIN_OK, passwordSet: true, ...secret }), /PG_DATABASE_PASSWORD: remove it with CREWFLOW_BUNDLED_DB=0/);
  assertRefused(r({ bundled: '0', url: URL_OK, ...secret }), /^PG_DATABASE_URL: logs in as crewflow_owner/);
  assertRefused(r({ bundled: '0', url: ADMIN_OK.replace('db.internal.example', 'DB') , ...secret }), /names the bundled host db/);
  // Review of PR #230, I-4: an encoded login is decoded first; a login in a query parameter is refused.
  assertRefused(r({ bundled: '0', url: URL_OK.replace('crewflow_owner', 'crewflow%5Fowner'), ...secret }), /^PG_DATABASE_URL: logs in as crewflow_owner/);
  for (const param of ['user=crewflow_owner', 'user=postgres', 'password=x', 'host=elsewhere', 'hostaddr=10.0.0.1', 'dbname=other']) {
    assertRefused(r({ bundled: '0', url: `${ADMIN_OK}&${param}`, ...secret }), new RegExp(`^PG_DATABASE_URL: has a \\?${param.split('=')[0]}= query parameter`));
  }
  // A <placeholder> URL or secret is not parsed in template mode.
  assert.deepEqual(r({ bundled: '0', url: 'postgresql://doadmin:<pw>@<host>:25060/crewflow?sslmode=verify-full', appSecret: '<app-secret>', template: true }), []);
  // Never a value in a message.
  for (const msg of r({ bundled: '0', url: 'postgresql://crewflow_owner:Kq7-leak@h:5432/d', appSecret: 'Kq7-leak' })) assert.ok(!msg.includes('Kq7-leak'), msg);
});

test('H250: PG_ADMIN_DIRECT_URL and PG_DATABASE_HOST / PORT / NAME are retired: refused in every env file; rab-api / rab-worker may only pin PG_ADMIN_DIRECT_URL to ""', () => {
  for (const kind of ['compose', 'database', 'runtime']) {
    const base = kind === 'compose' ? `${COMPOSE_OK}\n` : kind === 'database' ? `${DATABASE_OK}\n` : 'CREWFLOW_AUDIT_SINK=stdout\n';
    assertRefused(lintEnvText(kind, `${base}PG_ADMIN_DIRECT_URL=${ADMIN_OK}`), /^PG_ADMIN_DIRECT_URL: retired \(H250/);
    for (const key of ['PG_DATABASE_HOST', 'PG_DATABASE_PORT', 'PG_DATABASE_NAME']) assertRefused(lintEnvText(kind, `${base}${key}=x`), new RegExp(`^${key}: retired \\(H250`));
  }
  // Security review F2 of #259: rab-api / rab-worker may only PIN it to "" (like PG_ADMIN_URL); any value, or any other
  // service, is refused.
  assert.ok(!lintComposeText('x.yml', 'services:\n  rab-api:\n    environment:\n      PG_ADMIN_DIRECT_URL: ""\n').some((p) => /PG_ADMIN_DIRECT_URL/.test(p)));
  assertRefused(lintComposeText('x.yml', 'services:\n  rab-api:\n    environment:\n      PG_ADMIN_DIRECT_URL: ${PG_ADMIN_DIRECT_URL:-}\n'), /PG_ADMIN_DIRECT_URL in service rab-api/);
  assertRefused(lintComposeText('x.yml', 'services:\n  other:\n    environment:\n      PG_ADMIN_DIRECT_URL: ""\n'), /PG_ADMIN_DIRECT_URL in service other/);
  assertRefused(lintComposeText('x.yml', 'services:\n  db-setup:\n    environment:\n      PG_ADMIN_DIRECT_URL: ""\n'), /PG_ADMIN_DIRECT_URL in service db-setup/);
  // The committed deploy files pin PG_DATABASE_URL and PG_ADMIN_URL to "" on rab-api and rab-worker.
  for (const file of ['docker-compose.production.yml', 'docker-compose.external-db.yml', 'docker-compose.image.yml']) {
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.ok((text.match(/^ {6}PG_ADMIN_URL: ""$/gm) ?? []).length >= 2, `${file}: PG_ADMIN_URL pinned on rab-api and rab-worker`);
    assert.ok((text.match(/^ {2,6}PG_DATABASE_URL: ""$/gm) ?? []).length >= 1, `${file}: PG_DATABASE_URL pinned ""`);
  }
});

test('owner rule 2026-11-19: one sslmode rule for every database URL (PG_DATABASE_URL, PG_DATABASE_SESSION_URL)', () => {
  assert.deepEqual([...gate.ACCEPTED_SSLMODES], ['require', 'verify-ca', 'verify-full']);
  for (const key of ['PG_DATABASE_URL', 'PG_DATABASE_SESSION_URL']) {
    for (const mode of ['require', 'verify-ca', 'verify-full']) assert.equal(gate.sslmodeProblem(key, new URL(URL_OK.replace('verify-full', mode))), null);
    for (const mode of ['disable', 'allow', 'prefer', 'no-verify']) assert.match(gate.sslmodeProblem(key, new URL(URL_OK.replace('verify-full', mode))), new RegExp(`^${key}: sslmode must be`));
    assert.match(gate.sslmodeProblem(key, new URL(URL_OK.replace('?sslmode=verify-full', ''))), /sslmode must be/);
    // channel_binding: the runtime parser's three values only (pg-url-policy.ts).
    for (const cb of ['require', 'prefer', 'disable']) assert.equal(gate.sslmodeProblem(key, new URL(`${URL_OK}&channel_binding=${cb}`)), null);
    for (const cb of ['', 'required', 'on', 'REQUIRE']) assert.equal(gate.sslmodeProblem(key, new URL(`${URL_OK}&channel_binding=${cb}`)), `${key}: channel_binding must be require, prefer or disable (value not shown)`);
  }
  // #257: an operator's admin URL at sslmode=require passes the env-file lint and the deployed-model rule.
  const requireAdmin = ADMIN_OK.replace('verify-full', 'require');
  assert.deepEqual(gate.dbSettingsProblems({ bundled: '0', url: requireAdmin, appSecret: APP_SECRET_OK }), []);
  assert.deepEqual(lintEnvText('compose', `${OWN}\nPG_DATABASE_URL=${requireAdmin}`), []);
});

test('first platform admin (#264 I1, retired by owner H66/H90 (a)): deploy compose files carry NO BOOTSTRAP_ADMIN_* key on any service', () => {
  const lint = gate.bootstrapAdminComposeTextProblems;
  const pass = (key) => `      ${key}: \${${key}:-}`;
  const doc = (apiLines, workerLines = []) =>
    ['services:', '  rab-api:', '    environment:', ...apiLines, '  rab-worker:', '    environment:', '      APP_SECRET: x', ...workerLines, 'volumes: {}'].join('\n');
  assert.deepEqual(lint('t', doc([])), []);
  assert.deepEqual(lint('t', doc(['      # BOOTSTRAP_ADMIN_EMAIL: ${BOOTSTRAP_ADMIN_EMAIL:-}'])), []); // comments are ignored
  for (const key of gate.RETIRED_BOOTSTRAP_ADMIN_KEYS) {
    assertRefused(lint('t', doc([pass(key)])), new RegExp(`service rab-api sets ${key} \\(retired: nothing reads it`));
    assertRefused(lint('t', doc([], [pass(key)])), new RegExp(`service rab-worker sets ${key} \\(retired`));
  }
  assertRefused(lint('t', doc(['      BOOTSTRAP_ADMIN_EMAIL: admin@example.test'])), /sets BOOTSTRAP_ADMIN_EMAIL \(retired/);
  assertRefused(lint('t', doc([pass('BOOTSTRAP_ADMIN_PASSWORD')])), /sets BOOTSTRAP_ADMIN_PASSWORD \(a bootstrap password/);
  assertRefused(lint('t', doc(['      - BOOTSTRAP_ADMIN_ROLE=x'])), /sets BOOTSTRAP_ADMIN_ROLE \(an unknown bootstrap-admin input/);
  // The committed deploy files themselves.
  for (const file of [gate.FILES.image, gate.PRODUCTION_FILE]) {
    assert.deepEqual(lint(path.basename(file), fs.readFileSync(file, 'utf8')), [], file);
  }
});

test('H250: CREWFLOW_ROTATE_APP_PASSWORD is retired (the derived password is reset whenever it does not log in): refused in every env file and every compose file', () => {
  assert.equal(gate.ROTATE_KEY, 'CREWFLOW_ROTATE_APP_PASSWORD');
  for (const kind of ['compose', 'database', 'runtime']) {
    const base = kind === 'compose' ? `${COMPOSE_OK}\n` : kind === 'database' ? `${DATABASE_OK}\n` : 'CREWFLOW_AUDIT_SINK=stdout\n';
    for (const v of ['1', '']) assertRefused(lintEnvText(kind, `${base}CREWFLOW_ROTATE_APP_PASSWORD=${v}`), /^CREWFLOW_ROTATE_APP_PASSWORD: retired \(H250/);
  }
  const line = 'CREWFLOW_ROTATE_APP_PASSWORD: ${CREWFLOW_ROTATE_APP_PASSWORD:-}';
  for (const svc of ['db-setup', 'rab-api', 'rab-worker', 'server', 'worker', 'other']) {
    assertRefused(lintComposeText('x.yml', `services:\n  ${svc}:\n    environment:\n      ${line}\n`), new RegExp(`CREWFLOW_ROTATE_APP_PASSWORD in service ${svc} \\(retired \\(H250`));
  }
  for (const file of ['docker-compose.production.yml', 'docker-compose.external-db.yml', 'docker-compose.image.yml']) {
    const code = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.doesNotMatch(code, /CREWFLOW_ROTATE_APP_PASSWORD/, file);
  }
});

// Owner rules R.1 (2026-12-26) retired owner decision 2: two-factor is optional for everyone, platform admins included, and
// the server no longer reads AUTH_MFA_ENFORCE_*, AUTH_MFA_PLATFORM_ADMIN_OVERRIDE_UNSAFE or AUTH_MFA_MOBILE_POLICY (PR 7).
// The gate's decision-2 rule is gone with it (PR 7b, owner H102). This pins the committed state: no deploy file passes a
// retired name, the runtime template sets none, and a runtime.env without them is not refused.
const RETIRED_MFA_SETTINGS = ['AUTH_MFA_ENFORCE_PLATFORM_ADMIN', 'AUTH_MFA_ENFORCE_ORGANISATION_OWNER', 'AUTH_MFA_ENFORCE_INITIAL_MANAGER',
  'AUTH_MFA_ENFORCE_OTHER_WEB_USERS', 'AUTH_MFA_PLATFORM_ADMIN_OVERRIDE_UNSAFE', 'AUTH_MFA_MOBILE_POLICY'];
test('R.1: no deploy file passes a retired second-factor setting, and runtime.env needs none', () => {
  for (const rel of ['docker-compose.production.yml', 'docker-compose.external-db.yml', 'docker-compose.image.yml']) {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    for (const key of RETIRED_MFA_SETTINGS) assert.ok(!new RegExp(`^\\s*-?\\s*["']?${key}\\b`, 'm').test(text), `${rel}: ${key}`);
  }
  for (const kind of Object.keys(gate.TEMPLATES)) {
    const text = fs.readFileSync(gate.TEMPLATES[kind], 'utf8');
    for (const key of RETIRED_MFA_SETTINGS) assert.ok(!new RegExp(`^${key}=`, 'm').test(text), `${kind} template: ${key}`);
  }
  assert.deepEqual(lintEnvText('runtime', 'CREWFLOW_AUDIT_SINK=stdout').filter((m) => /AUTH_MFA/.test(m)), []);
  assert.deepEqual(lintEnvText('runtime', fs.readFileSync(gate.TEMPLATES.runtime, 'utf8'), { template: true }).filter((m) => /AUTH_MFA/.test(m)), []);
  // The enrolment switch stays a strict switch (X3.1).
  assertRefused(lintEnvText('runtime', 'CREWFLOW_AUDIT_SINK=stdout\nAUTH_MFA_ENROLMENT_ENABLED=yes'), /AUTH_MFA_ENROLMENT_ENABLED: must be exactly true or false/);
});
