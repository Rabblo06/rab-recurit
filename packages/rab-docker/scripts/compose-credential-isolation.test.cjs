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
// H250: db-setup has the ONE admin URL (PG_DATABASE_URL) and APP_SECRET; the API and the Worker pin both URLs to "", share
// APP_SECRET (they derive the crewflow_owner password from it) and read db-setup's credential-free hand-over read-only.
const ADMIN_URL = 'postgresql://postgres:p@db:5432/crewflow?sslmode=verify-full'; // gitleaks:allow (test fixture)
const OWNER_URL = 'postgresql://crewflow_owner:apppw@db:5432/crewflow?sslmode=verify-full'; // gitleaks:allow (test fixture)
const SECRET = 'fixture-app-secret-0123456789abcdef0123456789'; // gitleaks:allow (test fixture)
const TARGET = '/run/crewflow/db-target';
const CA = () => vol('crewflow-db-ca', '/run/crewflow/db-ca', true);
const partA = () => ({
  db: { image: 'postgres@sha256:x', environment: { POSTGRES_PASSWORD: 'p' } },
  'db-setup': {
    image: 'app@sha256:1',
    entrypoint: ['./db-setup.sh'],
    restart: 'no',
    user: '1000:1000',
    read_only: true,
    environment: { PG_DATABASE_URL: ADMIN_URL, APP_SECRET: SECRET, NODE_ENV: 'development' },
    volumes: [CA(), vol('crewflow-db-target', TARGET, false)],
    depends_on: { db: { condition: 'service_healthy' } },
  },
  server: {
    image: 'app@sha256:1',
    entrypoint: ['./api-prestart.sh'],
    environment: { PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: SECRET, NODE_ENV: 'development' },
    volumes: [CA(), vol('crewflow-db-target', TARGET, true)],
    depends_on: { 'db-setup': { condition: 'service_completed_successfully' } },
  },
  worker: {
    image: 'app@sha256:1',
    entrypoint: ['./worker-start.sh'],
    environment: { PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: SECRET },
    volumes: [CA(), vol('crewflow-db-target', TARGET, true)],
    depends_on: { 'db-setup': { condition: 'service_completed_successfully' } },
  },
});
const RUNTIME = ['server', 'worker'];
/** The production / external-db start: no depends_on, db-setup.sh's own bounded wait (the committed default rendered). */
const selfWaiting = () => {
  const { WAIT_SECONDS_DEFAULT } = require('./db-setup-wait.cjs');
  const s = partA();
  delete s['db-setup'].depends_on;
  s['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS = WAIT_SECONDS_DEFAULT;
  return s;
};
const noValueIn = (checks) => {
  const labels = JSON.stringify(failedLabels(checks));
  for (const v of ['postgres:p', 'crewflow_owner:apppw', 'crewflow_owner:x', SECRET, 'doadmin:q']) assert.ok(!labels.includes(v), `a failed-check label never prints a value (${v})`);
};

test('H250: the dev / QA contract shape (after a healthy db) and the production shape (self-wait) pass every dbSetupContractChecks check', () => {
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME)), []);
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', selfWaiting(), RUNTIME, { selfWait: true })), []);
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks(isolation.PRODUCTION_FILE, selfWaiting(), RUNTIME)), []);
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME, { expectedSetupUrl: ADMIN_URL })), []);
  // requireHarden is accepted and ignored (db-harden is retired everywhere): the shape without db-harden still passes.
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME, { requireHarden: true })), []);
});

test('DENIAL 3.4 (external-db): with no bundled db, a service that still mounts the db CA directory fails', () => {
  // The standalone external-db file has no crewflow-db-ca volume; nothing may mount anything at /run/crewflow/db-ca there.
  const strip = (svcs) => {
    for (const k of ['db-setup', 'server', 'worker']) svcs[k].volumes = svcs[k].volumes.filter((v) => v.source !== 'crewflow-db-ca');
    delete svcs.db;
    return svcs;
  };
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', strip(selfWaiting()), RUNTIME, { bundledCa: false, selfWait: true })), []);
  for (const k of ['db-setup', 'server', 'worker']) {
    const s = strip(selfWaiting());
    s[k].volumes.push(CA());
    refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME, { bundledCa: false, selfWait: true }), new RegExp(`${k} mounts no bundled db CA`));
  }
  // The bundled files keep the old rule: no CA mount there fails.
  refusedBy(isolation.dbSetupContractChecks('f.yml', strip(partA()), RUNTIME), /mounts the db CA read-only/);
  // H250: a revived db-harden fails there too (retired everywhere).
  const h = strip(selfWaiting());
  h['db-harden'] = { ...h['db-setup'], entrypoint: ['./db-setup.sh', 'harden'] };
  refusedBy(isolation.dbSetupContractChecks('f.yml', h, RUNTIME, { bundledCa: false, selfWait: true }), /has no db-harden service/);
});

