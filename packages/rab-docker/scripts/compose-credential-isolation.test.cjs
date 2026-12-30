'use strict';
/**
 * X1.9 (S10 / DEAD-08): compose-credential-isolation.cjs fails closed when its YAML parser is unavailable, instead of
 * skipping the env_file checks with a note and exiting 0.
 *
 *   node --test packages/rab-docker/scripts/compose-credential-isolation.test.cjs
 *
 * No docker needed: the parser check runs (and refuses) before docker compose is called; the positive cases parse the
 * committed compose files directly.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const isolation = require('./compose-credential-isolation.cjs');

const REPO = path.resolve(__dirname, '../../..');

function captureOutput(fn) {
  const lines = [];
  const original = { log: console.log, error: console.error };
  console.log = (...args) => lines.push(args.join(' '));
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { result: fn(), lines };
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
}

const throwingRequire = () => {
  throw Object.assign(new Error("Cannot find module 'yaml'"), { code: 'MODULE_NOT_FOUND' });
};

test('parser unavailable (the module cannot be loaded): a FAILED check and exit 1, never a skip', () => {
  const dockerCalls = [];
  const recordingExec = (...args) => {
    dockerCalls.push(args);
    throw new Error('docker must not be called when the parser is missing');
  };
  const { result, lines } = captureOutput(() =>
    isolation.main({ loadYaml: () => isolation.loadYamlParser(throwingRequire), execFileSync: recordingExec }),
  );
  assert.equal(result, 1);
  assert.ok(lines.some((l) => /^\[compose-isolation\] FAIL the yaml parser/.test(l)), 'the parser failure is reported as a FAIL');
  assert.ok(lines.some((l) => /1 check\(s\) failed/.test(l)), 'the summary counts the failure');
  assert.ok(!lines.some((l) => /not checked|note |all checks passed/.test(l)), 'no "skipped" note and no pass summary');
  assert.equal(dockerCalls.length, 0, 'refuses before docker is consulted (no docker call at all)');
});

test('parser present but broken (no parse function): also a failure', () => {
  assert.equal(isolation.loadYamlParser(() => ({})), null);
  const { result } = captureOutput(() => isolation.main({ loadYaml: () => isolation.loadYamlParser(() => ({ notParse: true })) }));
  assert.equal(result, 1);
});

test('the declared yaml devDependency loads from the repository root, with the exact version the root package.json pins', () => {
  const YAML = isolation.loadYamlParser();
  assert.ok(YAML && typeof YAML.parse === 'function', 'yaml resolves from the repository root');
  const root = require(path.join(REPO, 'package.json'));
  assert.match(root.devDependencies?.yaml ?? '', /^\d+\.\d+\.\d+$/, 'root devDependencies.yaml is declared with an exact version');
  const installed = require(require.resolve('yaml/package.json', { paths: [REPO] })).version;
  assert.equal(installed, root.devDependencies.yaml);
});

test('with the real parser, the env_file names are read from the committed compose files (the checks have input)', () => {
  const YAML = isolation.loadYamlParser();
  const names = (files, re) => (files ?? []).some((f) => re.test(f));
  const MIGRATE = /(^|\/)\.env\.migrate$/;
  const OPS = /(^|\/)\.env\.ops$/;
  for (const rel of ['packages/rab-docker/docker-compose.production.yml', 'packages/rab-docker/docker-compose.local-build.yml']) {
    const raw = isolation.rawEnvFiles(rel, YAML);
    // rab-ops removal (PR 2): the operations container is gone and nothing names .env.ops.
    assert.ok(!('rab-ops' in raw), `${rel}: has no rab-ops service`);
    assert.ok(Object.values(raw).every((files) => !names(files, OPS)), `${rel}: nothing names .env.ops`);
    for (const runtime of ['rab-api', 'rab-worker']) {
      assert.ok(runtime in raw, `${rel}: ${runtime} is parsed`);
      assert.ok(!names(raw[runtime], MIGRATE) && !names(raw[runtime], OPS), `${rel}: ${runtime} names neither`);
    }
    assert.ok(Object.values(raw).every((files) => !names(files, MIGRATE)), `${rel}: nothing names .env.migrate (O3)`);
  }
  // Part F2 (X2.3): dev and QA are on Part A's setup (bundled db + db-setup, the API migrates on start): no migrate service.
  for (const rel of ['packages/rab-docker/docker-compose.yml', 'packages/rab-docker/docker-compose.qa.yml']) {
    const raw = isolation.rawEnvFiles(rel, YAML);
    assert.ok(!('migrate' in raw), `${rel}: has no migrate service`);
    for (const svc of ['db', 'db-setup']) assert.ok(svc in raw, `${rel}: ${svc} is parsed`);
    assert.ok(Object.values(raw).every((files) => !names(files, MIGRATE) && !names(files, OPS)), `${rel}: nothing names .env.migrate or .env.ops`);
    for (const runtime of ['server', 'worker']) assert.ok(runtime in raw, `${rel}: ${runtime} is parsed`);
  }
});

// ---- The database-setup contract (dbSetupContractChecks; owner decision 2026-11-18, Twenty's way) and the bundled-db
// parity (bundledDbParityChecks).
const failedLabels = (checks) => checks.filter(([ok]) => !ok).map(([, label]) => label);
const refusedBy = (checks, re) => {
  const f = failedLabels(checks);
  assert.ok(f.some((l) => re.test(l)), `expected a failed check matching ${re}; failed: ${JSON.stringify(f)}`);
};
const vol = (source, target, readOnly) => ({ type: 'volume', source, target, ...(readOnly ? { read_only: true } : {}) });
const OWNER_URL = 'postgresql://crewflow_owner:apppw@db:5432/crewflow?sslmode=verify-full'; // gitleaks:allow (test fixture)
const partA = () => ({
  db: { image: 'postgres@sha256:x', environment: { POSTGRES_PASSWORD: 'p' } },
  'db-setup': {
    image: 'app@sha256:1',
    entrypoint: ['./db-setup.sh'],
    restart: 'no',
    user: '1000:1000',
    read_only: true,
    environment: { PG_ADMIN_URL: 'postgresql://postgres:p@db:5432/crewflow?sslmode=verify-full', PG_DATABASE_URL: OWNER_URL, NODE_ENV: 'development' },
    volumes: [vol('crewflow-db-ca', '/run/crewflow/db-ca', true)],
    depends_on: { db: { condition: 'service_healthy' } },
  },
  server: {
    image: 'app@sha256:1',
    entrypoint: ['./api-prestart.sh'],
    environment: { PG_DATABASE_URL: OWNER_URL, PG_ADMIN_URL: '', NODE_ENV: 'development' },
    volumes: [vol('crewflow-db-ca', '/run/crewflow/db-ca', true)],
    depends_on: { 'db-setup': { condition: 'service_completed_successfully' } },
  },
  worker: {
    image: 'app@sha256:1',
    entrypoint: ['./worker-start.sh'],
    environment: { PG_DATABASE_URL: OWNER_URL, PG_ADMIN_URL: '' },
    volumes: [vol('crewflow-db-ca', '/run/crewflow/db-ca', true)],
  },
});
const RUNTIME = ['server', 'worker'];

test('Part F2: the Part A contract shape passes every dbSetupContractChecks check', () => {
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME)), []);
});

test('DENIAL 3.4 (external-db): with no bundled db, a service that still mounts the db CA directory fails', () => {
  // The standalone external-db file has no crewflow-db-ca volume; nothing may mount anything at /run/crewflow/db-ca there.
  const strip = (svcs) => {
    for (const k of ['db-setup', 'server', 'worker']) svcs[k].volumes = [];
    delete svcs.db;
    return svcs;
  };
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', strip(partA()), RUNTIME, { bundledCa: false })), []);
  for (const k of ['db-setup', 'server', 'worker']) {
    const s = strip(partA());
    s[k].volumes = [vol('crewflow-db-ca', '/run/crewflow/db-ca', true)];
    refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME, { bundledCa: false }), new RegExp(`${k} mounts no bundled db CA`));
  }
  // The bundled files keep the old rule: no CA mount there fails.
  refusedBy(isolation.dbSetupContractChecks('f.yml', strip(partA()), RUNTIME), /mounts the db CA read-only/);
  // db-harden, when present, follows the same rule.
  const h = strip(partA());
  h['db-harden'] = { ...h['db-setup'], entrypoint: ['./db-setup.sh', 'harden'], depends_on: undefined, volumes: [vol('crewflow-db-ca', '/run/crewflow/db-ca', true)] };
  refusedBy(isolation.dbHardenContractChecks('f.yml', h, 'server', { bundledCa: false }), /db-harden mounts no bundled db CA/);
});

test('DENIAL (Part F2): a missing db-setup, or one that is not the one-shot ./db-setup.sh shape, fails', () => {
  const none = partA();
  delete none['db-setup'];
  refusedBy(isolation.dbSetupContractChecks('f.yml', none, RUNTIME), /has the one-shot db-setup service/);
  const cases = [
    [(s) => { s['db-setup'].entrypoint = ['node', 'x.js']; }, /db-setup runs exactly \.\/db-setup\.sh or exactly the wait-for-db wrapper/],
    [(s) => { s['db-setup'].command = ['sh']; }, /db-setup runs exactly \.\/db-setup\.sh or exactly the wait-for-db wrapper/],
    [(s) => { s['db-setup'].entrypoint = ['/bin/sh', '-c', 'exec ./db-setup.sh', 'db-setup']; }, /db-setup runs exactly \.\/db-setup\.sh or exactly the wait-for-db wrapper/],
    [(s) => { s['db-setup'].restart = 'unless-stopped'; }, /db-setup restart is "no"/],
    [(s) => { s['db-setup'].ports = [{ target: 5432 }]; }, /db-setup publishes no port/],
    [(s) => { delete s['db-setup'].depends_on; }, /db-setup waits for the database itself .* or starts after a healthy db \(db-setup: depends_on must be exactly a healthy db/],
    [(s) => { s['db-setup'].volumes[0].read_only = false; }, /db-setup mounts the db CA read-only/],
    [(s) => { s['db-setup'].volumes = []; }, /db-setup mounts the db CA read-only/],
    // Owner decision 2026-11-18: db-setup's PG_DATABASE_URL is always the crewflow_owner URL (never an admin URL, never empty).
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = 'postgresql://postgres:p@db:5432/crewflow?sslmode=verify-full'; }, /db-setup's PG_DATABASE_URL is a crewflow_owner URL/],
    [(s) => { delete s['db-setup'].environment.PG_DATABASE_URL; }, /db-setup's PG_DATABASE_URL is a crewflow_owner URL/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = 'postgresql://crewflow_owner:@db:5432/crewflow?sslmode=verify-full'; }, /db-setup's PG_DATABASE_URL is a crewflow_owner URL with a password/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = 'postgresql://crewflow_owner:x@db:5432/crewflow?sslmode=require'; }, /sslmode=verify-full/],
    [(s) => { s['db-setup'].environment.APP_SECRET = ''; }, /db-setup has no APP_SECRET/],
    [(s) => { s['db-setup'].user = '0:0'; }, /db-setup runs as 1000:1000/],
  ];
  for (const [edit, re] of cases) {
    const s = partA();
    edit(s);
    refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME), re);
  }
});

// Owner instruction 2026-11-18 (Twenty's Helm wait-for-db): the wrapper form, with no depends_on; required in production.
test('db-setup wait-for-db: the wrapper with no depends_on passes; with depends_on, a stale block, or a db edge on the API it fails', () => {
  const wait = require('./db-setup-wait.cjs');
  const wrapped = () => {
    const s = partA();
    s['db-setup'].entrypoint = ['/bin/sh', '-c', wait.waitWrapperScript().split('$').join('$$'), 'db-setup'];
    s['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS = wait.WAIT_SECONDS_DEFAULT;
    delete s['db-setup'].depends_on;
    return s;
  };
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', wrapped(), RUNTIME)), []);
  // Production must use the wrapper; the plain start is refused there.
  refusedBy(isolation.dbSetupContractChecks(isolation.PRODUCTION_FILE, partA(), RUNTIME), /must start through the wait-for-db wrapper/);
  for (const [edit, re] of [
    [(s) => { s['db-setup'].depends_on = { db: { condition: 'service_healthy' } }; }, /db-setup: has depends_on \(db\)/],
    [(s) => { s['db-setup'].entrypoint[2] = s['db-setup'].entrypoint[2].replace('"57P03"', '"00000"'); }, /db-setup runs exactly \.\/db-setup\.sh or exactly the wait-for-db wrapper/],
    [(s) => { s['db-setup'].entrypoint[2] = s['db-setup'].entrypoint[2].replace('exec ./db-setup.sh', 'exec ./db-setup.sh; true'); }, /db-setup runs exactly/],
    [(s) => { s['rab-api'] = { depends_on: { db: { condition: 'service_healthy' } } }; }, /rab-api: depends on db/],
    [(s) => { delete s['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS; }, /CREWFLOW_DB_WAIT_SECONDS is missing/],
    // Security review L3: as Compose text every `$` of the wrapper is doubled; a single `$` (which Compose would interpolate)
    // is refused even though its unescaped text equals the block.
    [(s) => { s['db-setup'].entrypoint[2] = wait.waitWrapperScript(); }, /db-setup runs exactly \.\/db-setup\.sh or exactly the wait-for-db wrapper/],
    [(s) => { s['db-setup'].entrypoint[2] = s['db-setup'].entrypoint[2].replace('$$', '$'); }, /db-setup runs exactly/],
    [(s) => { s['db-setup'].entrypoint[2] = s['db-setup'].entrypoint[2].replace('$$', () => '$$$'); }, /db-setup runs exactly/],
  ]) {
    const s = wrapped();
    edit(s);
    refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME), re);
  }
});

test('DENIAL (owner decision 2026-11-18): an app service whose PG_DATABASE_URL is not db-setup\'s, a second database URL, an admin URL, the wrong PID 1, compose init or no read-only CA fails', () => {
  for (const name of RUNTIME) {
    for (const [edit, re] of [
      [(s) => { s[name].environment.PG_DATABASE_URL = 'postgres://crewflow_owner:x@db:5432/crewflow'; }, new RegExp(`${name}'s PG_DATABASE_URL is exactly db-setup's`)],
      [(s) => { s[name].environment.PG_DATABASE_URL = ''; }, new RegExp(`${name}'s PG_DATABASE_URL is exactly db-setup's`)],
      [(s) => { delete s[name].environment.PG_DATABASE_URL; }, new RegExp(`${name}'s PG_DATABASE_URL is exactly db-setup's`)],
      [(s) => { s[name].environment.SOME_URL = 'postgresql://u:p@db/x'; }, new RegExp(`${name} carries no other database URL in any variable \\(found in SOME_URL\\)`)],
      [(s) => { s[name].environment.PG_ADMIN_URL = 'postgresql://postgres:p@db:5432/crewflow'; }, new RegExp(`${name} pins PG_ADMIN_URL to ""`)],
      [(s) => { s[name].environment.PG_ADMIN_URL = 'postgresql://postgres:p@db:5432/crewflow'; }, /only db-setup \/ db-harden have a PG_ADMIN_URL value \(found on/],
      [(s) => { delete s[name].environment.PG_ADMIN_URL; }, new RegExp(`${name} pins PG_ADMIN_URL to ""`)],
      [(s) => { s[name].entrypoint = ['/sbin/tini', '--']; s[name].command = ['node', 'main.js']; }, new RegExp(`${name} runs \\./(api-prestart|worker-start)\\.sh as PID 1`)],
      [(s) => { s[name].init = true; }, new RegExp(`${name} has no compose init`)],
      [(s) => { s[name].volumes = s[name].volumes.map((v) => ({ ...v, read_only: false })); }, new RegExp(`${name} mounts the db CA read-only`)],
      [(s) => { s[name].volumes = []; }, new RegExp(`${name} mounts the db CA read-only`)],
    ]) {
      const s = partA();
      edit(s);
      const checks = isolation.dbSetupContractChecks('f.yml', s, RUNTIME);
      refusedBy(checks, re);
      const labels = JSON.stringify(failedLabels(checks));
      assert.ok(!labels.includes('crewflow_owner:x') && !labels.includes('apppw') && !labels.includes('postgres:p'), 'a failed-check label never prints a value');
    }
  }
  const s = partA();
  delete s.server.depends_on;
  refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME), /server starts only after db-setup completed successfully/);
  // Another service (not db-setup) with an admin URL value.
  const a = partA();
  a.front = { environment: { PG_ADMIN_URL: 'postgresql://postgres:p@db:5432/crewflow' } };
  refusedBy(isolation.dbSetupContractChecks('f.yml', a, RUNTIME), /only db-setup \/ db-harden have a PG_ADMIN_URL value \(found on front\)/);
});

// ---- db-harden (owner decision 2026-11-18, security review of PR #246, M1): the one-shot CREATEROLE hardening.
const withHarden = () => {
  const s = partA();
  const setup = s['db-setup'];
  s['db-harden'] = {
    image: setup.image,
    entrypoint: ['./db-setup.sh', 'harden'],
    restart: 'no',
    user: '1000:1000',
    read_only: true,
    environment: { PG_ADMIN_URL: setup.environment.PG_ADMIN_URL, PG_DATABASE_URL: setup.environment.PG_DATABASE_URL, CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: '1200' },
    volumes: [vol('crewflow-db-ca', '/run/crewflow/db-ca', true)],
  };
  return s;
};

test('M1: db-harden with db-setup\'s settings and no depends_on passes; it is required only where asked (production)', () => {
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', withHarden(), RUNTIME, { requireHarden: true })), []);
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME)), []);
  refusedBy(isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME, { requireHarden: true }), /has the one-shot db-harden service/);
  assert.deepEqual(isolation.ADMIN_SERVICES, ['db-setup', 'db-harden']);
});

test('DENIAL M1: db-harden with any depends_on, another entrypoint or image, other database settings, APP_SECRET; or anything waiting for it', () => {
  for (const [edit, re] of [
    [(s) => { s['db-harden'].depends_on = { db: { condition: 'service_healthy' } }; }, /db-harden has no depends_on/],
    [(s) => { s['db-harden'].entrypoint = ['./db-setup.sh']; }, /db-harden runs exactly \.\/db-setup\.sh harden/],
    [(s) => { s['db-harden'].command = ['harden']; }, /db-harden runs exactly \.\/db-setup\.sh harden/],
    [(s) => { s['db-harden'].image = 'app@sha256:2'; }, /db-harden runs db-setup's image/],
    [(s) => { s['db-harden'].restart = 'on-failure'; }, /db-harden restart is "no"/],
    [(s) => { s['db-harden'].ports = [{ target: 1 }]; }, /db-harden publishes no port/],
    [(s) => { s['db-harden'].volumes = []; }, /db-harden mounts the db CA read-only/],
    [(s) => { s['db-harden'].environment.APP_SECRET = 'x'; }, /db-harden has no APP_SECRET/],
    [(s) => { s['db-harden'].user = '0:0'; }, /db-harden runs as 1000:1000/],
    [(s) => { s['db-harden'].environment.PG_ADMIN_URL = 'postgresql://doadmin:x@elsewhere:5432/crewflow?sslmode=verify-full'; }, /db-harden's PG_ADMIN_URL is exactly db-setup's/],
    [(s) => { delete s['db-harden'].environment.PG_DATABASE_URL; }, /db-harden's PG_DATABASE_URL is exactly db-setup's/],
    [(s) => { s.server.depends_on['db-harden'] = { condition: 'service_completed_successfully' }; }, /no service depends on db-harden .*\(found on server\)/],
    [(s) => { s.worker.depends_on = ['db-harden']; }, /no service depends on db-harden .*\(found on worker\)/],
  ]) {
    const s = withHarden();
    edit(s);
    refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME, { requireHarden: true }), re);
  }
  // Only db-setup and db-harden may hold an admin URL value; the bundled passwords only in their database settings.
  const s = withHarden();
  s.server.environment.PG_ADMIN_URL = 'x';
  refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME, { requireHarden: true }), /only db-setup \/ db-harden have a PG_ADMIN_URL value \(found on server\)/);
  const W = isolation.APP_SENTINEL_PASSWORD;
  const url = `postgresql://crewflow_owner:${W}@db:5432/crewflow?sslmode=verify-full`;
  const app = { 'db-setup': { environment: { PG_DATABASE_URL: url } }, 'db-harden': { environment: { PG_DATABASE_URL: url } }, server: { environment: { PG_DATABASE_URL: url } }, worker: { environment: { PG_DATABASE_URL: url } } };
  assert.deepEqual(failedLabels(isolation.appPasswordChecks('f.yml', app, RUNTIME)), []);
  app['db-harden'].environment.OTHER = W;
  refusedBy(isolation.appPasswordChecks('f.yml', app, RUNTIME), /db-harden carries the crewflow_owner password only inside PG_DATABASE_URL .*found in OTHER/);
  const D = isolation.DB_SENTINEL_PASSWORD;
  const dbpw = { db: { environment: { POSTGRES_PASSWORD: D } }, 'db-harden': { environment: { CREWFLOW_BUNDLED_DB_ADMIN_URL: `postgresql://postgres:${D}@db:5432/crewflow` } } };
  assert.deepEqual(failedLabels(isolation.dbPasswordChecks('f.yml', dbpw)), []);
  dbpw['db-harden'].environment.OTHER = D;
  refusedBy(isolation.dbPasswordChecks('f.yml', dbpw), /db-harden carries the bundled db's password only as .*\(found in OTHER\)/);
});

test('owner decision 2026-11-18: the bundled crewflow_owner password appears only inside PG_DATABASE_URL of db-setup, the API and the Worker', () => {
  const W = isolation.APP_SENTINEL_PASSWORD;
  const url = `postgresql://crewflow_owner:${W}@db:5432/crewflow?sslmode=verify-full`;
  const ok = () => ({
    'db-setup': { environment: { PG_DATABASE_URL: url } },
    server: { environment: { PG_DATABASE_URL: url } },
    worker: { environment: { PG_DATABASE_URL: url } },
    db: { environment: { POSTGRES_PASSWORD: 'x' } },
  });
  assert.deepEqual(failedLabels(isolation.appPasswordChecks('f.yml', ok(), RUNTIME)), []);
  for (const [edit, re] of [
    [(s) => { s.server.environment.PG_DATABASE_APP_PASSWORD = W; }, /server has no crewflow_owner password variable .*\(found PG_DATABASE_APP_PASSWORD\)/],
    [(s) => { s.worker.environment.CREWFLOW_DEV_DB_APP_PASSWORD = 'x'; }, /worker has no crewflow_owner password variable/],
    [(s) => { s['db-setup'].environment.CREWFLOW_QA_DB_APP_PASSWORD = 'x'; }, /db-setup has no crewflow_owner password variable/],
    [(s) => { s.db.environment.SOME = W; }, /db carries the crewflow_owner password only inside PG_DATABASE_URL/],
    [(s) => { s.server.environment.OTHER_URL = url; }, /server carries the crewflow_owner password only inside PG_DATABASE_URL .*found in OTHER_URL/],
    [(s) => { s.worker.healthcheck = { test: ['CMD', 'psql', url] }; }, /worker carries the crewflow_owner password nowhere outside its environment/],
  ]) {
    const s = ok();
    edit(s);
    const checks = isolation.appPasswordChecks('f.yml', s, RUNTIME);
    refusedBy(checks, re);
    assert.ok(!JSON.stringify(failedLabels(checks)).includes(W), 'a label never prints the password');
  }
});

test('#506 security review L2: the production REDIS_URL password appears only in REDIS_URL of rab-redis, rab-api and rab-worker', () => {
  const R = isolation.REDIS_SENTINEL_PASSWORD;
  const url = `redis://crewflow:${R}@rab-redis:6379`;
  const ok = () => ({
    'rab-redis': { environment: { REDIS_URL: url, REDISCLI_AUTH: 'healthcheck' }, healthcheck: { test: ['CMD', 'redis-cli', '--user', 'healthcheck', 'ping'] } },
    'rab-api': { environment: { REDIS_URL: url, CREWFLOW_BUNDLED_REDIS: 'true' } },
    'rab-worker': { environment: { REDIS_URL: url, CREWFLOW_BUNDLED_REDIS: 'true' } },
    'db-setup': { environment: { PG_DATABASE_URL: 'x' } },
    'db-harden': { environment: { PG_DATABASE_URL: 'x' } },
  });
  assert.deepEqual(failedLabels(isolation.redisUrlPasswordChecks('f.yml', ok())), []);
  for (const [edit, re] of [
    // The regression the review names: REDIS_URL added to db-setup.
    [(s) => { s['db-setup'].environment.REDIS_URL = url; }, /db-setup carries the Redis password only as REDIS_URL of rab-redis, rab-api, rab-worker .*\(found in REDIS_URL\)/],
    [(s) => { s['db-harden'].environment.CACHE = url; }, /db-harden carries the Redis password only as REDIS_URL .*\(found in CACHE\)/],
    [(s) => { s['rab-api'].environment.REDIS_QUEUE_URL = url; }, /rab-api carries the Redis password only as REDIS_URL .*\(found in REDIS_QUEUE_URL\)/],
    [(s) => { s['rab-redis'].environment.REDISCLI_AUTH = R; }, /rab-redis carries the Redis password only as REDIS_URL .*\(found in REDISCLI_AUTH\)/],
    [(s) => { s['rab-redis'].healthcheck = { test: ['CMD', 'redis-cli', '-u', url, 'ping'] }; }, /rab-redis carries the Redis password nowhere outside its environment/],
    [(s) => { s['rab-worker'].labels = { url }; }, /rab-worker carries the Redis password nowhere outside its environment/],
    // Never vacuous: each of the three must actually receive it.
    [(s) => { delete s['rab-worker'].environment.REDIS_URL; }, /rab-worker receives the deploy's REDIS_URL/],
    [(s) => { s['rab-redis'].environment.REDIS_URL = 'redis://crewflow:other@rab-redis:6379'; }, /rab-redis receives the deploy's REDIS_URL/],
  ]) {
    const s = ok();
    edit(s);
    const checks = isolation.redisUrlPasswordChecks('f.yml', s);
    refusedBy(checks, re);
    assert.ok(!JSON.stringify(failedLabels(checks)).includes(R), 'a label never prints the password');
  }
});

test('owner decision 2026-11-18: the retired crewflow-db-target volume is refused in every file, as a volume or any mount at /run/crewflow/db-target', () => {
  const ok = { services: partA(), volumes: { 'crewflow-db-data': {}, 'crewflow-db-ca': {} } };
  assert.deepEqual(failedLabels(isolation.retiredTargetVolumeChecks('f.yml', ok)), []);
  for (const [edit, re] of [
    [(m) => { m.volumes['crewflow-db-target'] = {}; }, /declares no crewflow-db-target volume \(retired/],
    [(m) => { m.volumes.bk = { name: 'rab-production_crewflow-db-target', external: true }; }, /declares no crewflow-db-target volume .*found bk/],
    [(m) => { m.services.server.volumes.push(vol('crewflow-db-target', '/run/crewflow/db-target', true)); }, /no service mounts anything at \/run\/crewflow\/db-target .*server mounts crewflow-db-target/],
    [(m) => { m.services['db-setup'].volumes.push(vol('other', '/run/crewflow/db-target', false)); }, /db-setup mounts other at \/run\/crewflow\/db-target/],
    [(m) => { m.services.worker.volumes.push({ type: 'bind', source: '/srv/x', target: '/run/crewflow/db-target/owner-password', read_only: true }); }, /worker mounts \/srv\/x at \/run\/crewflow\/db-target\/owner-password/],
    [(m) => { m.services.worker.tmpfs = ['/run/crewflow/db-target:size=1m']; }, /worker has a tmpfs at \/run\/crewflow\/db-target/],
    [(m) => { m.services.front = { volumes: [vol('crewflow-db-target', '/x', true)] }; }, /front mounts crewflow-db-target at \/x/],
  ]) {
    const m = structuredClone(ok);
    edit(m);
    refusedBy(isolation.retiredTargetVolumeChecks('f.yml', m), re);
  }
});

// The rendered model shape bundledDbParityChecks compares: the db service, the crewflow-db network, the two db volumes.
const P = 'compose-isolation-check';
const dbModel = () => ({
  services: { db: { image: 'postgres@sha256:x', command: ['postgres', '-c', 'ssl=on'], user: '999:999', read_only: true } },
  networks: { 'crewflow-db': { name: `${P}_crewflow-db`, internal: true, ipam: {} } },
  volumes: Object.fromEntries(['crewflow-db-data', 'crewflow-db-ca'].map((k) => [k, { name: `${P}_${k}` }])),
});

test('DENIAL (Part F2): a dev/QA db that renders differently from production (or is missing) fails the parity check', () => {
  const prod = dbModel();
  assert.deepEqual(failedLabels(isolation.bundledDbParityChecks('dev.yml', dbModel(), prod)), []);
  for (const [edit, re] of [
    [(m) => { m.services.db.command = ['postgres']; }, /differs in command/],
    [(m) => { m.services.db.ports = [{ target: 5432 }]; }, /differs in ports/],
    [(m) => { m.services.db.read_only = false; }, /differs in read_only/],
  ]) {
    const m = dbModel();
    edit(m);
    refusedBy(isolation.bundledDbParityChecks('dev.yml', m, prod), re);
  }
  refusedBy(isolation.bundledDbParityChecks('dev.yml', { services: {} }, prod), /has a bundled db rendered like/);
  refusedBy(isolation.bundledDbParityChecks('dev.yml', dbModel(), null), /has a bundled db rendered like/);
});

test("DENIAL (security review L2-1): the crewflow-db network or a db volume that is not production's (not internal, external, custom name, missing)", () => {
  const prod = dbModel();
  for (const [edit, re] of [
    [(m) => { m.networks['crewflow-db'].internal = false; }, /crewflow-db network is production's/],
    [(m) => { m.networks['crewflow-db'] = { name: 'shared-db-net', external: true }; }, /crewflow-db network is production's/],
    [(m) => { delete m.networks['crewflow-db']; }, /crewflow-db network is production's/],
    [(m) => { m.volumes['crewflow-db-data'] = { name: 'rab_devdb_data', external: true }; }, /crewflow-db-data volume is production's/],
    [(m) => { m.volumes['crewflow-db-ca'].name = 'some-other-ca'; }, /crewflow-db-ca volume is production's/],
    [(m) => { delete m.volumes['crewflow-db-ca']; }, /crewflow-db-ca volume is production's/],
  ]) {
    const m = dbModel();
    edit(m);
    refusedBy(isolation.bundledDbParityChecks('dev.yml', m, prod), re);
  }
});

test('DENIAL (security review L2-2): only db mounts the data volume', () => {
  const ok = { ...partA(), db: { volumes: [vol('crewflow-db-data', '/var/lib/postgresql')] } };
  assert.deepEqual(failedLabels(isolation.dbVolumeMountChecks('f.yml', ok)), []);
  for (const svc of ['front', 'adminer', 'server', 'db-setup']) {
    const s = structuredClone(ok);
    s[svc] = s[svc] ?? {};
    s[svc].volumes = [...(s[svc].volumes ?? []), vol('crewflow-db-data', '/x', true)];
    refusedBy(isolation.dbVolumeMountChecks('f.yml', s), new RegExp(`${svc} mounts crewflow-db-data`));
  }
});

test('DENIAL (security review L2-3, L4; owner decision 2026-11-18): dev/QA db-setup URLs interpolating PG_ADMIN_URL / PG_DATABASE_URL or not on host db, a non-crewflow_owner PG_DATABASE_URL, server/worker not on the same pinned URL, a file interpolating production\'s passwords', () => {
  const goodAdmin = 'postgresql://postgres:${CREWFLOW_DEV_DB_PASSWORD:?hex}@db:5432/crewflow?sslmode=verify-full';
  const goodApp = 'postgresql://crewflow_owner:${CREWFLOW_DEV_DB_APP_PASSWORD:?hex}@db:5432/crewflow?sslmode=verify-full';
  const renderedAdmin = 'postgresql://postgres:x@db:5432/crewflow';
  const renderedApp = 'postgresql://crewflow_owner:y@db:5432/crewflow';
  const services = (admin = renderedAdmin, app = renderedApp) => ({ 'db-setup': { environment: { PG_ADMIN_URL: admin, PG_DATABASE_URL: app } } });
  const raw = (admin = goodAdmin, app = goodApp) => ({
    services: {
      'db-setup': { environment: { PG_ADMIN_URL: admin, PG_DATABASE_URL: app } },
      server: { environment: { PG_DATABASE_URL: goodApp } },
      worker: { environment: { PG_DATABASE_URL: goodApp } },
      db: { environment: { POSTGRES_PASSWORD: '${CREWFLOW_DEV_DB_PASSWORD:?hex}' } },
    },
  });
  const check = (svc, doc) => isolation.nonProductionDbSetupChecks('dev.yml', svc, doc, RUNTIME);
  assert.deepEqual(failedLabels(check(services(), raw())), []);
  for (const v of ['${PG_ADMIN_URL:-postgresql://postgres:x@db:5432/crewflow}', '${PG_DATABASE_URL:-postgresql://postgres:x@db:5432/crewflow}', '']) {
    refusedBy(check(services(), raw(v)), /db-setup's PG_ADMIN_URL is pinned/);
  }
  for (const v of ['${PG_DATABASE_URL:-postgresql://crewflow_owner:x@db:5432/crewflow}', '${PG_ADMIN_URL:-x}', '']) {
    refusedBy(check(services(), raw(goodAdmin, v)), /db-setup's PG_DATABASE_URL is pinned/);
  }
  for (const host of ['devdb', 'rab-devdb', 'db.example.com', '127.0.0.1']) {
    refusedBy(check(services(`postgresql://postgres:x@${host}:5432/rab`), raw()), /PG_ADMIN_URL host is exactly db/);
    refusedBy(check(services(renderedAdmin, `postgresql://crewflow_owner:y@${host}:5432/rab`), raw()), /PG_DATABASE_URL is crewflow_owner at host db/);
  }
  refusedBy(check(services('not a url'), raw()), /PG_ADMIN_URL host is exactly db/);
  refusedBy(check(services(renderedAdmin, 'postgresql://postgres:y@db:5432/crewflow'), raw()), /PG_DATABASE_URL is crewflow_owner at host db/);
  for (const name of RUNTIME) {
    for (const v of ['', '${PG_DATABASE_URL:-x}', 'postgresql://crewflow_owner:${OTHER:?x}@db:5432/crewflow?sslmode=verify-full']) {
      const doc = raw();
      doc.services[name].environment.PG_DATABASE_URL = v;
      refusedBy(check(services(), doc), new RegExp(`${name}'s committed PG_DATABASE_URL is db-setup's pinned crewflow_owner URL`));
    }
  }
  const named = raw();
  named.services.db.environment.POSTGRES_PASSWORD = '${PG_DATABASE_PASSWORD:?x}';
  refusedBy(check(services(), named), /never interpolates PG_DATABASE_PASSWORD/);
  const namedApp = raw(goodAdmin, 'postgresql://crewflow_owner:${PG_DATABASE_APP_PASSWORD:?x}@db:5432/crewflow');
  refusedBy(check(services(), namedApp), /never interpolates PG_DATABASE_APP_PASSWORD/);
});

test("DENIAL (security review L2-4): the committed db text must equal production's (after $$ -> $ and the password variable)", () => {
  const prod = [
    'services:',
    '  db:',
    '    entrypoint:',
    '      - |',
    '        if [ "$$(id -u)" = 0 ]; then chown x; fi',
    '        exec docker-entrypoint.sh "$$@"',
    '    environment:',
    '      POSTGRES_PASSWORD: ${PG_DATABASE_PASSWORD:?required}',
    '',
    '  rab-redis:',
    '    image: r',
  ].join('\n');
  const dev = prod.replace('${PG_DATABASE_PASSWORD:?required}', '${CREWFLOW_DEV_DB_PASSWORD:?set it, hex only}').replace('  rab-redis:', '  redis:');
  assert.deepEqual(failedLabels(isolation.rawDbTextParityChecks('dev.yml', dev, prod)), []);
  // $$ and $ are the same text after compose's escaping: both spellings compare equal.
  assert.deepEqual(failedLabels(isolation.rawDbTextParityChecks('dev.yml', dev.split('$$').join('$'), prod)), []);
  refusedBy(isolation.rawDbTextParityChecks('dev.yml', dev.replace('exec docker-entrypoint.sh', 'exec postgres'), prod), /word for word/);
  refusedBy(isolation.rawDbTextParityChecks('dev.yml', dev.replace('    environment:', '    ports: ["5432:5432"]\n    environment:'), prod), /word for word/);
  refusedBy(isolation.rawDbTextParityChecks('dev.yml', 'services:\n  redis: {}\n', prod), /word for word/);
});

test('DENIAL (security review M1): a db entrypoint without the one-server lock, or taking it too late, fails', () => {
  const lock = ['exec 8>/var/lib/postgresql/.crewflow-server.lock', "flock -n 8 || { echo 'crewflow-db: another server already holds this data volume - refusing' >&2; exit 1; }"];
  const rest = ['openssl req -x509', "printf 'local all all scram-sha-256' > f", 'exec docker-entrypoint.sh "$@"'];
  const model = (lines) => ({ db: { entrypoint: ['/bin/sh', '-c', ['set -eu', 'chmod 0755 /var/lib/postgresql', ...lines].join('\n'), 'crewflow-db'] } });
  assert.deepEqual(failedLabels(isolation.dbServerLockChecks('f.yml', model([...lock, ...rest]))), []);
  refusedBy(isolation.dbServerLockChecks('f.yml', model(rest)), /one-server lock/);
  refusedBy(isolation.dbServerLockChecks('f.yml', model([lock[0], ...rest])), /one-server lock/);
  refusedBy(isolation.dbServerLockChecks('f.yml', model([...rest.slice(0, 2), ...lock, rest[2]])), /one-server lock/);
  refusedBy(isolation.dbServerLockChecks('f.yml', model([lock[0], 'flock 8', ...rest])), /one-server lock/);
  refusedBy(isolation.dbServerLockChecks('f.yml', {}), /one-server lock/);
});

// ---- Owner decision 2026-11-14 (#136 b): the dev db DATA volume is external (survives `down -v`), nothing else is.
const DEV_EXT = { 'crewflow-db-data': 'crewflow_dev_db_data' };
const devModel = () => {
  const m = dbModel();
  m.volumes['crewflow-db-data'] = { name: 'crewflow_dev_db_data', external: true };
  return m;
};

test('#136 b: the dev data volume, external with exactly crewflow_dev_db_data, passes; the gate names exactly that', () => {
  assert.equal(isolation.DEV_DB_DATA_VOLUME, 'crewflow_dev_db_data');
  assert.deepEqual(isolation.EXTERNAL_DB_VOLUMES, { 'packages/rab-docker/docker-compose.yml': DEV_EXT });
  assert.deepEqual(failedLabels(isolation.bundledDbParityChecks('dev.yml', devModel(), dbModel(), DEV_EXT)), []);
});

test('DENIAL (#136 b): the dev data volume project-scoped, external under another name (rab_devdb_data included), or with extra keys', () => {
  const re = /crewflow-db-data volume is external with exactly the name crewflow_dev_db_data/;
  for (const edit of [
    (m) => { m.volumes['crewflow-db-data'] = { name: `${P}_crewflow-db-data` }; },
    (m) => { m.volumes['crewflow-db-data'] = { name: 'rab_devdb_data', external: true }; },
    (m) => { m.volumes['crewflow-db-data'] = { name: 'crewflow_dev_db_data' }; },
    (m) => { m.volumes['crewflow-db-data'] = { name: 'crewflow_dev_db_data', external: true, driver: 'local' }; },
    (m) => { delete m.volumes['crewflow-db-data']; },
  ]) {
    const m = devModel();
    edit(m);
    refusedBy(isolation.bundledDbParityChecks('dev.yml', m, dbModel(), DEV_EXT), re);
  }
});

test('DENIAL (#136 b): any OTHER db volume external in dev, or the data volume external in QA or production', () => {
  for (const key of ['crewflow-db-ca']) {
    const m = devModel();
    m.volumes[key] = { name: `shared_${key}`, external: true };
    refusedBy(isolation.bundledDbParityChecks('dev.yml', m, dbModel(), DEV_EXT), new RegExp(`${key} volume is production's`));
  }
  // QA (no external volumes allowed) with the dev-style external data volume.
  refusedBy(isolation.bundledDbParityChecks('qa.yml', devModel(), dbModel()), /crewflow-db-data volume is production's/);
  // Production checked against itself: an external data volume fails.
  refusedBy(isolation.bundledDbParityChecks('production.yml', devModel(), devModel()), /crewflow-db-data volume is production's/);
});

test('#136 b (static): the committed dev file declares exactly the external crewflow_dev_db_data; QA and production keep project volumes', () => {
  const fs = require('node:fs');
  const YAML = isolation.loadYamlParser();
  const vols = (rel) => YAML.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'), { merge: true }).volumes ?? {};
  assert.deepEqual(vols('packages/rab-docker/docker-compose.yml')['crewflow-db-data'], { name: 'crewflow_dev_db_data', external: true });
  for (const rel of ['packages/rab-docker/docker-compose.qa.yml']) {
    for (const key of ['crewflow-db-data', 'crewflow-db-ca']) assert.equal(vols(rel)[key], null, `${rel}: ${key} is a plain project volume`);
  }
  // Compose split (owner decisions 2026-12-19, 3.1): production keeps the CA volume; the data volume moved, with db, into
  // the included docker-compose.bundled-db.yml, still a plain project volume (the existing volume stays attached).
  assert.equal(vols(isolation.PRODUCTION_FILE)['crewflow-db-ca'], null, 'production: crewflow-db-ca is a plain project volume');
  assert.ok(!Object.prototype.hasOwnProperty.call(vols(isolation.PRODUCTION_FILE), 'crewflow-db-data'), 'production: crewflow-db-data lives in the included file');
  assert.equal(vols(isolation.BUNDLED_FILE)['crewflow-db-data'], null, 'bundled-db: crewflow-db-data is a plain project volume');
  for (const key of ['crewflow-db-data', 'crewflow-db-ca']) {
    assert.ok(!Object.prototype.hasOwnProperty.call(vols(isolation.EXTERNAL_FILE), key), `external-db: declares no ${key}`);
  }
  assert.equal(vols('packages/rab-docker/docker-compose.yml')['crewflow-db-ca'], null, 'dev: crewflow-db-ca stays project-scoped');
  // Owner decision 2026-11-18: the setup volume is retired in every committed compose file.
  for (const rel of ['packages/rab-docker/docker-compose.yml', 'packages/rab-docker/docker-compose.qa.yml', isolation.PRODUCTION_FILE, 'packages/rab-docker/docker-compose.image.yml', 'packages/rab-docker/docker-compose.local-build.yml', isolation.BUNDLED_FILE, isolation.EXTERNAL_FILE]) {
    assert.ok(!Object.prototype.hasOwnProperty.call(vols(rel), 'crewflow-db-target'), `${rel}: declares no crewflow-db-target volume`);
    assert.ok(!/crewflow-db-target:\/run|\/run\/crewflow\/db-target/.test(fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/^\s*#.*$/gm, '')), `${rel}: mounts nothing at /run/crewflow/db-target`);
  }
  assert.ok(!fs.readFileSync(path.join(REPO, 'packages/rab-docker/docker-compose.yml'), 'utf8').match(/^\s+name:\s*rab_devdb_data/m), 'dev never names rab_devdb_data as a volume');
});

test('DENIAL (security review I6): db-setup, the API and the Worker must run one image', () => {
  const s = partA();
  s.worker.image = 'other@sha256:2';
  refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME), /run the same image/);
  const n = partA();
  for (const k of ['db-setup', 'server', 'worker']) delete n[k].image;
  refusedBy(isolation.dbSetupContractChecks('f.yml', n, RUNTIME), /run the same image/);
});

test('the committed dev and QA db text equals production\'s and takes the one-server lock (static, no docker)', () => {
  const fs = require('node:fs');
  const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
  // Compose split (owner decisions 2026-12-19, 3.1): production's db is the one in the included docker-compose.bundled-db.yml;
  // production, image and external-db carry no db text of their own.
  const prod = read(isolation.BUNDLED_FILE);
  for (const rel of [isolation.PRODUCTION_FILE, 'packages/rab-docker/docker-compose.image.yml', isolation.EXTERNAL_FILE]) {
    assert.equal(isolation.rawDbServiceText(read(rel)), null, `${rel}: no db service text`);
  }
  assert.match(isolation.rawDbServiceText(prod), /flock -n 8 \|\|/);
  for (const rel of ['packages/rab-docker/docker-compose.yml', 'packages/rab-docker/docker-compose.qa.yml']) {
    assert.deepEqual(failedLabels(isolation.rawDbTextParityChecks(rel, read(rel), prod)), [], rel);
    // Production's compose escaping is kept literally ($$), not only after normalisation (review I2).
    assert.ok(read(rel).includes('exec docker-entrypoint.sh "$$@"'), `${rel}: keeps "$$@"`);
  }
});

test('a compose file the parser cannot read is a FAILED check, not a skip', (t) => {
  const brokenParser = {
    parse: () => {
      throw new Error('Nested mappings are not allowed in compact mappings');
    },
  };
  const { result, lines } = captureOutput(() => isolation.main({ loadYaml: () => brokenParser }));
  // Exit 2 = docker compose missing on this machine (the real check then exits 2 too; CI has docker compose).
  if (result === 2) {
    t.skip('docker compose is not available here');
    return;
  }
  assert.equal(result, 1);
  for (const [rel] of isolation.FILES) {
    assert.ok(lines.some((l) => l.startsWith(`[compose-isolation] FAIL ${rel}: the committed YAML parses`)), `${rel}: a parse FAIL is reported`);
  }
  assert.ok(!lines.some((l) => /all checks passed/.test(l)));
});

test('a parser that returns no services is a FAILED input check for every file (the env_file checks would have no input)', (t) => {
  const emptyParser = { parse: () => ({ services: {} }) };
  const { result, lines } = captureOutput(() => isolation.main({ loadYaml: () => emptyParser }));
  // Exit 2 = docker compose missing on this machine (the real check then exits 2 too; CI has docker compose).
  if (result === 2) {
    t.skip('docker compose is not available here');
    return;
  }
  assert.equal(result, 1);
  for (const [rel] of isolation.FILES) {
    assert.ok(
      lines.some((l) => l.startsWith(`[compose-isolation] FAIL ${rel}: the parsed YAML lists every rendered service`)),
      `${rel}: the empty parse is reported as a FAIL`,
    );
  }
  assert.ok(!lines.some((l) => /all checks passed/.test(l)));
});