test('DENIAL (Part F2, H250): a missing db-setup, or one that is not the one-shot ./db-setup.sh shape with the admin URL and APP_SECRET, fails', () => {
  const none = partA();
  delete none['db-setup'];
  refusedBy(isolation.dbSetupContractChecks('f.yml', none, RUNTIME), /has the one-shot db-setup service/);
  const wait = require('./db-setup-wait.cjs');
  const cases = [
    [(s) => { s['db-setup'].entrypoint = ['node', 'x.js']; }, /db-setup runs exactly \.\/db-setup\.sh \(entrypoint, no command/],
    [(s) => { s['db-setup'].command = ['sh']; }, /db-setup runs exactly \.\/db-setup\.sh/],
    [(s) => { s['db-setup'].entrypoint = ['./db-setup.sh', 'harden']; }, /db-setup runs exactly \.\/db-setup\.sh/],
    // H250: the wait-for-db wrapper (the 2026-11-18 form) is retired: db-setup.sh has its own bounded wait.
    [(s) => { s['db-setup'].entrypoint = ['/bin/sh', '-c', wait.waitWrapperScript().split('$').join('$$'), 'db-setup']; }, /db-setup runs exactly \.\/db-setup\.sh \(entrypoint, no command; H250: the wait-for-db wrapper is retired\)/],
    [(s) => { s['db-setup'].restart = 'unless-stopped'; }, /db-setup restart is "no"/],
    [(s) => { s['db-setup'].ports = [{ target: 5432 }]; }, /db-setup publishes no port/],
    [(s) => { delete s['db-setup'].depends_on; }, /db-setup starts after exactly a healthy db/],
    [(s) => { s['db-setup'].depends_on = { db: { condition: 'service_started' } }; }, /db-setup starts after exactly a healthy db/],
    [(s) => { s['db-setup'].depends_on.server = { condition: 'service_started' }; }, /db-setup starts after exactly a healthy db/],
    [(s) => { s['db-setup'].volumes[0].read_only = false; }, /db-setup mounts the db CA read-only/],
    [(s) => { s['db-setup'].volumes = [s['db-setup'].volumes[1]]; }, /db-setup mounts the db CA read-only/],
    // H250: db-setup's PG_DATABASE_URL is the ADMIN URL (never crewflow_owner, never empty, a password, verify-full).
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = OWNER_URL; }, /db-setup's PG_DATABASE_URL is the ADMIN URL/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = 'postgresql://crewflow_owner@db:5432/crewflow?sslmode=verify-full'; }, /db-setup's PG_DATABASE_URL is the ADMIN URL/],
    [(s) => { delete s['db-setup'].environment.PG_DATABASE_URL; }, /db-setup's PG_DATABASE_URL is the ADMIN URL/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = ''; }, /db-setup's PG_DATABASE_URL is the ADMIN URL/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = 'postgresql://postgres:@db:5432/crewflow?sslmode=verify-full'; }, /db-setup's PG_DATABASE_URL is the ADMIN URL \(never crewflow_owner; a password/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = 'postgresql://postgres:p@db:5432/crewflow?sslmode=require'; }, /sslmode=verify-full/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = 'not a url'; }, /db-setup's PG_DATABASE_URL is the ADMIN URL/],
    // H250: one admin URL input; PG_ADMIN_URL (the former second one) is refused on db-setup, with or without a value.
    [(s) => { s['db-setup'].environment.PG_ADMIN_URL = ''; }, /db-setup has no PG_ADMIN_URL \(H250: one admin URL input/],
    [(s) => { s['db-setup'].environment.PG_ADMIN_URL = ADMIN_URL; }, /no service has a PG_ADMIN_URL value \(H250: retired\) \(found on db-setup\)/],
    // H250: APP_SECRET is required on db-setup (it derives the crewflow_owner password), 32+ characters.
    [(s) => { s['db-setup'].environment.APP_SECRET = ''; }, /db-setup has APP_SECRET \(H250/],
    [(s) => { delete s['db-setup'].environment.APP_SECRET; }, /db-setup has APP_SECRET/],
    [(s) => { s['db-setup'].environment.APP_SECRET = 'x'.repeat(31); }, /db-setup has APP_SECRET .*32\+ characters/],
    [(s) => { s['db-setup'].user = '0:0'; }, /db-setup runs as 1000:1000/],
    [(s) => { s['db-setup'].read_only = false; }, /db-setup runs as 1000:1000 with a read-only root/],
  ];
  for (const [edit, re] of cases) {
    const s = partA();
    edit(s);
    const checks = isolation.dbSetupContractChecks('f.yml', s, RUNTIME);
    refusedBy(checks, re);
    noValueIn(checks);
  }
  // expectedSetupUrl (main: the admin sentinel in external-db, the bundled superuser elsewhere): any other admin URL fails.
  const other = isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME, { expectedSetupUrl: 'postgresql://doadmin:q@elsewhere:25060/crewflow?sslmode=verify-full' });
  refusedBy(other, /db-setup's PG_DATABASE_URL is the ADMIN URL .*the expected admin URL/);
  noValueIn(other);
});

// H250 (the Twenty Helm wait-for-db initContainer, pattern only): db-setup.sh waits itself; production / external-db have no
// depends_on on db (with CREWFLOW_BUNDLED_DB=0 there is no db container). Replaces the 2026-11-18 wrapper-form test.
test('H250 db-setup self-wait: no depends_on and the committed wait passes; depends_on, the retired wrapper, no wait key or an API waiting for db fails', () => {
  const wait = require('./db-setup-wait.cjs');
  // Production must use the self-wait start: the dev / QA depends_on db start is refused there.
  refusedBy(isolation.dbSetupContractChecks(isolation.PRODUCTION_FILE, partA(), RUNTIME), /db-setup waits for the database itself .*db-setup: has depends_on \(db\)/);
  refusedBy(isolation.dbSetupContractChecks(isolation.EXTERNAL_FILE, partA(), RUNTIME, { bundledCa: true }), /db-setup waits for the database itself/);
  for (const [edit, re] of [
    [(s) => { s['db-setup'].depends_on = { db: { condition: 'service_healthy' } }; }, /db-setup waits for the database itself .*has depends_on \(db\)/],
    [(s) => { s['db-setup'].entrypoint = ['/bin/sh', '-c', wait.waitWrapperScript().split('$').join('$$'), 'db-setup']; }, /db-setup waits for the database itself .*starts through the retired wait-for-db wrapper/],
    [(s) => { s['db-setup'].entrypoint = ['/bin/sh', '-c', 'exec ./db-setup.sh', 'db-setup']; }, /db-setup waits for the database itself .*entrypoint is not exactly \["\.\/db-setup\.sh"\]/],
    [(s) => { s['db-setup'].command = ['x']; }, /db-setup waits for the database itself .*has a command/],
    [(s) => { delete s['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS; }, /CREWFLOW_DB_WAIT_SECONDS is missing/],
    [(s) => { s['db-setup'].environment.CREWFLOW_DB_WAIT_SECONDS = '5'; }, /CREWFLOW_DB_WAIT_SECONDS is not the committed/],
    [(s) => { s['rab-api'] = { depends_on: { db: { condition: 'service_healthy' } } }; }, /rab-api: depends on db/],
    [(s) => { s['rab-worker'] = { depends_on: ['db'] }; }, /rab-worker: depends on db/],
  ]) {
    const s = selfWaiting();
    edit(s);
    refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME, { selfWait: true }), re);
  }
});

test('DENIAL (H250, owner requirement): an API / Worker that receives a database URL, a PG_ADMIN_URL value, another APP_SECRET, the wrong PID 1, compose init, no read-only CA or no wait for db-setup fails', () => {
  for (const name of RUNTIME) {
    for (const [edit, re] of [
      [(s) => { s[name].environment.PG_DATABASE_URL = OWNER_URL; }, new RegExp(`${name} pins PG_DATABASE_URL to ""`)],
      [(s) => { s[name].environment.PG_DATABASE_URL = ADMIN_URL; }, new RegExp(`${name} pins PG_DATABASE_URL to ""`)],
      [(s) => { s[name].environment.PG_DATABASE_URL = ADMIN_URL; }, new RegExp(`${name} carries no database URL anywhere .*\\(found in PG_DATABASE_URL\\)`)],
      [(s) => { delete s[name].environment.PG_DATABASE_URL; }, new RegExp(`${name} pins PG_DATABASE_URL to ""`)],
      [(s) => { s[name].environment.SOME_URL = 'postgresql://u:p@db/x'; }, new RegExp(`${name} carries no database URL anywhere .*\\(found in SOME_URL\\)`)],
      [(s) => { s[name].healthcheck = { test: ['CMD', 'psql', ADMIN_URL] }; }, new RegExp(`${name} carries no database URL anywhere`)],
      [(s) => { s[name].labels = { db: OWNER_URL }; }, new RegExp(`${name} carries no database URL anywhere`)],
      [(s) => { s[name].environment.PG_ADMIN_URL = ADMIN_URL; }, new RegExp(`${name} pins PG_ADMIN_URL to ""`)],
      [(s) => { s[name].environment.PG_ADMIN_URL = ADMIN_URL; }, new RegExp(`no service has a PG_ADMIN_URL value \\(H250: retired\\) \\(found on ${name}\\)`)],
      [(s) => { delete s[name].environment.PG_ADMIN_URL; }, new RegExp(`${name} pins PG_ADMIN_URL to ""`)],
      [(s) => { s[name].environment.APP_SECRET = `${SECRET}-other`; }, new RegExp(`${name}'s APP_SECRET is exactly db-setup's`)],
      [(s) => { delete s[name].environment.APP_SECRET; }, new RegExp(`${name}'s APP_SECRET is exactly db-setup's`)],
      [(s) => { s[name].entrypoint = ['/sbin/tini', '--']; s[name].command = ['node', 'main.js']; }, new RegExp(`${name} runs \\./(api-prestart|worker-start)\\.sh as PID 1`)],
      [(s) => { s[name].init = true; }, new RegExp(`${name} has no compose init`)],
      [(s) => { s[name].volumes = s[name].volumes.map((v) => ({ ...v, read_only: false })); }, new RegExp(`${name} mounts the db CA read-only`)],
      [(s) => { s[name].volumes = []; }, new RegExp(`${name} mounts the db CA read-only`)],
      [(s) => { delete s[name].depends_on; }, new RegExp(`${name} starts only after db-setup completed successfully`)],
      [(s) => { s[name].depends_on = { 'db-setup': { condition: 'service_started' } }; }, new RegExp(`${name} starts only after db-setup completed successfully`)],
      [(s) => { s[name].depends_on = ['db-setup']; }, new RegExp(`${name} starts only after db-setup completed successfully`)],
    ]) {
      const s = partA();
      edit(s);
      const checks = isolation.dbSetupContractChecks('f.yml', s, RUNTIME);
      refusedBy(checks, re);
      noValueIn(checks);
    }
  }
  // Another service (not the API / Worker) with an admin URL value.
  const a = partA();
  a.front = { environment: { PG_ADMIN_URL: ADMIN_URL } };
  refusedBy(isolation.dbSetupContractChecks('f.yml', a, RUNTIME), /no service has a PG_ADMIN_URL value \(H250: retired\) \(found on front\)/);
});

// ---- db-harden (owner decision 2026-11-18, security review of PR #246, M1) is RETIRED by H250: db-setup removes CREATEROLE
// itself. The former "db-harden required in production" checks are rewritten as refusals of anything that revives it.
const withHarden = () => {
  const s = partA();
  const setup = s['db-setup'];
  s['db-harden'] = {
    image: setup.image,
    entrypoint: ['./db-setup.sh', 'harden'],
    restart: 'no',
    user: '1000:1000',
    read_only: true,
    environment: { PG_DATABASE_URL: setup.environment.PG_DATABASE_URL, CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS: '1200' },
    volumes: [CA()],
  };
  return s;
};

test('M1 / H250: db-harden is retired: the shape without it passes, with it (required or not) fails; db-setup is the only admin service', () => {
  assert.deepEqual(failedLabels(isolation.dbHardenContractChecks('f.yml', partA(), 'server')), []);
  assert.deepEqual(failedLabels(isolation.dbSetupContractChecks('f.yml', partA(), RUNTIME)), []);
  for (const opts of [{}, { requireHarden: true }]) {
    refusedBy(isolation.dbSetupContractChecks('f.yml', withHarden(), RUNTIME, opts), /has no db-harden service \(H250: merged into db-setup, which removes CREATEROLE itself\)/);
    refusedBy(isolation.dbSetupContractChecks('f.yml', withHarden(), RUNTIME, opts), /no service runs \.\/db-setup\.sh harden \(retired by H250\) \(found on db-harden\)/);
  }
  assert.deepEqual(isolation.ADMIN_SERVICES, ['db-setup']);
});

test('DENIAL M1 / H250: anything that revives db-harden (the service, a dependency on it, a harden run under another name) or hands it the bundled password fails', () => {
  for (const [edit, re] of [
    [(s) => { s.server.depends_on['db-harden'] = { condition: 'service_completed_successfully' }; }, /no service depends on db-harden .*\(found on server\)/],
    [(s) => { s.worker.depends_on = ['db-setup', 'db-harden']; }, /no service depends on db-harden .*\(found on worker\)/],
    [(s) => { s['db-tidy'] = { entrypoint: ['./db-setup.sh', 'harden'] }; }, /no service runs \.\/db-setup\.sh harden .*\(found on db-tidy\)/],
    [(s) => { s['db-tidy'] = { entrypoint: ['/bin/sh', '-c'], command: ['./db-setup.sh harden'] }; }, /no service runs \.\/db-setup\.sh harden .*\(found on db-tidy\)/],
    [(s) => { s['db-tidy'] = { command: 'sh -c "./db-setup.sh harden"' }; }, /no service runs \.\/db-setup\.sh harden .*\(found on db-tidy\)/],
    [(s) => { s['db-harden'] = {}; }, /has no db-harden service/],
  ]) {
    const s = partA();
    edit(s);
    refusedBy(isolation.dbSetupContractChecks('f.yml', s, RUNTIME), re);
  }
  // The bundled db password: db's POSTGRES_PASSWORD and db-setup's PG_DATABASE_URL only; a (revived) db-harden holds none.
  const D = isolation.DB_SENTINEL_PASSWORD;
  const dbpw = { db: { environment: { POSTGRES_PASSWORD: D } }, 'db-setup': { environment: { PG_DATABASE_URL: `postgresql://postgres:${D}@db:5432/crewflow` } } };
  assert.deepEqual(failedLabels(isolation.dbPasswordChecks('f.yml', dbpw)), []);
  const h = structuredClone(dbpw);
  h['db-harden'] = { environment: { PG_DATABASE_URL: `postgresql://postgres:${D}@db:5432/crewflow` } };
  refusedBy(isolation.dbPasswordChecks('f.yml', h), /db-harden carries the bundled db's password only as .*\(found in PG_DATABASE_URL\)/);
  const o = structuredClone(dbpw);
  o['db-setup'].environment.CREWFLOW_BUNDLED_DB_ADMIN_URL = `postgresql://postgres:${D}@db:5432/crewflow`;
  refusedBy(isolation.dbPasswordChecks('f.yml', o), /db-setup carries the bundled db's password only as .*\(found in CREWFLOW_BUNDLED_DB_ADMIN_URL\)/);
});

test('H250: the retired crewflow_owner password inputs (PG_DATABASE_APP_PASSWORD, CREWFLOW_DEV / QA_DB_APP_PASSWORD) and their planted value reach no service', () => {
  const W = isolation.APP_SENTINEL_PASSWORD;
  const url = `postgresql://crewflow_owner:${W}@db:5432/crewflow?sslmode=verify-full`;
  const ok = () => {
    const s = partA();
    s.db.environment.POSTGRES_PASSWORD = 'x';
    return s;
  };
  assert.deepEqual(failedLabels(isolation.appPasswordChecks('f.yml', ok(), RUNTIME)), []);
  assert.deepEqual([...isolation.RETIRED_APP_PASSWORD_KEYS], ['PG_DATABASE_APP_PASSWORD', 'CREWFLOW_DEV_DB_APP_PASSWORD', 'CREWFLOW_QA_DB_APP_PASSWORD']);
  for (const [edit, re] of [
    [(s) => { s.server.environment.PG_DATABASE_APP_PASSWORD = W; }, /server has no crewflow_owner password variable .*\(found PG_DATABASE_APP_PASSWORD\)/],
    [(s) => { s.worker.environment.CREWFLOW_DEV_DB_APP_PASSWORD = 'x'; }, /worker has no crewflow_owner password variable/],
    [(s) => { s['db-setup'].environment.CREWFLOW_QA_DB_APP_PASSWORD = 'x'; }, /db-setup has no crewflow_owner password variable/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_APP_PASSWORD = ''; }, /db-setup has no crewflow_owner password variable/],
    [(s) => { s.db.environment.SOME = W; }, /db receives no retired crewflow_owner password input .*\(found in SOME\)/],
    [(s) => { s.server.environment.PG_DATABASE_URL = url; }, /server receives no retired crewflow_owner password input .*\(found in PG_DATABASE_URL\)/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = url; }, /db-setup receives no retired crewflow_owner password input .*\(found in PG_DATABASE_URL\)/],
    [(s) => { s.worker.healthcheck = { test: ['CMD', 'psql', url] }; }, /worker carries a retired crewflow_owner password input nowhere outside its environment/],
    [(s) => { s.front = { labels: { w: W } }; }, /front carries a retired crewflow_owner password input nowhere outside its environment/],
  ]) {
    const s = ok();
    edit(s);
    const checks = isolation.appPasswordChecks('f.yml', s, RUNTIME);
    refusedBy(checks, re);
    assert.ok(!JSON.stringify(failedLabels(checks)).includes(W), 'a label never prints the password');
  }
});

test('H250: APP_SECRET reaches exactly db-setup, the API and the Worker, each with the one deploy value, and nothing else', () => {
  const S = isolation.APP_SECRET_SENTINEL;
  const holders = ['db-setup', ...RUNTIME];
  const ok = () => {
    const s = partA();
    for (const k of holders) s[k].environment.APP_SECRET = S;
    s['rab-redis'] = { environment: { REDIS_URL: 'redis://x' } };
    return s;
  };
  assert.deepEqual(failedLabels(isolation.appSecretChecks('f.yml', ok(), holders)), []);
  for (const [edit, re] of [
    // Never vacuous: each of the three must receive the planted value (one crewflow_owner password).
    [(s) => { delete s.worker.environment.APP_SECRET; }, /worker receives the deploy's APP_SECRET/],
    [(s) => { s['db-setup'].environment.APP_SECRET = 'y'.repeat(48); }, /db-setup receives the deploy's APP_SECRET/],
    [(s) => { s.server.environment.APP_SECRET = `${S}x`; }, /server receives the deploy's APP_SECRET/],
    [(s) => { s['rab-redis'].environment.APP_SECRET = S; }, /rab-redis carries APP_SECRET only as APP_SECRET of db-setup, server, worker \(found in APP_SECRET\)/],
    [(s) => { s.server.environment.OTHER_SECRET = S; }, /server carries APP_SECRET only as APP_SECRET of .*\(found in OTHER_SECRET\)/],
    [(s) => { s.db.environment.POSTGRES_PASSWORD = S; }, /db carries APP_SECRET only as APP_SECRET of .*\(found in POSTGRES_PASSWORD\)/],
    [(s) => { s['db-setup'].healthcheck = { test: ['CMD', 'echo', S] }; }, /db-setup carries APP_SECRET nowhere outside its environment/],
    [(s) => { s.worker.labels = { s: S }; }, /worker carries APP_SECRET nowhere outside its environment/],
  ]) {
    const s = ok();
    edit(s);
    const checks = isolation.appSecretChecks('f.yml', s, holders);
    refusedBy(checks, re);
    assert.ok(!JSON.stringify(failedLabels(checks)).includes(S), 'a label never prints APP_SECRET');
  }
});

test('H250: the retired database inputs (PG_ADMIN_URL, PG_ADMIN_DIRECT_URL, PG_DATABASE_HOST / PORT / NAME, ...) reach no service; only the API / Worker pin the two admin names to ""', () => {
  const ok = () => {
    const s = partA();
    s.server.environment.PG_ADMIN_DIRECT_URL = '';
    return s;
  };
  assert.deepEqual(failedLabels(isolation.retiredDbInputChecks('f.yml', ok(), RUNTIME)), []);
  const planted = isolation.RETIRED_DB_INPUTS;
  for (const k of ['PG_ADMIN_URL', 'PG_ADMIN_DIRECT_URL', 'PG_DATABASE_ADMIN_URL', 'CREWFLOW_BUNDLED_DB_ADMIN_URL', 'PG_DATABASE_HOST', 'PG_DATABASE_PORT', 'PG_DATABASE_NAME', 'CREWFLOW_ROTATE_APP_PASSWORD', 'CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS']) {
    assert.ok(Object.prototype.hasOwnProperty.call(planted, k), `RETIRED_DB_INPUTS plants ${k}`);
  }
  const cases = [
    [(s) => { s['db-setup'].environment.PG_ADMIN_URL = ''; }, /db-setup has no retired database input .*\(found PG_ADMIN_URL\)/],
    [(s) => { s['db-setup'].environment.PG_ADMIN_DIRECT_URL = ''; }, /db-setup has no retired database input .*\(found PG_ADMIN_DIRECT_URL\)/],
    [(s) => { s.front = { environment: { PG_ADMIN_URL: '' } }; }, /front has no retired database input .*\(found PG_ADMIN_URL\)/],
    [(s) => { s.server.environment.PG_ADMIN_URL = 'x'; }, /server has no retired database input .*\(found PG_ADMIN_URL\)/],
    [(s) => { s.worker.environment.OTHER = isolation.RETIRED_SENTINEL_URL; }, /worker receives no value of a retired database input .*\(found in OTHER\)/],
    [(s) => { s['db-setup'].environment.PG_DATABASE_URL = isolation.RETIRED_SENTINEL_URL; }, /db-setup receives no value of a retired database input .*\(found in PG_DATABASE_URL\)/],
  ];
  for (const [k, v] of Object.entries(planted)) {
    if (k === 'PG_ADMIN_URL' || k === 'PG_ADMIN_DIRECT_URL') continue; // the "" pin on the API / Worker is allowed
    cases.push([(s) => { s.server.environment[k] = ''; }, new RegExp(`server has no retired database input .*\\(found ${k}\\)`)]);
    cases.push([(s) => { s['db-setup'].environment[k] = v; }, new RegExp(`db-setup has no retired database input .*\\(found ${k}\\)`)]);
    cases.push([(s) => { s['db-setup'].environment[k] = v; }, new RegExp(`db-setup receives no value of a retired database input .*\\(found in ${k}\\)`)]);
  }
  for (const [edit, re] of cases) {
    const s = ok();
    edit(s);
    const checks = isolation.retiredDbInputChecks('f.yml', s, RUNTIME);
    refusedBy(checks, re);
    assert.ok(!JSON.stringify(failedLabels(checks)).includes(isolation.RETIRED_SENTINEL_PASSWORD), 'a label never prints a value');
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

test('H250 (inverts the 2026-11-18 retired-volume rule): the credential-free crewflow-db-target hand-over is rw on db-setup, ro on the API / Worker, on nothing else', () => {
  const ok = () => ({ name: 'fixture', services: partA(), volumes: { 'crewflow-db-data': {}, 'crewflow-db-ca': {}, 'crewflow-db-target': {} } });
  assert.deepEqual(failedLabels(isolation.dbTargetVolumeChecks('f.yml', ok(), { readers: RUNTIME })), []);
  // Compose's rendered name for the project's own volume (<project>_crewflow-db-target) is the plain volume.
  const named = ok();
  named.volumes['crewflow-db-target'] = { name: 'fixture_crewflow-db-target' };
  assert.deepEqual(failedLabels(isolation.dbTargetVolumeChecks('f.yml', named, { readers: RUNTIME })), []);
  // The former name is the same check.
  assert.deepEqual(failedLabels(isolation.retiredTargetVolumeChecks('f.yml', ok(), { readers: RUNTIME })), []);
  const plain = /declares the crewflow-db-target hand-over as this project's own plain local volume/;
  const mounts = /crewflow-db-target is read-write on db-setup, read-only on server \/ worker, on no other service, nothing else at \/run\/crewflow\/db-target/;
  for (const [edit, re, detail] of [
    [(m) => { delete m.volumes['crewflow-db-target']; }, plain],
    [(m) => { m.volumes['crewflow-db-target'] = { external: true }; }, plain],
    [(m) => { m.volumes['crewflow-db-target'] = { name: 'rab-production_crewflow-db-target' }; }, plain],
    [(m) => { m.volumes['crewflow-db-target'] = { driver_opts: { type: 'none', o: 'bind', device: '/srv/x' } }; }, plain],
    [(m) => { m.volumes['crewflow-db-target'] = { driver: 'nfs' }; }, plain],
    [(m) => { m.volumes.bk = { name: 'rab-production_crewflow-db-target', external: true }; }, /no other volume is named like crewflow-db-target \(found bk\)/],
    [(m) => { m.services.server.volumes[1].read_only = false; }, mounts, /server mounts it read-write \(only db-setup writes it\)/],
    [(m) => { m.services['db-setup'].volumes[1].read_only = true; }, mounts, /db-setup mounts it read-only \(db-setup writes it\)/],
    [(m) => { m.services.worker.volumes.pop(); }, mounts, /worker mounts it 0 times \(exactly once\)/],
    [(m) => { m.services['db-setup'].volumes.pop(); }, mounts, /db-setup mounts it 0 times/],
    [(m) => { m.services.worker.volumes.push(vol('crewflow-db-target', '/run/crewflow/db-target', true)); }, mounts, /worker mounts it 2 times/],
    [(m) => { m.services.server.volumes[1].target = '/run/crewflow/other'; }, mounts, /server mounts it at \/run\/crewflow\/other/],
    [(m) => { m.services.front = { volumes: [vol('crewflow-db-target', '/x', true)] }; }, mounts, /front mounts it \(only db-setup and the API \/ Worker may\)/],
    [(m) => { m.services.db.volumes = [vol('crewflow-db-target', '/run/crewflow/db-target', true)]; }, mounts, /db mounts it \(only/],
    [(m) => { m.services['db-setup'].volumes.push(vol('other', '/run/crewflow/db-target/x', false)); }, mounts, /db-setup mounts something other than the hand-over at \/run\/crewflow\/db-target\/x/],
    [(m) => { m.services.worker.volumes.push({ type: 'bind', source: '/srv/x', target: '/run/crewflow/db-target/owner-password', read_only: true }); }, mounts, /worker mounts something other than the hand-over at \/run\/crewflow\/db-target\/owner-password/],
    [(m) => { m.services.worker.tmpfs = ['/run/crewflow/db-target:size=1m']; }, mounts, /worker has a tmpfs at \/run\/crewflow\/db-target/],
  ]) {
    const m = ok();
    edit(m);
    const checks = isolation.dbTargetVolumeChecks('f.yml', m, { readers: RUNTIME });
    refusedBy(checks, re);
    if (detail) refusedBy(checks, detail);
  }
  // Without db-setup (docker-compose.local-build.yml): nothing declares or mounts the hand-over.
  const none = () => {
    const m = ok();
    delete m.services['db-setup'];
    delete m.volumes['crewflow-db-target'];
    for (const k of RUNTIME) m.services[k].volumes = [CA()];
    return m;
  };
  assert.deepEqual(failedLabels(isolation.dbTargetVolumeChecks('f.yml', none(), { readers: RUNTIME })), []);
  const d = none();
  d.volumes['crewflow-db-target'] = {};
  refusedBy(isolation.dbTargetVolumeChecks('f.yml', d, { readers: RUNTIME }), /declares no crewflow-db-target volume \(no db-setup writes a hand-over here\)/);
  const r = none();
  r.services.server.volumes.push(vol('crewflow-db-target', '/run/crewflow/db-target', true));
  refusedBy(isolation.dbTargetVolumeChecks('f.yml', r, { readers: RUNTIME }), /server mounts it \(only db-setup and the API \/ Worker may\)/);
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

test('DENIAL (security review L2-3, L4; H250): dev/QA db-setup URLs interpolating PG_ADMIN_URL / PG_DATABASE_URL or not the bundled superuser on host db, a PG_ADMIN_URL, APP_SECRET not required, server/worker not pinned to "", a file interpolating production\'s or a retired password', () => {
  const goodAdmin = 'postgresql://postgres:${CREWFLOW_DEV_DB_PASSWORD:?hex}@db:5432/crewflow?sslmode=verify-full';
  const goodSecret = '${CREWFLOW_DEV_APP_SECRET:?set CREWFLOW_DEV_APP_SECRET}';
  const rendered = (url = 'postgresql://postgres:x@db:5432/crewflow') => ({ 'db-setup': { environment: { PG_DATABASE_URL: url } } });
  const raw = () => ({
    services: {
      'db-setup': { environment: { PG_DATABASE_URL: goodAdmin, APP_SECRET: goodSecret } },
      server: { environment: { PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: goodSecret } },
      worker: { environment: { PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: goodSecret } },
      db: { environment: { POSTGRES_PASSWORD: '${CREWFLOW_DEV_DB_PASSWORD:?hex}' } },
    },
  });
  const check = (svc, doc) => isolation.nonProductionDbSetupChecks('dev.yml', svc, doc, RUNTIME);
  assert.deepEqual(failedLabels(check(rendered(), raw())), []);
  for (const v of ['${PG_ADMIN_URL:-postgresql://postgres:x@db:5432/crewflow}', '${PG_DATABASE_URL:-postgresql://postgres:x@db:5432/crewflow}', '']) {
    const doc = raw();
    doc.services['db-setup'].environment.PG_DATABASE_URL = v;
    refusedBy(check(rendered(), doc), /db-setup's PG_DATABASE_URL is pinned to the bundled db/);
  }
  for (const v of ['', goodAdmin]) {
    const doc = raw();
    doc.services['db-setup'].environment.PG_ADMIN_URL = v;
    refusedBy(check(rendered(), doc), /db-setup commits no PG_ADMIN_URL/);
  }
  for (const host of ['devdb', 'rab-devdb', 'db.example.com', '127.0.0.1']) {
    refusedBy(check(rendered(`postgresql://postgres:x@${host}:5432/rab`), raw()), /db-setup's rendered PG_DATABASE_URL is the bundled superuser \(postgres\) at host db/);
  }
  for (const url of ['not a url', 'postgresql://crewflow_owner:y@db:5432/crewflow', 'postgresql://doadmin:y@db:5432/crewflow', '']) {
    refusedBy(check(rendered(url), raw()), /db-setup's rendered PG_DATABASE_URL is the bundled superuser/);
  }
  for (const v of [undefined, '', 'literal-secret-0123456789abcdef0123', '${CREWFLOW_DEV_APP_SECRET:-default}', '${CREWFLOW_DEV_APP_SECRET}']) {
    const doc = raw();
    if (v === undefined) delete doc.services['db-setup'].environment.APP_SECRET;
    else doc.services['db-setup'].environment.APP_SECRET = v;
    refusedBy(check(rendered(), doc), /db-setup commits APP_SECRET as a required \$\{\.\.\.:\?\.\.\.\} interpolation/);
  }
  for (const name of RUNTIME) {
    for (const key of ['PG_DATABASE_URL', 'PG_ADMIN_URL']) {
      for (const v of [undefined, '${PG_DATABASE_URL:-}', 'postgresql://crewflow_owner:${OTHER:?x}@db:5432/crewflow?sslmode=verify-full', goodAdmin]) {
        const doc = raw();
        if (v === undefined) delete doc.services[name].environment[key];
        else doc.services[name].environment[key] = v;
        refusedBy(check(rendered(), doc), new RegExp(`${name} commits ${key} as exactly ""`));
      }
    }
    for (const v of [undefined, '${APP_SECRET:-x}', 'plain']) {
      const doc = raw();
      if (v === undefined) delete doc.services[name].environment.APP_SECRET;
      else doc.services[name].environment.APP_SECRET = v;
      refusedBy(check(rendered(), doc), new RegExp(`${name} commits APP_SECRET as a required`));
    }
  }
  const named = raw();
  named.services.db.environment.POSTGRES_PASSWORD = '${PG_DATABASE_PASSWORD:?x}';
  refusedBy(check(rendered(), named), /never interpolates PG_DATABASE_PASSWORD/);
  for (const key of isolation.RETIRED_APP_PASSWORD_KEYS) {
    const doc = raw();
    doc.services.worker.environment.X = `\${${key}:?x}`;
    refusedBy(check(rendered(), doc), new RegExp(`never interpolates ${key} \\(H250: retired`));
  }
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
  // H250 (inverts the 2026-11-18 retired-volume rule): db-setup's credential-free hand-over is a plain project volume in
  // every file that runs db-setup, mounted rw once (db-setup) and ro twice (the API, the Worker); nowhere else.
  const text = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
  const code = (rel) => text(rel).replace(/^\s*#.*$/gm, '');
  const hasSetup = (rel) => Boolean((YAML.parse(text(rel), { merge: true }).services ?? {})['db-setup']);
  for (const rel of ['packages/rab-docker/docker-compose.yml', 'packages/rab-docker/docker-compose.qa.yml', isolation.PRODUCTION_FILE, isolation.IMAGE_FILE, isolation.EXTERNAL_FILE]) {
    assert.ok(hasSetup(rel), `${rel}: runs db-setup`);
    assert.equal(vols(rel)['crewflow-db-target'], null, `${rel}: crewflow-db-target is a plain project volume`);
    assert.equal((code(rel).match(/^\s+- crewflow-db-target:\/run\/crewflow\/db-target$/gm) ?? []).length, 1, `${rel}: one read-write mount (db-setup)`);
    assert.equal((code(rel).match(/^\s+- crewflow-db-target:\/run\/crewflow\/db-target:ro$/gm) ?? []).length, 2, `${rel}: two read-only mounts (the API, the Worker)`);
  }
  for (const rel of [isolation.BUNDLED_FILE, 'packages/rab-docker/docker-compose.local-build.yml']) {
    if (hasSetup(rel)) {
      assert.equal(vols(rel)['crewflow-db-target'], null, `${rel}: runs db-setup, so it declares the hand-over`);
    } else {
      assert.ok(!Object.prototype.hasOwnProperty.call(vols(rel), 'crewflow-db-target'), `${rel}: no db-setup, no crewflow-db-target volume`);
      assert.ok(!/crewflow-db-target:\/run|\/run\/crewflow\/db-target/.test(code(rel)), `${rel}: mounts nothing at /run/crewflow/db-target`);
    }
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

// ---- OWNER REQUIREMENT (H250): no admin URL value reaches rab-api / rab-worker (server / worker in dev / QA) in any variant.
const dockerCompose = () => {
  try {
    require('node:child_process').execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const reachOk = () => ({
  services: {
    'db-setup': { environment: { PG_DATABASE_URL: isolation.ADMIN_SENTINEL_URL, APP_SECRET: isolation.APP_SECRET_SENTINEL } },
    'rab-api': { environment: { PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: isolation.APP_SECRET_SENTINEL } },
    'rab-worker': { environment: { PG_DATABASE_URL: '', PG_ADMIN_URL: '', APP_SECRET: isolation.APP_SECRET_SENTINEL } },
  },
});
const REACH_RUNTIME = ['rab-api', 'rab-worker'];

test('H250 admin URL reach: the variants are DO (image + digitalocean override), image, external-db, production, dev and QA; the fixtures plant the admin URL everywhere', () => {
  const v = isolation.ADMIN_REACH_VARIANTS;
  assert.deepEqual(v.map((x) => x.files), [
    [isolation.IMAGE_FILE, isolation.DO_FILE],
    [isolation.IMAGE_FILE],
    [isolation.EXTERNAL_FILE],
    [isolation.PRODUCTION_FILE],
    ['packages/rab-docker/docker-compose.yml'],
    ['packages/rab-docker/docker-compose.qa.yml'],
  ]);
  assert.deepEqual(v.map((x) => x.runtime), [REACH_RUNTIME, REACH_RUNTIME, REACH_RUNTIME, REACH_RUNTIME, ['server', 'worker'], ['server', 'worker']]);
  assert.equal(v[0].env.CREWFLOW_BUNDLED_DB, '0', 'DigitalOcean renders with its own database (no bundled db)');
  const f = isolation.adminReachFixtures(v[0], '/s');
  assert.match(f['compose.env'], new RegExp(`^PG_DATABASE_URL=${isolation.ADMIN_SENTINEL_URL.replace(/[.?*+^$()[\]{}|\\]/g, '\\$&')}$`, 'm'));
  assert.match(f['compose.env'], new RegExp(`^${isolation.COMPOSE_ENV_MARKER_KEY}=${isolation.COMPOSE_ENV_MARKER}$`, 'm'));
  assert.match(f['compose.env'], /^CREWFLOW_BUNDLED_DB=0$/m);
  for (const file of ['database.env', 'runtime.env']) {
    assert.ok(f[file].includes(`PG_DATABASE_URL=${isolation.ADMIN_SENTINEL_URL}`), `${file} plants the admin URL as PG_DATABASE_URL`);
    assert.ok(f[file].includes(`PG_ADMIN_URL=${isolation.ADMIN_SENTINEL_URL}`), `${file} plants the admin URL as PG_ADMIN_URL`);
  }
});

test('H250 admin URL reach: postgresUrlLogins reads the decoded login of every postgres URL, never the password', () => {
  assert.deepEqual(isolation.postgresUrlLogins('a postgresql://doadmin:x@h:25060/d b "postgres://crewflow_owner@h/d"'), ['doadmin', 'crewflow_owner']);
  assert.deepEqual(isolation.postgresUrlLogins('postgresql://crew%66low_owner:x@h/d'), ['crewflow_owner']);
  assert.deepEqual(isolation.postgresUrlLogins('POSTGRESQL://Doadmin:x@h/d'), ['Doadmin']);
  assert.deepEqual(isolation.postgresUrlLogins('no url here'), []);
});

test('DENIAL (H250 admin URL reach, failing fixtures): an admin URL, a PG_ADMIN_URL value, a missing pin, a doadmin URL in a health check, an admin password in a label, compose.env as an env_file', () => {
  const run = (m, raw = {}) => isolation.adminUrlReachProblems('fixture', m, REACH_RUNTIME, raw);
  assert.deepEqual(failedLabels(run(reachOk())), []);
  // A crewflow_owner URL with no admin password is not an admin URL (the pins are checked on their own).
  const owner = reachOk();
  owner.services['rab-api'].environment.OTHER = 'postgresql://crewflow_owner:derived@db:5432/crewflow';
  assert.deepEqual(failedLabels(run(owner)), []);
  const A = isolation.ADMIN_SENTINEL_URL;
  for (const [edit, res, raw] of [
    [(m) => { m.services['rab-api'].environment.PG_DATABASE_URL = A; }, [/fixture: rab-api's PG_DATABASE_URL is "" \(H250: the admin URL reaches db-setup only\)/, /rab-api carries no postgres URL whose login is not crewflow_owner \(1 found; logins not shown\)/, /rab-api carries no admin password/]],
    [(m) => { m.services['rab-worker'].environment.PG_ADMIN_URL = A; }, [/rab-worker's PG_ADMIN_URL is ""/, /rab-worker carries no admin password/]],
    [(m) => { m.services['rab-worker'].environment.PG_ADMIN_URL = 'x'; }, [/rab-worker's PG_ADMIN_URL is ""/]],
    [(m) => { delete m.services['rab-api'].environment.PG_ADMIN_URL; }, [/rab-api's PG_ADMIN_URL is ""/]],
    [(m) => { delete m.services['rab-worker'].environment.PG_DATABASE_URL; }, [/rab-worker's PG_DATABASE_URL is ""/]],
    [(m) => { m.services['rab-worker'].healthcheck = { test: ['CMD', 'psql', 'postgresql://doadmin:q@db-direct.example:25060/crewflow'] }; }, [/rab-worker carries no postgres URL whose login is not crewflow_owner/]],
    [(m) => { m.services['rab-api'].labels = { note: isolation.ADMIN_SENTINEL_PASSWORD }; }, [/rab-api carries no admin password/]],
    [(m) => { m.services['rab-api'].environment.OTHER = `postgresql://postgres:${isolation.DB_SENTINEL_PASSWORD}@db:5432/crewflow`; }, [/rab-api carries no postgres URL whose login is not crewflow_owner/, /rab-api carries no admin password/]],
    [(m) => { m.services['rab-worker'].environment.OTHER = isolation.RETIRED_SENTINEL_URL; }, [/rab-worker carries no admin password \(.*one planted under a retired name\)/]],
    [(m) => { m.services['rab-api'].environment[isolation.COMPOSE_ENV_MARKER_KEY] = isolation.COMPOSE_ENV_MARKER; }, [/rab-api does not read compose\.env as an env_file/]],
    [(m) => { m.services['rab-worker'].command = ['node', isolation.COMPOSE_ENV_MARKER]; }, [/rab-worker does not read compose\.env as an env_file/]],
    [() => {}, [/rab-api does not read compose\.env as an env_file/], { 'rab-api': ['${CREWFLOW_SECRETS_DIR}/../compose.env'] }],
    [() => {}, [/rab-worker does not read compose\.env as an env_file/], { 'rab-worker': ['C:\\deploy\\compose.production.env'] }],
    [(m) => { delete m.services['rab-worker']; }, [/fixture: rab-worker exists/]],
  ]) {
    const m = reachOk();
    edit(m);
    const checks = run(m, raw);
    for (const re of res) refusedBy(checks, re);
    const labels = JSON.stringify(failedLabels(checks));
    for (const secret of [isolation.ADMIN_SENTINEL_PASSWORD, isolation.DB_SENTINEL_PASSWORD, isolation.RETIRED_SENTINEL_PASSWORD, 'doadmin', isolation.APP_SECRET_SENTINEL]) {
      assert.ok(!labels.includes(secret), 'a failed-check label never prints a value or a login');
    }
  }
  // Only compose.env-like names are refused in the raw env_file list; database.env / runtime.env are the normal inputs.
  assert.deepEqual(failedLabels(run(reachOk(), { 'rab-api': ['/s/database.env', '/s/runtime.env'], 'rab-worker': [{ path: '/s/runtime.env' }] })), []);
});

test('DENIAL (H250 admin URL reach): a render that fails is a FAILED check whose label masks the admin passwords', () => {
  const exec = () => {
    throw Object.assign(new Error('boom'), { stderr: `invalid value postgresql://doadmin:${isolation.ADMIN_SENTINEL_PASSWORD}@h/d and ${isolation.DB_SENTINEL_PASSWORD}\nmore` });
  };
  const checks = isolation.adminUrlReachChecks(isolation.ADMIN_REACH_VARIANTS[1], { exec });
  assert.equal(checks.length, 1);
  assert.equal(checks[0][0], false);
  assert.match(checks[0][1], /admin URL reach, image: docker compose config renders with the fixtures/);
  assert.ok(!checks[0][1].includes(isolation.ADMIN_SENTINEL_PASSWORD) && !checks[0][1].includes(isolation.DB_SENTINEL_PASSWORD), 'the passwords are masked');
});

test('H250 admin URL reach (rendered): every committed variant passes with the fixture env files', { skip: !dockerCompose() && 'docker compose not available' }, () => {
  for (const variant of isolation.ADMIN_REACH_VARIANTS) {
    const checks = isolation.adminUrlReachChecks(variant);
    assert.deepEqual(failedLabels(checks), [], variant.label);
    assert.equal(checks.length, 2 * 6, `${variant.label}: six checks for each of the two runtime services`);
  }
});

/** A weakened copy of docker-compose.image.yml (one edit inside `service`), rendered through the real reach check. */
function weakenedImageReach(service, edit) {
  const fs = require('node:fs');
  const os = require('node:os');
  const { stageIncludedFiles } = require('./compose-include.cjs');
  const src = fs.readFileSync(path.join(REPO, isolation.IMAGE_FILE), 'utf8');
  const start = src.indexOf(`\n  ${service}:\n`);
  assert.ok(start > 0, `${service} is in the image file`);
  const next = src.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n|\n[a-z]/);
  const end = next < 0 ? src.length : start + 1 + next;
  const section = src.slice(start, end);
  const weakened = edit(section);
  assert.notEqual(weakened, section, `${service}: the fixture edit applied`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-reach-'));
  try {
    const copy = path.join(dir, 'docker-compose.image.yml');
    fs.writeFileSync(copy, src.slice(0, start) + weakened + src.slice(end));
    stageIncludedFiles(dir);
    return isolation.adminUrlReachChecks({ label: `weakened ${service}`, files: [copy], runtime: REACH_RUNTIME });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('DENIAL (H250 admin URL reach, rendered failing fixtures): a weakened image file that lets the admin URL or compose.env reach the API / Worker fails', { skip: !dockerCompose() && 'docker compose not available' }, () => {
  // Control: the unedited copy passes (so each failure below is the edit's).
  assert.deepEqual(failedLabels(weakenedImageReach('rab-api', (s) => s.replace('entrypoint: ["./api-prestart.sh"]', 'entrypoint: [ "./api-prestart.sh" ]'))), []);
  // rab-api interpolates PG_DATABASE_URL (compose.env's admin URL) instead of the "" pin.
  let checks = weakenedImageReach('rab-api', (s) => s.replace(/\n {6}PG_DATABASE_URL: ""\n/, '\n      PG_DATABASE_URL: ${PG_DATABASE_URL}\n'));
  refusedBy(checks, /admin URL reach, weakened rab-api: rab-api's PG_DATABASE_URL is ""/);
  refusedBy(checks, /rab-api carries no postgres URL whose login is not crewflow_owner/);
  refusedBy(checks, /rab-api carries no admin password/);
  // The pin removed: the admin URL planted in database.env / runtime.env reaches rab-worker.
  checks = weakenedImageReach('rab-worker', (s) => s.replace(/\n {6}PG_DATABASE_URL: ""\n/, '\n'));
  refusedBy(checks, /rab-worker's PG_DATABASE_URL is ""/);
  refusedBy(checks, /rab-worker carries no admin password/);
  // rab-worker's PG_ADMIN_URL pin removed: the planted PG_ADMIN_URL reaches it.
  checks = weakenedImageReach('rab-worker', (s) => s.replace(/\n {6}PG_ADMIN_URL: ""\n/, '\n'));
  refusedBy(checks, /rab-worker's PG_ADMIN_URL is ""/);
  // compose.env added as an env_file of rab-worker.
  checks = weakenedImageReach('rab-worker', (s) => s.replace(/\n {4}env_file:\n/, '\n    env_file:\n      - path: ${CREWFLOW_SECRETS_DIR:?x}/../compose.env\n        required: true\n'));
  refusedBy(checks, /rab-worker does not read compose\.env as an env_file/);
  for (const [, label] of checks) assert.ok(!label.includes(isolation.ADMIN_SENTINEL_PASSWORD), 'a label never prints the admin password');
});
